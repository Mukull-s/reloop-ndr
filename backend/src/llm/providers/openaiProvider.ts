import { z } from "zod";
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

const OpenAiResponseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable(),
        }),
      })
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().optional(),
      completion_tokens: z.number().int().optional(),
    })
    .optional(),
});

export interface OpenAiProviderConfig extends ProviderHttpOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
}

export class OpenAiLlmProvider implements LlmProvider {
  public readonly name = "openai";
  public readonly isConfigured = true;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly httpOptions: ProviderHttpOptions;

  constructor(config: OpenAiProviderConfig) {
    if (!config.apiKey.trim()) {
      throw new LlmError({
        kind: "unconfigured",
        message: "OpenAI LLM_API_KEY is missing",
        statusCode: 500,
        retryable: false,
      });
    }
    this.apiKey = config.apiKey;
    this.model = config.model ?? "gpt-4o-mini";
    this.baseUrl = (config.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.httpOptions = config;
  }

  public async generate(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const raw = await postJsonWithBoundedRetry({
      providerName: this.name,
      url: `${this.baseUrl}/chat/completions`,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: {
        model: this.model,
        temperature: request.temperature ?? 0,
        max_tokens: request.maxTokens ?? 400,
        ...(request.jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages: [
          { role: "system", content: request.systemPrompt },
          { role: "user", content: request.userPrompt },
        ],
      },
      options: this.httpOptions,
    });

    const parsed = OpenAiResponseSchema.safeParse(raw);
    const content = parsed.success ? parsed.data.choices[0]?.message.content : null;
    if (!parsed.success || !content) {
      throw new LlmError({
        kind: "invalid_output",
        message: "OpenAI response did not contain valid message content",
        retryable: false,
      });
    }

    const inputTokens = parsed.data.usage?.prompt_tokens ?? 0;
    const outputTokens = parsed.data.usage?.completion_tokens ?? 0;

    return {
      content,
      provider: this.name,
      model: parsed.data.model ?? this.model,
      usage: {
        inputTokens,
        outputTokens,
      },
    };
  }
}
