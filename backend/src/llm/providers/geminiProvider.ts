import { z } from "zod";
import { estimateLlmCostInr } from "../pricing.js";
import {
  LlmError,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmProvider,
} from "../types.js";
import {
  postJsonWithBoundedRetry,
  type ProviderHttpOptions,
} from "./httpHelpers.js";

const GeminiResponseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({
          parts: z
            .array(
              z.object({
                text: z.string().optional(),
              })
            )
            .min(1),
        }),
      })
    )
    .min(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().optional(),
      candidatesTokenCount: z.number().int().optional(),
    })
    .optional(),
});

export interface GeminiProviderConfig extends ProviderHttpOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  usdToInrRate?: number;
}

export class GeminiLlmProvider implements LlmProvider {
  public readonly name = "gemini";
  public readonly isConfigured = true;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly usdToInrRate?: number;
  private readonly httpOptions: ProviderHttpOptions;

  constructor(config: GeminiProviderConfig) {
    if (!config.apiKey.trim()) {
      throw new LlmError({
        kind: "unconfigured",
        message: "Gemini LLM_API_KEY is missing",
        statusCode: 500,
        retryable: false,
      });
    }
    this.apiKey = config.apiKey;
    this.model = config.model ?? "gemini-3.5-flash-lite";
    this.baseUrl = (
      config.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta"
    ).replace(/\/+$/, "");
    this.usdToInrRate = config.usdToInrRate;
    this.httpOptions = config;
  }

  public async generate(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const raw = await postJsonWithBoundedRetry({
      providerName: this.name,
      url: `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`,
      headers: {
        "x-goog-api-key": this.apiKey,
      },
      body: {
        systemInstruction: {
          parts: [{ text: request.systemPrompt }],
        },
        contents: [
          {
            role: "user",
            parts: [{ text: request.userPrompt }],
          },
        ],
        generationConfig: {
          temperature: request.temperature ?? 0,
          maxOutputTokens: request.maxTokens ?? 400,
          ...(request.jsonMode ? { responseMimeType: "application/json" } : {}),
        },
      },
      options: this.httpOptions,
    });

    const parsed = GeminiResponseSchema.safeParse(raw);
    const text = parsed.success
      ? parsed.data.candidates[0]?.content.parts[0]?.text
      : undefined;
    if (!parsed.success || !text) {
      throw new LlmError({
        kind: "invalid_output",
        message: "Gemini response did not contain valid text output",
        retryable: false,
      });
    }

    const inputTokens = parsed.data.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = parsed.data.usageMetadata?.candidatesTokenCount ?? 0;
    const estimatedCostInr =
      parsed.data.usageMetadata !== undefined
        ? estimateLlmCostInr({
            model: this.model,
            inputTokens,
            outputTokens,
            usdToInrRate: this.usdToInrRate,
          })
        : undefined;

    return {
      content: text,
      provider: this.name,
      model: this.model,
      usage: {
        inputTokens,
        outputTokens,
        ...(estimatedCostInr !== undefined ? { estimatedCostInr } : {}),
      },
    };
  }
}
