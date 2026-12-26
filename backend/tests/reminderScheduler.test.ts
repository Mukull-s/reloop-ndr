import { describe, expect, it, vi } from "vitest";
import { ReminderScheduler } from "../src/workers/reminderScheduler.js";
import { ConflictError } from "../src/utils/errors.js";
import type { Conversation } from "@prisma/client";

const TENANT_A = "11111111-1111-4111-8111-111111111111";

function fakeConv(id: string, state: Conversation["state"]): Conversation {
  return {
    id,
    tenantId: TENANT_A,
    shipmentId: "s-1",
    ndrId: "NDR-1",
    attemptNo: 1,
    state,
    language: "en",
    pendingAction: null,
    reminderSentAt: state === "REMINDER_SENT" ? new Date("2026-12-26T00:00:00Z") : null,
    humanTakeoverAt: null,
    takenOverBy: null,
    processingToken: null,
    processingClaimedAt: null,
    version: 1,
    startedAt: new Date("2026-12-25T23:00:00Z"),
    resolvedAt: null,
    updatedAt: new Date("2026-12-25T23:00:00Z"),
  };
}

describe("ReminderScheduler", () => {
  it("scopes candidate queries strictly by tenant and dispatches reminders and escalations", async () => {
    const fixedNow = new Date("2026-12-26T02:00:00.000Z");
    const listEligibleReminderCandidates = vi.fn(async () => [
      { id: "c-remind", state: "WAITING_CUSTOMER" as const },
      { id: "c-escalate", state: "REMINDER_SENT" as const },
      { id: "c-optout", state: "WAITING_CUSTOMER" as const },
      { id: "c-race", state: "CONTACTED" as const },
    ]);

    const sendNoReplyReminder = vi.fn(async ({ conversationId }: { conversationId: string }) => {
      if (conversationId === "c-remind") {
        return {
          conversation: fakeConv("c-remind", "REMINDER_SENT"),
          outboundMessages: ["Friendly reminder"],
          suppressed: false,
        };
      }
      if (conversationId === "c-escalate") {
        return {
          conversation: fakeConv("c-escalate", "HANDED_TO_OPS"),
          outboundMessages: [],
          suppressed: true,
          reason: "handed_to_ops_after_reminder",
        };
      }
      if (conversationId === "c-optout") {
        return {
          conversation: fakeConv("c-optout", "OPTED_OUT"),
          outboundMessages: [],
          suppressed: true,
          reason: "opted_out",
        };
      }
      throw new ConflictError("Already claimed by another worker");
    });

    const scheduler = new ReminderScheduler({
      repository: { listEligibleReminderCandidates },
      conversationEngine: { sendNoReplyReminder },
      tenantId: TENANT_A,
      intervalMs: 60_000,
      reminderDelayMs: 30 * 60_000,
      escalationDelayMs: 60 * 60_000,
      batchSize: 10,
      now: () => fixedNow,
    });

    const metrics = await scheduler.runOnce();
    expect(listEligibleReminderCandidates).toHaveBeenCalledWith({
      tenantId: TENANT_A,
      reminderBefore: new Date("2026-12-26T01:30:00.000Z"),
      escalationBefore: new Date("2026-12-26T01:00:00.000Z"),
      limit: 10,
    });
    expect(metrics).toEqual({
      scanned: 4,
      remindersSent: 1,
      escalatedToOps: 1,
      suppressed: 1,
      skippedContention: 1,
      errors: 0,
    });
  });

  it("deduplicates overlapping runOnce calls and stops cleanly without launching extra sweeps", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const listEligibleReminderCandidates = vi.fn(async () => {
      await gate;
      return [];
    });
    const sendNoReplyReminder = vi.fn();

    const scheduler = new ReminderScheduler({
      repository: { listEligibleReminderCandidates },
      conversationEngine: { sendNoReplyReminder },
      tenantId: TENANT_A,
      intervalMs: 60_000,
      reminderDelayMs: 10_000,
      escalationDelayMs: 20_000,
    });

    const p1 = scheduler.runOnce();
    const p2 = scheduler.runOnce();
    release();
    const [m1, m2] = await Promise.all([p1, p2]);
    expect(listEligibleReminderCandidates).toHaveBeenCalledTimes(1);
    expect(m1).toEqual(m2);
    await scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
  });
});
