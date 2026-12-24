import type { Logger } from "../utils/logger.js";
import type { NdrIngestionService, PollCycleMetrics } from "../services/ndrIngestionService.js";

export interface NdrPollingWorkerDeps {
  ingestionService: NdrIngestionService;
  tenantId: string;
  apiKey: string;
  intervalMs: number;
  pageSize?: number;
  runOnStart?: boolean;
  logger?: Logger;
}

export class NdrPollingWorker {
  private readonly ingestionService: NdrIngestionService;
  private readonly tenantId: string;
  private readonly apiKey: string;
  private readonly intervalMs: number;
  private readonly pageSize: number;
  private readonly runOnStart: boolean;
  private readonly logger?: Logger;

  private started = false;
  private stopping = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeCycle: Promise<PollCycleMetrics> | null = null;

  constructor(deps: NdrPollingWorkerDeps) {
    this.ingestionService = deps.ingestionService;
    this.tenantId = deps.tenantId;
    this.apiKey = deps.apiKey;
    this.intervalMs = Math.max(100, deps.intervalMs);
    this.pageSize = Math.max(1, Math.min(50, deps.pageSize ?? 50));
    this.runOnStart = deps.runOnStart ?? true;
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

    this.logger?.info("Starting TMS NDR polling worker", {
      tenantId: this.tenantId,
      intervalMs: this.intervalMs,
      pageSize: this.pageSize,
    });

    if (this.runOnStart) {
      void this.runScheduledLoop();
    } else {
      this.scheduleNext();
    }
  }

  public async triggerOnce(): Promise<PollCycleMetrics> {
    if (this.activeCycle) {
      return this.activeCycle;
    }
    const runPromise = this.ingestionService
      .pollOnce({
        tenantId: this.tenantId,
        apiKey: this.apiKey,
        pageSize: this.pageSize,
        shouldStop: () => this.stopping,
      })
      .finally(() => {
        if (this.activeCycle === runPromise) {
          this.activeCycle = null;
        }
      });
    this.activeCycle = runPromise;
    return runPromise;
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
      await this.triggerOnce();
    } catch (err) {
      this.logger?.error("Unexpected error in NDR polling worker cycle", {
        tenantId: this.tenantId,
        error: err instanceof Error ? err : new Error("Polling cycle failure"),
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
    if (this.activeCycle) {
      await this.activeCycle;
    }
    this.started = false;
    this.logger?.info("TMS NDR polling worker stopped gracefully", {
      tenantId: this.tenantId,
    });
  }
}
