import { describe, expect, it, vi } from "vitest";
import { parseEnv } from "../src/config/env.js";
import { createLlmProviderFromEnv } from "../src/llm/factory.js";
import { GeminiLlmProvider } from "../src/llm/providers/geminiProvider.js";
import { OpenAiLlmProvider } from "../src/llm/providers/openaiProvider.js";
import { LlmError } from "../src/llm/types.js";

const BASE_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/reloop",
  TMS_BASE_URL: "https://d2fx6o52qv8n2b.cloudfront.net",
};

describe("LLM provider architecture & configuration", () => {
  it("reports missing credentials clearly when LLM_PROVIDER is enabled without LLM_API_KEY", () => {
    expect(() =>
      parseEnv({ ...BASE_ENV, LLM_PROVIDER: "openai" })
    ).toThrow(/LLM_API_KEY/);

    const env = parseEnv(BASE_ENV);
    const provider = createLlmProviderFromEnv(env);
    expect(provider.isConfigured).toBe(false);
    expect(provider.name).toBe("none");
  });

  it("throws clear unconfigured LlmError when invoking an unconfigured provider", async () => {
    const provider = createLlmProviderFromEnv(parseEnv(BASE_ENV));
    await expect(
      provider.generate({
        systemPrompt: "sys",
        userPrompt: "usr",
        jsonMode: true,
      })
    ).rejects.toMatchObject({ kind: "unconfigured" });
  });

  it("retries transient 500/timeout on OpenAI provider with bounded retries and never retries 401", async () => {
    let attempts = 0;
    const provider = new OpenAiLlmProvider({
      apiKey: "sk-test-123",
      model: "gpt-4o-mini",
      timeoutMs: 500,
      maxRetries: 2,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("server error", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            model: "gpt-4o-mini",
            choices: [{ message: { content: '{"reply":"ok"}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 }
        );
      },
    });

    const res = await provider.generate({
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonMode: true,
    });
    expect(res.content).toBe('{"reply":"ok"}');
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(attempts).toBe(2);

    const authFetch = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    const authProvider = new OpenAiLlmProvider({
      apiKey: "sk-bad",
      timeoutMs: 500,
      maxRetries: 2,
      sleep: async () => undefined,
      fetchImpl: authFetch,
    });
    await expect(
      authProvider.generate({ systemPrompt: "s", userPrompt: "u", jsonMode: true })
    ).rejects.toMatchObject({ kind: "auth" });
    expect(authFetch).toHaveBeenCalledTimes(1);
  });

  it("supports Gemini provider JSON output and timeout handling", async () => {
    const gemini = new GeminiLlmProvider({
      apiKey: "AIzaTestKey123",
      model: "gemini-2.5-flash",
      timeoutMs: 500,
      maxRetries: 1,
      sleep: async () => undefined,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"reply":"vanakkam"}' }] } }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 },
          }),
          { status: 200 }
        ),
    });

    const ok = await gemini.generate({ systemPrompt: "s", userPrompt: "u", jsonMode: true });
    expect(ok.provider).toBe("gemini");
    expect(ok.usage).toEqual({ inputTokens: 12, outputTokens: 6 });

    const defaultGemini = new GeminiLlmProvider({
      apiKey: "AIzaTestKey123",
      timeoutMs: 500,
      maxRetries: 0,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"reply":"ok"}' }] } }],
          }),
          { status: 200 }
        ),
    });
    const defaultRes = await defaultGemini.generate({
      systemPrompt: "s",
      userPrompt: "u",
      jsonMode: true,
    });
    expect(defaultRes.model).toBe("gemini-3.5-flash-lite");

    const timeoutGemini = new GeminiLlmProvider({
      apiKey: "AIzaTestKey123",
      timeoutMs: 10,
      maxRetries: 1,
      sleep: async () => undefined,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const e = new Error("Aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    });

    let caught: unknown;
    try {
      await timeoutGemini.generate({ systemPrompt: "s", userPrompt: "u", jsonMode: true });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).kind).toBe("timeout");
  });

  it("estimates INR cost only for verified models and never double-counts failed retries", async () => {
    let attempts = 0;
    const gemini = new GeminiLlmProvider({
      apiKey: "AIzaTestKey123",
      model: "gemini-3.5-flash-lite",
      usdToInrRate: 92.75,
      timeoutMs: 500,
      maxRetries: 2,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("temporary outage", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 },
          }),
          { status: 200 }
        );
      },
    });

    const res = await gemini.generate({
      systemPrompt: "s",
      userPrompt: "u",
      jsonMode: true,
    });
    expect(attempts).toBe(2);
    // (1000 * 0.30 + 200 * 2.50) / 1e6 * 92.75 = 0.0008 * 92.75 = 0.0742
    expect(res.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      estimatedCostInr: 0.0742,
    });
  });
});
