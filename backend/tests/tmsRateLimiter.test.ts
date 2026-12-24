import { describe, expect, it } from "vitest";
import { TmsRateLimiter } from "../src/tms/rateLimiter.js";

describe("TmsRateLimiter", () => {
  it("enforces <= 28 RPM across concurrent callers sharing the same API key", async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const acquiredAt: number[] = [];

    const limiter = new TmsRateLimiter({
      maxRequestsPerMinute: 28,
      windowMs: 60_000,
      now: () => nowMs,
      sleep: (ms) =>
        new Promise((resolve) => {
          setTimeout(() => {
            sleeps.push(ms);
            nowMs += ms;
            resolve();
          }, 0);
        }),
    });

    await Promise.all(
      Array.from({ length: 58 }, async () => {
        await limiter.acquireSlot("shared_key_A");
        acquiredAt.push(nowMs);
      })
    );

    expect(acquiredAt).toHaveLength(58);
    expect(sleeps).toEqual([60_000, 60_000]);
    expect(acquiredAt.slice(0, 28).every((ts) => ts === 1_000_000)).toBe(true);
    expect(acquiredAt.slice(28, 56).every((ts) => ts === 1_060_000)).toBe(true);
    expect(acquiredAt.slice(56, 58).every((ts) => ts === 1_120_000)).toBe(true);
  });

  it("pauses all queued requests for a key when notifyRateLimited is called while keeping other keys independent", async () => {
    let nowMs = 2_000_000;
    const keyASleeps: number[] = [];

    const limiter = new TmsRateLimiter({
      maxRequestsPerMinute: 28,
      windowMs: 60_000,
      now: () => nowMs,
      sleep: async (ms) => {
        keyASleeps.push(ms);
        nowMs += ms;
      },
    });

    await limiter.acquireSlot("key_A");
    limiter.notifyRateLimited("key_A", 13);

    // Key B must proceed immediately with zero sleep despite Key A being paused.
    const sleepsBeforeKeyB = keyASleeps.length;
    await limiter.acquireSlot("key_B");
    expect(keyASleeps.length).toBe(sleepsBeforeKeyB);

    // Key A must wait for the 13s Retry-After pause.
    await limiter.acquireSlot("key_A");
    expect(keyASleeps).toContain(13_000);
  });
});
