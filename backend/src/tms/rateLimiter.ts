import crypto from "node:crypto";

export interface RateLimiterOptions {
  maxRequestsPerMinute?: number;
  windowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface KeyBucket {
  timestamps: number[];
  pausedUntil: number;
  queueTail: Promise<void>;
}

const DEFAULT_MAX_RPM = 28;
const DEFAULT_WINDOW_MS = 60_000;
export const TMS_MAX_RATE_LIMIT_PAUSE_SECONDS = 120;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hashApiKey(apiKey: string): string {
  return crypto.createHash("sha256").update(apiKey).digest("hex");
}

/**
 * Shared per-API-key request scheduler enforcing <= 28 requests/minute
 * and honoring HTTP 429 Retry-After pauses across concurrent callers.
 */
export class TmsRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly buckets = new Map<string, KeyBucket>();

  constructor(options: RateLimiterOptions = {}) {
    this.maxRequests = options.maxRequestsPerMinute ?? DEFAULT_MAX_RPM;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  private getBucket(apiKey: string): KeyBucket {
    const keyHash = hashApiKey(apiKey);
    let bucket = this.buckets.get(keyHash);
    if (!bucket) {
      bucket = {
        timestamps: [],
        pausedUntil: 0,
        queueTail: Promise.resolve(),
      };
      this.buckets.set(keyHash, bucket);
    }
    return bucket;
  }

  /**
   * Pauses all queued and upcoming requests for this API key until Retry-After elapses.
   */
  public notifyRateLimited(apiKey: string, retryAfterSeconds = 1): void {
    const bucket = this.getBucket(apiKey);
    const clampedSeconds = Math.max(
      1,
      Math.min(retryAfterSeconds, TMS_MAX_RATE_LIMIT_PAUSE_SECONDS)
    );
    const resumeAt = this.now() + clampedSeconds * 1000;
    if (resumeAt > bucket.pausedUntil) {
      bucket.pausedUntil = resumeAt;
    }
  }

  /**
   * Serializes slot acquisition per key so concurrent callers cannot bypass the limit.
   */
  public async acquireSlot(apiKey: string): Promise<void> {
    const bucket = this.getBucket(apiKey);

    const slotPromise = bucket.queueTail.then(async () => {
      while (true) {
        const currentTime = this.now();

        if (bucket.pausedUntil > currentTime) {
          await this.sleep(bucket.pausedUntil - currentTime);
          continue;
        }

        const cutoff = currentTime - this.windowMs;
        while (bucket.timestamps.length > 0 && (bucket.timestamps[0] ?? 0) <= cutoff) {
          bucket.timestamps.shift();
        }

        if (bucket.timestamps.length < this.maxRequests) {
          bucket.timestamps.push(this.now());
          return;
        }

        const oldest = bucket.timestamps[0] ?? currentTime;
        const waitMs = Math.max(1, oldest + this.windowMs - currentTime);
        await this.sleep(waitMs);
      }
    });

    // Keep queue moving even if a caller somehow rejects, though acquireSlot only resolves.
    bucket.queueTail = slotPromise.catch(() => undefined);
    return slotPromise;
  }
}
