import { AppError } from "../utils/errors.js";

export type LlmErrorKind =
  | "unconfigured"
  | "auth"
  | "rate_limit"
  | "server"
  | "timeout"
  | "network"
  | "invalid_output"
  | "validation";

export interface LlmTokenUsage {
  inputTokens: number;
  outputTokens: number;
  estimatedCostInr?: number;
}

export interface LlmCompletionRequest {
  systemPrompt: string;
  userPrompt: string;
  jsonMode: boolean;
  temperature?: number;
  maxTokens?: number;
}

export interface LlmCompletionResponse {
  content: string;
  provider: string;
  model: string;
  usage?: LlmTokenUsage;
}

export interface LlmProvider {
  readonly name: string;
  readonly isConfigured: boolean;
  generate(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
}

export class LlmError extends AppError {
  public readonly kind: LlmErrorKind;
  public readonly retryable: boolean;

  constructor(options: {
    kind: LlmErrorKind;
    message: string;
    statusCode?: number;
    retryable: boolean;
  }) {
    super(
      options.message,
      options.statusCode ?? (options.kind === "timeout" ? 504 : 502),
      `LLM_${options.kind.toUpperCase()}`
    );
    this.kind = options.kind;
    this.retryable = options.retryable;
  }
}
