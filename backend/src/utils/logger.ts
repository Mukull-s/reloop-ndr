export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERNS: readonly RegExp[] = [
  /authorization/i,
  /cookie/i,
  /api[-_]?key/i,
  /token/i,
  /secret/i,
  /password/i,
  /database[-_]?url/i,
  /phone/i,
  /address/i,
  /^line1$/i,
  /landmark/i,
  /^(raw_?)?message$/i,
  /^(raw_?)?text$/i,
  /customer_?turns/i,
  /prompt/i,
  /encryption[-_]?key/i,
  /hmac[-_]?key/i,
];

const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._-]+/gi;
const POSTGRES_URL_REGEX = /postgres(?:ql)?:\/\/[^\s"'`]+/gi;
const INDIAN_PHONE_REGEX =
  /(?<!\d)(?:(?:\+?91|0)[-\s]?)?[6-9](?:\d{4}[-\s]?\d{5}|\d{2}[-\s]?\d{3}[-\s]?\d{4})(?!\d)/g;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function sanitizeString(input: string): string {
  return input
    .replace(BEARER_REGEX, "Bearer [REDACTED]")
    .replace(POSTGRES_URL_REGEX, "postgresql://[REDACTED]")
    .replace(INDIAN_PHONE_REGEX, "[REDACTED_PHONE]")
    .replace(EMAIL_REGEX, "[REDACTED_EMAIL]");
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

export function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (depth > 6) {
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    return sanitizeString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: sanitizeString(value.message),
      ...("code" in value && typeof (value as { code?: unknown }).code === "string"
        ? { code: (value as { code: string }).code }
        : {}),
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(val, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export type LogSink = (entry: string) => void;

export function createLogger(
  level: LogLevel = "info",
  sink: LogSink = (line) => process.stdout.write(`${line}\n`)
): Logger {
  const minPriority = LOG_PRIORITY[level];

  const write = (entryLevel: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LOG_PRIORITY[entryLevel] < minPriority) {
      return;
    }
    const payload: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level: entryLevel,
      message: sanitizeString(message),
    };
    if (meta) {
      payload.meta = sanitizeValue(meta);
    }
    sink(JSON.stringify(payload));
  };

  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
  };
}
