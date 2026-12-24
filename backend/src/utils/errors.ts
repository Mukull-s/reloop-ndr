export interface PublicErrorDetail {
  field: string;
  message: string;
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: PublicErrorDetail[];

  constructor(
    message: string,
    statusCode: number,
    code: string,
    details?: PublicErrorDetail[]
  ) {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ValidationError extends AppError {
  constructor(message = "Invalid request", details?: PublicErrorDetail[]) {
    super(message, 400, "VALIDATION_ERROR", details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(message, 401, "UNAUTHORIZED");
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Resource not found") {
    super(message, 404, "NOT_FOUND");
  }
}

export class ConflictError extends AppError {
  constructor(message = "Conflict") {
    super(message, 409, "CONFLICT");
  }
}

export class PollLockLostError extends ConflictError {
  constructor(message = "Poll checkpoint lock lost; stale worker must stop") {
    super(message);
  }
}

export class PendingClaimLostError extends ConflictError {
  constructor(message = "Pending conversation claim lost; stale worker must stop") {
    super(message);
  }
}

export class PendingIdentityMismatchError extends ConflictError {
  constructor(message = "Shipment does not match the pending conversation identity") {
    super(message);
  }
}

export class ShutdownRequestedError extends Error {
  constructor(message = "Shutdown requested; aborting before starting new work") {
    super(message);
    this.name = "ShutdownRequestedError";
  }
}

export class RateLimitError extends AppError {
  constructor(message = "Rate limit exceeded") {
    super(message, 429, "RATE_LIMITED");
  }
}

export class ExternalServiceError extends AppError {
  constructor(message = "Upstream service error", statusCode = 502) {
    super(message, statusCode, "UPSTREAM_ERROR");
  }
}
