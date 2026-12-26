import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors.js";

export interface RateLimitOptions {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  message?: string;
}

interface WindowBucket {
  count: number;
  resetAt: number;
}

/**
 * Lightweight per-IP fixed-window rate limiter for public demo and ops login endpoints.
 * Periodically prunes expired buckets to keep memory bounded.
 */
export function createIpRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, WindowBucket>();
  let lastPrune = Date.now();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    if (now - lastPrune > options.windowMs * 2 || buckets.size > 10_000) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) {
          buckets.delete(k);
        }
      }
      lastPrune = now;
    }

    const clientIp = req.ip || req.socket.remoteAddress || "unknown";
    const bucketKey = `${options.keyPrefix}:${clientIp}`;
    let bucket = buckets.get(bucketKey);

    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(bucketKey, bucket);
    }

    bucket.count += 1;
    if (bucket.count > options.maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSeconds));
      next(
        new AppError(
          options.message ?? "Too many requests. Please wait and try again.",
          429,
          "RATE_LIMITED"
        )
      );
      return;
    }

    next();
  };
}

function extractOriginFromUrl(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Enforces same-origin validation on state-changing browser requests.
 * Requests without Origin/Referer (e.g., server-to-server Bearer API calls) are permitted
 * only when explicitly allowed by the caller.
 */
export function createOriginGuard(options: {
  allowedOrigin?: string;
  requireOriginHeader?: boolean;
}) {
  const configuredOrigin = options.allowedOrigin
    ? extractOriginFromUrl(options.allowedOrigin)
    : null;

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
      next();
      return;
    }

    const originHeader = req.header("origin");
    const refererHeader = req.header("referer");
    const providedOrigin = originHeader
      ? extractOriginFromUrl(originHeader)
      : refererHeader
        ? extractOriginFromUrl(refererHeader)
        : null;

    if (!originHeader && !refererHeader) {
      if (options.requireOriginHeader) {
        next(new AppError("Origin header is required", 403, "FORBIDDEN_ORIGIN"));
        return;
      }
      next();
      return;
    }

    if (!providedOrigin) {
      next(new AppError("Invalid request origin", 403, "FORBIDDEN_ORIGIN"));
      return;
    }

    if (configuredOrigin) {
      if (providedOrigin === configuredOrigin) {
        next();
        return;
      }
      next(new AppError("Cross-origin request rejected", 403, "FORBIDDEN_ORIGIN"));
      return;
    }

    const host = req.get("host");
    const expectedSameOrigin = host ? `${req.protocol}://${host}` : null;

    if (expectedSameOrigin && providedOrigin === expectedSameOrigin) {
      next();
      return;
    }

    next(new AppError("Cross-origin request rejected", 403, "FORBIDDEN_ORIGIN"));
  };
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  if (req.secure || req.header("x-forwarded-proto") === "https") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
  next();
}
