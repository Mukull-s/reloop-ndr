import type { EnvConfig } from "../config/env.js";
import type { Logger } from "../utils/logger.js";
import type { FetchLike } from "./providers/httpHelpers.js";
import { GeminiLlmProvider } from "./providers/geminiProvider.js";
import { OpenAiLlmProvider } from "./providers/openaiProvider.js";
import {
  LlmError,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmProvider,
} from "./types.js";

export class UnconfiguredLlmProvider implements LlmProvider {
  public readonly name = "none";
  public readonly isConfigured = false;

  public async generate(
    _request: LlmCompletionRequest
  ): Promise<LlmCompletionResponse> {
    throw new LlmError({
      kind: "unconfigured",
      message:
        "LLM provider is not configured. Set LLM_PROVIDER and LLM_API_KEY in environment.",
      statusCode: 500,
      retryable: false,
    });
  }
}

export function createLlmProviderFromEnv(
  env: EnvConfig,
  options?: { fetchImpl?: FetchLike; logger?: Logger }
): LlmProvider {
  if (env.LLM_PROVIDER === "none") {
    return new UnconfiguredLlmProvider();
  }
  if (!env.LLM_API_KEY) {
    throw new LlmError({
      kind: "unconfigured",
      message: `LLM_API_KEY is missing for provider ${env.LLM_PROVIDER}`,
      statusCode: 500,
      retryable: false,
    });
  }

  const shared = {
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    baseUrl: env.LLM_BASE_URL,
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxRetries: env.LLM_MAX_RETRIES,
    usdToInrRate: env.LLM_USD_TO_INR,
    fetchImpl: options?.fetchImpl,
    logger: options?.logger,
  };

  if (env.LLM_PROVIDER === "openai") {
    return new OpenAiLlmProvider(shared);
  }
  return new GeminiLlmProvider(shared);
}
