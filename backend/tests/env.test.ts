import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import {
  MAX_CONVERSATION_LEASE_MS,
  assertSafeConversationLeaseMs,
  computeConversationLeaseFromEnv,
  computeConversationLeaseMs,
  parseEnv,
} from "../src/config/env.js";
import {
  LLM_RETRY_BASE_BACKOFF_MS,
  LLM_RETRY_MAX_JITTER_MS,
} from "../src/llm/providers/httpHelpers.js";
import {
  createPrismaConversationRepository,
  type ConversationRepository,
} from "../src/repositories/conversationRepository.js";
import { ConversationEngine } from "../src/services/conversationEngine.js";
import { createConversationEngineFromEnv } from "../src/services/conversationEngineFactory.js";
import type { WritebackService } from "../src/services/writebackService.js";
import { TMS_MAX_RATE_LIMIT_PAUSE_SECONDS } from "../src/tms/rateLimiter.js";
import { TMS_RETRY_BASE_BACKOFF_MS, TmsClient } from "../src/tms/client.js";

const VALID_BASE_ENV = {
  DATABASE_URL: "postgresql://user:pass@localhost:5432/reloop",
  TMS_BASE_URL: "https://d2fx6o52qv8n2b.cloudfront.net",
};

describe("parseEnv", () => {
  it("applies safe defaults for optional configuration", () => {
    const config = parseEnv(VALID_BASE_ENV);

    expect(config.PORT).toBe(3000);
    expect(config.NODE_ENV).toBe("development");
    expect(config.LOG_LEVEL).toBe("info");
    expect(config.ENABLE_EVAL_ROUTES).toBe(false);
    expect(config.ENABLE_TMS_POLLER).toBe(false);
    expect(config.TMS_POLL_INTERVAL_MS).toBe(60_000);
    expect(config.TMS_POLL_PAGE_SIZE).toBe(50);
    expect(config.TMS_POLL_LEASE_MS).toBe(300_000);
    expect(config.TMS_POLL_HEARTBEAT_MS).toBe(90_000);
  });

  it("rejects TMS_POLL_HEARTBEAT_MS >= TMS_POLL_LEASE_MS", () => {
    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        TMS_POLL_LEASE_MS: "10000",
        TMS_POLL_HEARTBEAT_MS: "10000",
      })
    ).toThrow(/TMS_POLL_HEARTBEAT_MS/);
  });

  it("parses boolean feature flags accurately without coercion bugs", () => {
    const config = parseEnv({
      ...VALID_BASE_ENV,
      ENABLE_EVAL_ROUTES: "true",
      ENABLE_TMS_POLLER: "false",
    });

    expect(config.ENABLE_EVAL_ROUTES).toBe(true);
    expect(config.ENABLE_TMS_POLLER).toBe(false);
  });

  it("rejects missing DATABASE_URL", () => {
    expect(() => parseEnv({ TMS_BASE_URL: VALID_BASE_ENV.TMS_BASE_URL })).toThrow(
      /Invalid environment configuration/
    );
  });

  it("rejects non-postgres DATABASE_URL without echoing credentials", () => {
    const secretUrl = "mysql://admin:super_secret_pw@db.example.com/reloop";
    let caughtError: Error | undefined;
    try {
      parseEnv({
        DATABASE_URL: secretUrl,
      });
    } catch (err) {
      caughtError = err as Error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError?.message).toMatch(/DATABASE_URL/);
    expect(caughtError?.message).not.toContain("super_secret_pw");
  });

  it("rejects invalid PORT, NODE_ENV, TMS_BASE_URL, and boolean flags", () => {
    expect(() => parseEnv({ ...VALID_BASE_ENV, PORT: "99999" })).toThrow(/PORT/);
    expect(() => parseEnv({ ...VALID_BASE_ENV, NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
    expect(() => parseEnv({ ...VALID_BASE_ENV, TMS_BASE_URL: "not-a-url" })).toThrow(/TMS_BASE_URL/);
    expect(() => parseEnv({ ...VALID_BASE_ENV, ENABLE_EVAL_ROUTES: "yes" })).toThrow(
      /ENABLE_EVAL_ROUTES/
    );
  });

  it("rejects malformed PII hex keys when provided", () => {
    expect(() =>
      parseEnv({ ...VALID_BASE_ENV, PII_ENCRYPTION_KEY: "short-key" })
    ).toThrow(/PII_ENCRYPTION_KEY/);
  });

  it("treats blank optional strings from .env.example as undefined", () => {
    const config = parseEnv({
      ...VALID_BASE_ENV,
      APP_ORIGIN: "",
      STATIC_DIR: "   ",
      LLM_API_KEY: "",
      LLM_MODEL: "",
      LLM_BASE_URL: "",
      DEMO_OPS_PASSCODE: "",
    });
    expect(config.APP_ORIGIN).toBeUndefined();
    expect(config.STATIC_DIR).toBeUndefined();
    expect(config.LLM_API_KEY).toBeUndefined();
    expect(config.LLM_MODEL).toBeUndefined();
    expect(config.LLM_BASE_URL).toBeUndefined();
    expect(config.DEMO_OPS_PASSCODE).toBeUndefined();
  });

  it("requires distinct PII_ENCRYPTION_KEY and PII_HMAC_KEY in production", () => {
    const keyA = "a".repeat(64);
    const keyB = "b".repeat(64);
    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        NODE_ENV: "production",
        PII_HMAC_KEY: keyB,
      })
    ).toThrow(/PII_ENCRYPTION_KEY/);
    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        NODE_ENV: "production",
        PII_ENCRYPTION_KEY: keyA,
      })
    ).toThrow(/PII_HMAC_KEY/);
    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        NODE_ENV: "production",
        PII_ENCRYPTION_KEY: keyA,
        PII_HMAC_KEY: keyA,
      })
    ).toThrow(/distinct/);
    const valid = parseEnv({
      ...VALID_BASE_ENV,
      NODE_ENV: "production",
      PII_ENCRYPTION_KEY: keyA,
      PII_HMAC_KEY: keyB,
    });
    expect(valid.PII_ENCRYPTION_KEY).toBe(keyA);
    expect(valid.PII_HMAC_KEY).toBe(keyB);
  });

  it("derives conversation processing lease duration from configured external call budgets", () => {
    const defaultLease = computeConversationLeaseMs({});
    expect(defaultLease).toBeGreaterThanOrEqual(145_000);
    expect(defaultLease).toBeLessThanOrEqual(MAX_CONVERSATION_LEASE_MS);

    // LLM retries=3: 60s*4 + (250+500+1000) + 3*100ms jitter = 242,050ms per call.
    // TMS retries=3: 15s*4 + (250+500+1000) + (63+125+250)ms jitter + 120s rate-limit wait
    // = 182,188ms per call. Two calls per turn plus 15s buffer.
    const llmPerCall =
      60_000 * 4 +
      (LLM_RETRY_BASE_BACKOFF_MS +
        LLM_RETRY_BASE_BACKOFF_MS * 2 +
        LLM_RETRY_BASE_BACKOFF_MS * 4) +
      3 * LLM_RETRY_MAX_JITTER_MS;
    const tmsBackoff =
      TMS_RETRY_BASE_BACKOFF_MS +
      TMS_RETRY_BASE_BACKOFF_MS * 2 +
      TMS_RETRY_BASE_BACKOFF_MS * 4;
    const tmsJitter =
      Math.ceil(TMS_RETRY_BASE_BACKOFF_MS * 0.25) +
      Math.ceil(TMS_RETRY_BASE_BACKOFF_MS * 2 * 0.25) +
      Math.ceil(TMS_RETRY_BASE_BACKOFF_MS * 4 * 0.25);
    const tmsPerCall =
      15_000 * 4 +
      tmsBackoff +
      tmsJitter +
      TMS_MAX_RATE_LIMIT_PAUSE_SECONDS * 1000;

    const largeLease = computeConversationLeaseMs({
      llmTimeoutMs: 60_000,
      llmMaxRetries: 3,
      tmsTimeoutMs: 15_000,
      tmsMaxRetries: 3,
    });
    expect(largeLease).toBe(2 * llmPerCall + 2 * tmsPerCall + 15_000);
  });

  it("includes bounded TMS rate-limiter waits and retry backoff in the lease budget", () => {
    const minimal = computeConversationLeaseMs({
      llmTimeoutMs: 0,
      llmMaxRetries: 0,
      tmsTimeoutMs: 0,
      tmsMaxRetries: 0,
      bufferMs: 0,
    });
    // Two TMS calls per turn, each can wait up to the 120s rate-limiter ceiling.
    expect(minimal).toBe(2 * TMS_MAX_RATE_LIMIT_PAUSE_SECONDS * 1000);

    const withBackoff = computeConversationLeaseMs({
      llmTimeoutMs: 0,
      llmMaxRetries: 1,
      tmsTimeoutMs: 0,
      tmsMaxRetries: 1,
      bufferMs: 0,
    });
    expect(withBackoff).toBeGreaterThan(minimal);
  });

  it("rejects unsafe combined timeout/retry configurations that exceed the maximum lease", () => {
    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        LLM_TIMEOUT_MS: "60000",
        LLM_MAX_RETRIES: "3",
        TMS_TIMEOUT_MS: "60000",
        TMS_MAX_RETRIES: "5",
      })
    ).toThrow(/unsafe processing lease/);
  });

  it("P3: env configuration changes the actual engine and repository lease", async () => {
    const envLow = parseEnv({
      ...VALID_BASE_ENV,
      LLM_PROVIDER: "none",
      LLM_TIMEOUT_MS: "5000",
      LLM_MAX_RETRIES: "0",
      TMS_TIMEOUT_MS: "5000",
      TMS_MAX_RETRIES: "0",
    });
    const envHigh = parseEnv({
      ...VALID_BASE_ENV,
      LLM_PROVIDER: "none",
      LLM_TIMEOUT_MS: "12000",
      LLM_MAX_RETRIES: "2",
      TMS_TIMEOUT_MS: "8000",
      TMS_MAX_RETRIES: "2",
    });
    const lowLease = computeConversationLeaseFromEnv(envLow);
    const highLease = computeConversationLeaseFromEnv(envHigh);
    expect(lowLease).toBeLessThan(highLease);

    const noopFetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
    const fakePrisma = {} as unknown as PrismaClient;
    const engineLow = createConversationEngineFromEnv({
      env: envLow,
      prisma: fakePrisma,
      tmsFetchImpl: noopFetch,
    });
    const engineHigh = createConversationEngineFromEnv({
      env: envHigh,
      prisma: fakePrisma,
      tmsFetchImpl: noopFetch,
    });
    expect(engineLow.getProcessingLeaseMs()).toBe(lowLease);
    expect(engineHigh.getProcessingLeaseMs()).toBe(highLease);
    expect(engineHigh.getProcessingLeaseMs()).not.toBe(engineLow.getProcessingLeaseMs());

    // Direct engine env injection uses the same budget-derived formula.
    const tmsClient = new TmsClient({ fetchImpl: noopFetch });
    const engineFromEnvOption = new ConversationEngine({
      repository: {} as ConversationRepository,
      tmsClient,
      writebackService: {} as WritebackService,
      env: envHigh,
    });
    expect(engineFromEnvOption.getProcessingLeaseMs()).toBe(highLease);

    // The PostgreSQL repository uses the configured lease to decide claim expiry.
    const captureCutoff = async (leaseMs: number): Promise<Date> => {
      let cutoff: Date | undefined;
      const fakeRepoPrisma = {
        conversation: {
          updateMany: async (args: {
            where: { OR: Array<{ processingClaimedAt?: { lt: Date } }> };
          }) => {
            cutoff = args.where.OR.find((clause) => clause.processingClaimedAt)?.processingClaimedAt?.lt;
            return { count: 1 };
          },
          findFirst: async () => ({ id: "conv_lease", tenantId: "t1" }),
        },
      } as unknown as PrismaClient;
      const repo = createPrismaConversationRepository(fakeRepoPrisma, { leaseMs });
      await repo.claimProcessing("t1", "conv_lease", "tok_lease");
      if (!cutoff) {
        throw new Error("claimProcessing did not compute a lease cutoff");
      }
      return cutoff;
    };

    const beforeLow = Date.now();
    const lowCutoff = await captureCutoff(lowLease);
    const afterLow = Date.now();
    expect(lowCutoff.getTime()).toBeGreaterThanOrEqual(beforeLow - lowLease);
    expect(lowCutoff.getTime()).toBeLessThanOrEqual(afterLow - lowLease);

    const beforeHigh = Date.now();
    const highCutoff = await captureCutoff(highLease);
    const afterHigh = Date.now();
    expect(highCutoff.getTime()).toBeGreaterThanOrEqual(beforeHigh - highLease);
    expect(highCutoff.getTime()).toBeLessThanOrEqual(afterHigh - highLease);
    expect(highCutoff.getTime()).toBeLessThan(lowCutoff.getTime());
  });

  it("P3: rejects unsafe lease values in validators, repository, engine, and factory construction", () => {
    for (const unsafe of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_CONVERSATION_LEASE_MS + 1]) {
      expect(() => assertSafeConversationLeaseMs(unsafe), String(unsafe)).toThrow(
        /lease/
      );
    }

    const fakePrisma = {} as unknown as PrismaClient;
    expect(() =>
      createPrismaConversationRepository(fakePrisma, {
        leaseMs: MAX_CONVERSATION_LEASE_MS + 1,
      })
    ).toThrow(/Unsafe conversation processing lease/);

    const tmsClient = new TmsClient({
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    expect(
      () =>
        new ConversationEngine({
          repository: {} as ConversationRepository,
          tmsClient,
          writebackService: {} as WritebackService,
          leaseMs: 0,
        })
    ).toThrow(/lease/);

    const baseEnv = parseEnv({
      ...VALID_BASE_ENV,
      LLM_PROVIDER: "none",
    });
    expect(() =>
      createConversationEngineFromEnv({
        env: { ...baseEnv, LLM_TIMEOUT_MS: 999_999, LLM_MAX_RETRIES: 3 },
        prisma: fakePrisma,
        tmsFetchImpl: async () => new Response("{}", { status: 200 }),
      })
    ).toThrow(/Unsafe conversation processing lease/);
  });
});
