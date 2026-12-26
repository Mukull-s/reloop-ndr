import dotenv from "dotenv";
import { z } from "zod";
import {
  LLM_RETRY_BASE_BACKOFF_MS,
  LLM_RETRY_MAX_BACKOFF_MS,
  LLM_RETRY_MAX_JITTER_MS,
} from "../llm/providers/httpHelpers.js";
import {
  TMS_MAX_RATE_LIMIT_PAUSE_SECONDS,
} from "../tms/rateLimiter.js";
import {
  TMS_RETRY_BASE_BACKOFF_MS,
  TMS_RETRY_MAX_BACKOFF_MS,
} from "../tms/client.js";

const booleanStringSchema = z
  .enum(["true", "false"])
  .transform((val) => val === "true");

const emptyToUndefined = (val: unknown): unknown =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

const hexKey64Schema = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/, "must be a 64-character hex string");

export const envSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
    DATABASE_URL: z
      .string()
      .trim()
      .min(1, "DATABASE_URL is required")
      .refine(
        (val) => val.startsWith("postgresql://") || val.startsWith("postgres://"),
        "DATABASE_URL must use postgresql:// or postgres:// scheme"
      ),
    TMS_BASE_URL: z
      .string()
      .trim()
      .url("TMS_BASE_URL must be a valid URL")
      .refine(
        (val) => val.startsWith("https://") || val.startsWith("http://"),
        "TMS_BASE_URL must use http:// or https://"
      )
      .default("https://d2fx6o52qv8n2b.cloudfront.net"),
    TMS_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    ENABLE_EVAL_ROUTES: booleanStringSchema.default("false"),
    ENABLE_DEMO_BFF: booleanStringSchema.default("false"),
    ENABLE_OPS_ROUTES: booleanStringSchema.default("false"),
    OPS_API_TOKEN: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(16, "must be at least 16 characters").optional()
    ),
    DEMO_OPS_PASSCODE: z.preprocess(
      emptyToUndefined,
      z.string().trim().min(8, "must be at least 8 characters").optional()
    ),
    OPS_SESSION_SECRET: z.preprocess(emptyToUndefined, hexKey64Schema.optional()),
    OPS_TENANT_ID: z.preprocess(
      emptyToUndefined,
      z.string().uuid("must be a valid UUID").optional()
    ),
    OPS_OPERATOR_ID: z.string().trim().min(1).max(128).default("ops-operator"),
    APP_ORIGIN: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .url("APP_ORIGIN must be a valid URL")
        .refine(
          (val) => val.startsWith("https://") || val.startsWith("http://"),
          "APP_ORIGIN must use http:// or https://"
        )
        .optional()
    ),
    STATIC_DIR: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    ENABLE_TMS_POLLER: booleanStringSchema.default("false"),
    PII_ENCRYPTION_KEY: z.preprocess(emptyToUndefined, hexKey64Schema.optional()),
    PII_HMAC_KEY: z.preprocess(emptyToUndefined, hexKey64Schema.optional()),
    LLM_PROVIDER: z.enum(["none", "openai", "gemini"]).default("none"),
    LLM_API_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    LLM_MODEL: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
    LLM_BASE_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .url("LLM_BASE_URL must be a valid URL")
        .refine(
          (val) => val.startsWith("https://") || val.startsWith("http://"),
          "LLM_BASE_URL must use http:// or https://"
        )
        .optional()
    ),
    LLM_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(15000),
    LLM_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(2),
    LLM_USD_TO_INR: z.preprocess(
      emptyToUndefined,
      z.coerce.number().positive().max(500).optional()
    ),
    ENABLE_REMINDER_SCHEDULER: booleanStringSchema.default("false"),
    REMINDER_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    REMINDER_DELAY_MS: z.coerce.number().int().min(1000).max(86_400_000).default(1_800_000),
    REMINDER_ESCALATION_DELAY_MS: z.coerce.number().int().min(1000).max(172_800_000).default(3_600_000),
    REMINDER_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(25),
    TMS_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(10000),
    TMS_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(3),
    TMS_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    TMS_POLL_PAGE_SIZE: z.coerce.number().int().min(1).max(50).default(50),
    TMS_POLL_LEASE_MS: z.coerce.number().int().min(5000).max(3_600_000).default(300_000),
    TMS_POLL_HEARTBEAT_MS: z.coerce.number().int().min(1000).max(1_800_000).default(90_000),
    TMS_TENANT_NAME: z.string().trim().min(1).default("Dellivery Ops"),
  })
  .superRefine((data, ctx) => {
    if (data.LLM_PROVIDER !== "none" && !data.LLM_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["LLM_API_KEY"],
        message: "LLM_API_KEY is required when LLM_PROVIDER is enabled",
      });
    }
    if (data.ENABLE_OPS_ROUTES && !data.OPS_API_TOKEN) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OPS_API_TOKEN"],
        message: "OPS_API_TOKEN is required when ENABLE_OPS_ROUTES=true",
      });
    }
    if (data.ENABLE_OPS_ROUTES && !data.OPS_TENANT_ID) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OPS_TENANT_ID"],
        message: "OPS_TENANT_ID is required when ENABLE_OPS_ROUTES=true",
      });
    }
    if (data.NODE_ENV === "production" && !data.PII_ENCRYPTION_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["PII_ENCRYPTION_KEY"],
        message: "PII_ENCRYPTION_KEY is required in production",
      });
    }
    if (data.NODE_ENV === "production" && !data.PII_HMAC_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["PII_HMAC_KEY"],
        message: "PII_HMAC_KEY is required in production",
      });
    }
    if (
      data.PII_ENCRYPTION_KEY &&
      data.PII_HMAC_KEY &&
      data.PII_ENCRYPTION_KEY.toLowerCase() === data.PII_HMAC_KEY.toLowerCase()
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["PII_HMAC_KEY"],
        message: "PII_HMAC_KEY must be distinct from PII_ENCRYPTION_KEY",
      });
    }
    if (data.ENABLE_OPS_ROUTES && data.NODE_ENV === "production" && !data.OPS_SESSION_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OPS_SESSION_SECRET"],
        message: "OPS_SESSION_SECRET is required in production when ENABLE_OPS_ROUTES=true",
      });
    }
    if (data.ENABLE_DEMO_BFF && !data.TMS_API_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TMS_API_KEY"],
        message: "TMS_API_KEY is required when ENABLE_DEMO_BFF=true",
      });
    }
    if (data.ENABLE_DEMO_BFF && !data.ENABLE_EVAL_ROUTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ENABLE_EVAL_ROUTES"],
        message: "ENABLE_EVAL_ROUTES=true is required when ENABLE_DEMO_BFF=true",
      });
    }
    if (data.TMS_POLL_HEARTBEAT_MS >= data.TMS_POLL_LEASE_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TMS_POLL_HEARTBEAT_MS"],
        message: "TMS_POLL_HEARTBEAT_MS must be less than TMS_POLL_LEASE_MS",
      });
    }
    const leaseMs = computeConversationLeaseMs({
      llmTimeoutMs: data.LLM_TIMEOUT_MS,
      llmMaxRetries: data.LLM_MAX_RETRIES,
      tmsTimeoutMs: data.TMS_TIMEOUT_MS,
      tmsMaxRetries: data.TMS_MAX_RETRIES,
    });
    if (leaseMs > MAX_CONVERSATION_LEASE_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["LLM_TIMEOUT_MS"],
        message: `combined external call budget produces an unsafe processing lease (${leaseMs}ms > ${MAX_CONVERSATION_LEASE_MS}ms)`,
      });
    }
  });

export type EnvConfig = z.infer<typeof envSchema>;

/**
 * Parses and validates an environment record with Zod.
 * Formats errors with field paths only so raw secret values are never echoed.
 */
export function parseEnv(rawEnv: Record<string, string | undefined>): EnvConfig {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

export const MAX_CONVERSATION_LEASE_MS = 15 * 60_000;

// Bounded per-turn external call assumptions used by the lease budget.
const LLM_CALLS_PER_TURN = 2; // intent extraction + response generation
const TMS_CALLS_PER_TURN = 2; // pincode check + writeback, or writeback + reconcile
const TMS_RATE_LIMIT_MAX_WAIT_MS = TMS_MAX_RATE_LIMIT_PAUSE_SECONDS * 1000;

export function assertSafeConversationLeaseMs(leaseMs: number): number {
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new Error("Invalid conversation processing lease duration");
  }
  if (leaseMs > MAX_CONVERSATION_LEASE_MS) {
    throw new Error(
      `Unsafe conversation processing lease duration (${leaseMs}ms > ${MAX_CONVERSATION_LEASE_MS}ms)`
    );
  }
  return leaseMs;
}

function boundedRetryBackoffMs(params: {
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
  jitterForExp: (expMs: number) => number;
}): number {
  let total = 0;
  for (let attempt = 0; attempt < params.maxRetries; attempt += 1) {
    const exp = Math.min(
      params.maxBackoffMs,
      params.baseBackoffMs * 2 ** attempt
    );
    total += exp + params.jitterForExp(exp);
  }
  return total;
}

/**
 * Computes a worst-case per-turn conversation processing lease duration from configured external call budgets.
 * Includes LLM + TMS timeouts, bounded retry backoff/jitter, and bounded TMS rate-limiter waits.
 */
export function computeConversationLeaseMs(config: {
  llmTimeoutMs?: number;
  llmMaxRetries?: number;
  tmsTimeoutMs?: number;
  tmsMaxRetries?: number;
  bufferMs?: number;
}): number {
  const llmTimeoutMs = config.llmTimeoutMs ?? 15_000;
  const llmMaxRetries = config.llmMaxRetries ?? 2;
  const llmAttempts = llmMaxRetries + 1;
  const llmBackoffPerCall = boundedRetryBackoffMs({
    maxRetries: llmMaxRetries,
    baseBackoffMs: LLM_RETRY_BASE_BACKOFF_MS,
    maxBackoffMs: LLM_RETRY_MAX_BACKOFF_MS,
    jitterForExp: () => LLM_RETRY_MAX_JITTER_MS,
  });
  const llmBudgetMs =
    LLM_CALLS_PER_TURN *
    (llmTimeoutMs * llmAttempts + llmBackoffPerCall);

  const tmsTimeoutMs = config.tmsTimeoutMs ?? 10_000;
  const tmsMaxRetries = config.tmsMaxRetries ?? 3;
  const tmsAttempts = tmsMaxRetries + 1;
  const tmsBackoffPerCall = boundedRetryBackoffMs({
    maxRetries: tmsMaxRetries,
    baseBackoffMs: TMS_RETRY_BASE_BACKOFF_MS,
    maxBackoffMs: TMS_RETRY_MAX_BACKOFF_MS,
    jitterForExp: (expMs) => Math.ceil(expMs * 0.25),
  });
  const tmsBudgetMs =
    TMS_CALLS_PER_TURN *
    (tmsTimeoutMs * tmsAttempts +
      tmsBackoffPerCall +
      TMS_RATE_LIMIT_MAX_WAIT_MS);

  const bufferMs = config.bufferMs ?? 15_000;
  return Math.ceil(llmBudgetMs + tmsBudgetMs + bufferMs);
}

export function computeConversationLeaseFromEnv(
  env: Pick<
    EnvConfig,
    "LLM_TIMEOUT_MS" | "LLM_MAX_RETRIES" | "TMS_TIMEOUT_MS" | "TMS_MAX_RETRIES"
  >
): number {
  return computeConversationLeaseMs({
    llmTimeoutMs: env.LLM_TIMEOUT_MS,
    llmMaxRetries: env.LLM_MAX_RETRIES,
    tmsTimeoutMs: env.TMS_TIMEOUT_MS,
    tmsMaxRetries: env.TMS_MAX_RETRIES,
  });
}

/**
 * Loads `.env` (if present) and validates `process.env`.
 */
export function loadEnv(): EnvConfig {
  dotenv.config();
  return parseEnv(process.env);
}
