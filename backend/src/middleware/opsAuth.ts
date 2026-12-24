import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors.js";

export const OPS_SESSION_COOKIE_NAME = "reloop_ops_session";
const DEFAULT_SESSION_TTL_SECONDS = 12 * 60 * 60; // 12 hours

export interface OpsAuthContext {
  tenantId: string;
  operatorId: string;
  authMethod: "bearer" | "cookie";
}

export interface OpsAuthOptions {
  apiToken: string;
  sessionSecret: string;
  tenantId: string;
  operatorId: string;
  isProduction: boolean;
}

function sha256(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function constantTimeStringEqual(provided: string, expected: string): boolean {
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(payloadB64, "utf8")
    .digest("base64url");
}

export function createSignedOpsSessionToken(params: {
  secret: string;
  tenantId: string;
  operatorId: string;
  ttlSeconds?: number;
  nowMs?: number;
}): string {
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const exp = nowSec + (params.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS);
  const payload = JSON.stringify({
    tid: params.tenantId,
    oid: params.operatorId,
    iat: nowSec,
    exp,
    jti: crypto.randomBytes(8).toString("hex"),
  });
  const payloadB64 = Buffer.from(payload, "utf8").toString("base64url");
  const sig = signPayload(payloadB64, params.secret);
  return `${payloadB64}.${sig}`;
}

export function verifySignedOpsSessionToken(params: {
  token: string;
  secret: string;
  expectedTenantId: string;
  nowMs?: number;
}): { tenantId: string; operatorId: string } | null {
  const parts = params.token.split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return null;

  const expectedSig = signPayload(payloadB64, params.secret);
  if (!constantTimeStringEqual(sig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8")
    ) as { tid?: unknown; oid?: unknown; exp?: unknown };
    if (
      typeof parsed.tid !== "string" ||
      typeof parsed.oid !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
    if (parsed.exp <= nowSec) {
      return null;
    }
    if (parsed.tid !== params.expectedTenantId) {
      return null;
    }
    return { tenantId: parsed.tid, operatorId: parsed.oid };
  } catch {
    return null;
  }
}

export function parseCookieHeader(
  cookieHeader: string | undefined
): Record<string, string> {
  if (!cookieHeader) return {};
  const cookies: Record<string, string> = {};
  for (const segment of cookieHeader.split(";")) {
    const idx = segment.indexOf("=");
    if (idx <= 0) continue;
    const name = segment.slice(0, idx).trim();
    const rawVal = segment.slice(idx + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
}

export function setOpsSessionCookie(
  res: Response,
  token: string,
  isProduction: boolean
): void {
  const parts = [
    `${OPS_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/api/ops",
    `Max-Age=${DEFAULT_SESSION_TTL_SECONDS}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isProduction) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearOpsSessionCookie(res: Response, isProduction: boolean): void {
  const parts = [
    `${OPS_SESSION_COOKIE_NAME}=`,
    "Path=/api/ops",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isProduction) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

/**
 * Authenticates internal operations requests via either:
 * 1. Authorization: Bearer <OPS_API_TOKEN> (for internal scripts/tests), OR
 * 2. Signed HttpOnly ops session cookie (for browser Operations Console).
 * Always derives tenantId and operatorId strictly from server-side config/signed session.
 */
export function createOpsAuthMiddleware(options: OpsAuthOptions) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.header("authorization");
    if (header && header.startsWith("Bearer ")) {
      const token = header.slice("Bearer ".length).trim();
      if (token && constantTimeStringEqual(token, options.apiToken)) {
        res.locals.opsAuth = {
          tenantId: options.tenantId,
          operatorId: options.operatorId,
          authMethod: "bearer",
        } satisfies OpsAuthContext;
        next();
        return;
      }
      next(new AppError("Missing or invalid ops authorization token", 401, "UNAUTHORIZED"));
      return;
    }

    if (header) {
      next(new AppError("Missing or invalid ops authorization token", 401, "UNAUTHORIZED"));
      return;
    }

    const cookies = parseCookieHeader(req.header("cookie"));
    const sessionToken = cookies[OPS_SESSION_COOKIE_NAME];
    if (sessionToken) {
      const verified = verifySignedOpsSessionToken({
        token: sessionToken,
        secret: options.sessionSecret,
        expectedTenantId: options.tenantId,
      });
      if (verified) {
        res.locals.opsAuth = {
          tenantId: verified.tenantId,
          operatorId: verified.operatorId,
          authMethod: "cookie",
        } satisfies OpsAuthContext;
        next();
        return;
      }
    }

    next(new AppError("Operator authentication required", 401, "UNAUTHORIZED"));
  };
}

export function getOpsAuthContext(res: Response): OpsAuthContext {
  const ctx = res.locals.opsAuth as OpsAuthContext | undefined;
  if (!ctx?.tenantId || !ctx?.operatorId) {
    throw new AppError("Ops authentication context missing", 401, "UNAUTHORIZED");
  }
  return ctx;
}
