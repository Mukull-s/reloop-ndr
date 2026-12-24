import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError, NotFoundError } from "../utils/errors.js";
import { sanitizeString, type Logger } from "../utils/logger.js";

interface SyntaxErrorWithStatus extends SyntaxError {
  status?: number;
  type?: string;
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError(`Route not found: ${req.method} ${req.path}`));
}

export function createErrorHandler(logger: Logger) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = typeof res.locals.requestId === "string" ? res.locals.requestId : undefined;

    if (err instanceof AppError) {
      logger.warn("Handled application error", {
        requestId,
        method: req.method,
        path: req.path,
        statusCode: err.statusCode,
        code: err.code,
        error: err,
      });
      res.status(err.statusCode).json({
        error: {
          code: err.code,
          message: sanitizeString(err.message),
          ...(err.details ? { details: err.details } : {}),
          ...(requestId ? { requestId } : {}),
        },
      });
      return;
    }

    if (err instanceof ZodError) {
      const details = err.issues.map((issue) => ({
        field: issue.path.length > 0 ? issue.path.join(".") : "input",
        message: issue.message,
      }));
      logger.warn("Validation error", {
        requestId,
        method: req.method,
        path: req.path,
        statusCode: 400,
        code: "VALIDATION_ERROR",
      });
      res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request",
          details,
          ...(requestId ? { requestId } : {}),
        },
      });
      return;
    }

    if (
      err instanceof SyntaxError &&
      (err as SyntaxErrorWithStatus).type === "entity.parse.failed"
    ) {
      logger.warn("Malformed JSON request body", {
        requestId,
        method: req.method,
        path: req.path,
        statusCode: 400,
      });
      res.status(400).json({
        error: {
          code: "INVALID_JSON",
          message: "Malformed JSON request body",
          ...(requestId ? { requestId } : {}),
        },
      });
      return;
    }

    logger.error("Unhandled internal error", {
      requestId,
      method: req.method,
      path: req.path,
      statusCode: 500,
      error: err instanceof Error ? err : new Error("Unknown non-error thrown"),
    });

    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        ...(requestId ? { requestId } : {}),
      },
    });
  };
}
