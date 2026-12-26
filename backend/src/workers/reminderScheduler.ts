import type { ConversationRepository } from "../repositories/conversationRepository.js";
import type { ConversationEngine } from "../services/conversationEngine.js";
import { ConflictError } from "../utils/errors.js";
import type { Logger } from "../utils/logger.js";

export interface ReminderSweepMetrics {
  scanned: number;
  remindersSent: number;
  escalatedToOps: number;
  suppressed: number;
  skippedContention: number;
  errors: number;
}

export interface ReminderSchedulerDeps {
  repository: Pick<ConversationRepository, "listEligibleReminderCandidates">;
  conversationEngine: Pick<ConversationEngine, "sendNoReplyReminder">;
  tenantId: string;
  intervalMs: number;
  reminderDelayMs: number;
  escalationDelayMs: number;
  batchSize?: number;
  runOnStart?: boolean;
  now?: () => Date;
  logger?: Logger;
}

/**
 * Periodic tenant-scoped scheduler driving ConversationEngine.sendNoReplyReminder().
 * Guarantees:
 * - At most one reminder per conversation (enforced atomically inside sendNoReplyReminder).
 * - Respects STOP/opt-out and skips terminal/taken-over conversations.
 * - Escalates unanswered REMINDER_SENT conversations to HANDED_TO_OPS without triggering RTO.
 * - Safe against concurrent replicas via DB processing claims (ConflictError treated as skip).
 * Disabled by default via ENABLE_REMINDER_SCHEDULER=false.
 */
export class ReminderScheduler {
  private readonly repository: Pick<
    ConversationRepository,
    "listEligibleReminderCandidates"
  >;
  private readonly conversationEngine: Pick<
    ConversationEngine,
    "sendNoReplyReminder"
  >;
  private readonly tenantId: string;
  private readonly intervalMs: number;
  private readonly reminderDelayMs: number;
  private readonly escalationDelayMs: number;
  private readonly batchSize: number;
  private readonly runOnStart: boolean;
  private readonly now: () => Date;
  private readonly logger?: Logger;

  private started = false;
  private stopping = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeSweep: Promise<ReminderSweepMetrics> | null = null;

  constructor(deps: ReminderSchedulerDeps) {
    this.repository = deps.repository;
    this.conversationEngine = deps.conversationEngine;
    this.tenantId = deps.tenantId;
    this.intervalMs = Math.max(100, deps.intervalMs);
    this.reminderDelayMs = Math.max(1_000, deps.reminderDelayMs);
    this.escalationDelayMs = Math.max(1_000, deps.escalationDelayMs);
    this.batchSize = Math.max(1, Math.min(100, deps.batchSize ?? 25));
    this.runOnStart = deps.runOnStart ?? false;
    this.now = deps.now ?? (() => new Date());
    this.logger = deps.logger;
  }

  public isRunning(): boolean {
    return this.started && !this.stopping;
  }

  public start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopping = false;
    this.logger?.info("Starting no-reply reminder scheduler", {
      tenantId: this.tenantId,
      intervalMs: this.intervalMs,
      reminderDelayMs: this.reminderDelayMs,
      escalationDelayMs: this.escalationDelayMs,
      batchSize: this.batchSize,
    });
    if (this.runOnStart) {
      void this.runScheduledLoop();
    } else {
      this.scheduleNext();
    }
  }

  public async runOnce(): Promise<ReminderSweepMetrics> {
    if (this.activeSweep) {
      return this.activeSweep;
    }
    const sweep = this.executeSweep().finally(() => {
      if (this.activeSweep === sweep) {
        this.activeSweep = null;
      }
    });
    this.activeSweep = sweep;
    return sweep;
  }

  private async executeSweep(): Promise<ReminderSweepMetrics> {
    const metrics: ReminderSweepMetrics = {
      scanned: 0,
      remindersSent: 0,
      escalatedToOps: 0,
      suppressed: 0,
      skippedContention: 0,
      errors: 0,
    };

    const listCandidates = this.repository.listEligibleReminderCandidates;
    if (!listCandidates) {
      return metrics;
    }

    const currentTime = this.now();
    const reminderBefore = new Date(currentTime.getTime() - this.reminderDelayMs);
    const escalationBefore = new Date(
      currentTime.getTime() - this.escalationDelayMs
    );

    const candidates = await listCandidates({
      tenantId: this.tenantId,
      reminderBefore,
      escalationBefore,
      limit: this.batchSize,
    });
    metrics.scanned = candidates.length;

    for (const candidate of candidates) {
      if (this.stopping) {
        break;
      }
      try {
        const result = await this.conversationEngine.sendNoReplyReminder({
          tenantId: this.tenantId,
          conversationId: candidate.id,
          now: currentTime,
        });
        if (!result.suppressed && result.outboundMessages.length > 0) {
          metrics.remindersSent += 1;
        } else if (result.reason === "handed_to_ops_after_reminder") {
          metrics.escalatedToOps += 1;
        } else {
          metrics.suppressed += 1;
        }
      } catch (err) {
        if (err instanceof ConflictError) {
          metrics.skippedContention += 1;
          continue;
        }
        metrics.errors += 1;
        this.logger?.error("Reminder scheduler failed for conversation", {
          tenantId: this.tenantId,
          conversationId: candidate.id,
          error: err instanceof Error ? err : new Error("Reminder error"),
        });
      }
    }

    return metrics;
  }

  private scheduleNext(): void {
    if (this.stopping || !this.started) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runScheduledLoop();
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  private async runScheduledLoop(): Promise<void> {
    if (this.stopping || !this.started) {
      return;
    }
    try {
      await this.runOnce();
    } catch (err) {
      this.logger?.error("Unexpected error in reminder scheduler sweep", {
        tenantId: this.tenantId,
        error: err instanceof Error ? err : new Error("Reminder sweep error"),
      });
    } finally {
      this.scheduleNext();
    }
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.activeSweep) {
      await this.activeSweep;
    }
    this.started = false;
    this.logger?.info("No-reply reminder scheduler stopped gracefully", {
      tenantId: this.tenantId,
    });
  }
}
