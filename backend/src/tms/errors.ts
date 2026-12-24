import { AppError } from "../utils/errors.js";

export type TmsErrorKind =
  | "auth"
  | "not_found"
  | "validation"
  | "rate_limit"
  | "server"
  | "network"
  | "timeout"
  | "invalid_response";

export interface TmsErrorOptions {
  kind: TmsErrorKind;
  message: string;
  statusCode?: number;
  tmsCode?: string;
  retryAfterSeconds?: number;
  retryable: boolean;
  ambiguousOutcome: boolean;
}

export class TmsError extends AppError {
  public readonly kind: TmsErrorKind;
  public readonly tmsCode?: string;
  public readonly retryAfterSeconds?: number;
  public readonly retryable: boolean;
  public readonly ambiguousOutcome: boolean;

  constructor(options: TmsErrorOptions) {
    const httpStatus = options.statusCode ?? (options.kind === "timeout" ? 504 : 502);
    super(options.message, httpStatus, options.tmsCode ?? `TMS_${options.kind.toUpperCase()}`);
    this.kind = options.kind;
    this.tmsCode = options.tmsCode;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.retryable = options.retryable;
    this.ambiguousOutcome = options.ambiguousOutcome;
  }
}
