import crypto from "node:crypto";
import type {
  PendingConversation,
  PollCheckpoint,
  Shipment,
  Tenant,
} from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type {
  IngestNdrRecordInput,
  IngestNdrRecordResult,
  NdrIngestionRepository,
  PendingClaimArgs,
  PendingConversationWithShipment,
  PendingFailArgs,
  PendingReleaseArgs,
  PendingRetireArgs,
  PollCheckpointAcquireResult,
} from "../src/repositories/ndrIngestionRepository.js";
import type { ConversationEngine } from "../src/services/conversationEngine.js";
import { NdrIngestionService } from "../src/services/ndrIngestionService.js";
import { TmsClient } from "../src/tms/client.js";
import { TmsRateLimiter } from "../src/tms/rateLimiter.js";
import {
  ConflictError,
  PendingClaimLostError,
  PollLockLostError,
} from "../src/utils/errors.js";
import { createLogger } from "../src/utils/logger.js";
import { NdrPollingWorker } from "../src/workers/ndrPoller.js";

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeNdrItem(
  idx: number,
  overrides: Partial<Record<string, unknown>> = {}
) {
  return {
    ndr_id: `NDR_U_${idx}`,
    awb: `DLV_U_${idx}`,
    brand: "Wakefit",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: "Phone switched off",
    attempt_no: 1,
    attempted_at: "2026-12-24T05:00:00.000Z",
    payment_mode: "COD",
    cod_amount: 499,
    customer: {
      name: "Secret Customer Name",
      phone: "9876543210",
      preferred_language: null,
    },
    address: {
      line1: "42B Secret Street",
      city: "Bengaluru",
      pincode: "560038",
    },
    items: [{ sku: "SKU1", name: "Item", qty: 1 }],
    ...overrides,
  };
}

class InMemoryIngestionRepo implements NdrIngestionRepository {
  public checkpoints = new Map<string, PollCheckpoint>();
  public shipments = new Map<string, Shipment>();
  public pending = new Map<string, PendingConversation>();
  public startedShipments: string[] = [];

  async ensureTenant(input: { name: string; apiKeyHmac: string }): Promise<Tenant> {
    const now = new Date();
    return {
      id: "tenant_1",
      name: input.name,
      apiKeyHmac: input.apiKeyHmac,
      source: "ops",
      createdAt: now,
      updatedAt: now,
    };
  }

  async getPollCheckpoint(tenantId: string) {
    return this.checkpoints.get(tenantId) ?? null;
  }

  async acquirePollLock(
    tenantId: string,
    now = new Date()
  ): Promise<PollCheckpointAcquireResult> {
    const existing = this.checkpoints.get(tenantId);
    if (existing?.status === "running") {
      return { acquired: false, reason: "already_running", checkpoint: existing };
    }
    if (
      existing?.status === "backoff" &&
      existing.nextAllowedAt &&
      existing.nextAllowedAt.getTime() > now.getTime()
    ) {
      return { acquired: false, reason: "backoff_active", checkpoint: existing };
    }
    const runToken = crypto.randomUUID();
    const cp: PollCheckpoint = {
      id: existing?.id ?? "cp_1",
      tenantId,
      status: "running",
      runToken,
      lastCompletedPage: 0,
      watermarkAttemptedAt: existing?.watermarkAttemptedAt ?? null,
      nextAllowedAt: null,
      lastErrorCode: null,
      updatedAt: now,
    };
    this.checkpoints.set(tenantId, cp);
    return {
      acquired: true,
      checkpoint: cp,
      resumePage: 1,
      runToken,
    };
  }

  async verifyPollLock(
    tenantId: string,
    runToken: string,
    now = new Date(),
    leaseMs = 5 * 60_000
  ) {
    const cur = this.checkpoints.get(tenantId);
    const cutoff = now.getTime() - leaseMs;
    if (
      !cur ||
      cur.status !== "running" ||
      cur.runToken !== runToken ||
      cur.updatedAt.getTime() < cutoff
    ) {
      throw new PollLockLostError("Stale runToken or expired lease");
    }
    return cur;
  }

  async heartbeatPollLock(
    tenantId: string,
    runToken: string,
    now = new Date(),
    leaseMs = 5 * 60_000
  ) {
    const cur = this.checkpoints.get(tenantId);
    const cutoff = now.getTime() - leaseMs;
    if (
      !cur ||
      cur.status !== "running" ||
      cur.runToken !== runToken ||
      cur.updatedAt.getTime() < cutoff
    ) {
      throw new PollLockLostError("Stale runToken or expired lease");
    }
    const next: PollCheckpoint = { ...cur, updatedAt: now };
    this.checkpoints.set(tenantId, next);
    return next;
  }

  async markPageCompleted(
    tenantId: string,
    page: number,
    maxAttemptedAt: Date | null,
    runToken: string,
    now = new Date(),
    leaseMs = 5 * 60_000
  ) {
    const cur = this.checkpoints.get(tenantId)!;
    const cutoff = now.getTime() - leaseMs;
    if (
      cur.status !== "running" ||
      cur.runToken !== runToken ||
      cur.updatedAt.getTime() < cutoff
    ) {
      throw new PollLockLostError("Stale runToken or expired lease");
    }
    const next: PollCheckpoint = {
      ...cur,
      lastCompletedPage: page,
      watermarkAttemptedAt: maxAttemptedAt ?? cur.watermarkAttemptedAt,
      updatedAt: now,
    };
    this.checkpoints.set(tenantId, next);
    return next;
  }

  async markSweepCompleted(
    tenantId: string,
    maxAttemptedAt: Date | null,
    runToken: string,
    now = new Date(),
    leaseMs = 5 * 60_000
  ) {
    const cur = this.checkpoints.get(tenantId)!;
    const cutoff = now.getTime() - leaseMs;
    if (
      cur.status !== "running" ||
      cur.runToken !== runToken ||
      cur.updatedAt.getTime() < cutoff
    ) {
      throw new PollLockLostError("Stale runToken or expired lease");
    }
    const next: PollCheckpoint = {
      ...cur,
      status: "idle",
      runToken: null,
      lastCompletedPage: 0,
      watermarkAttemptedAt: maxAttemptedAt ?? cur.watermarkAttemptedAt,
      nextAllowedAt: null,
      lastErrorCode: null,
      updatedAt: now,
    };
    this.checkpoints.set(tenantId, next);
    return next;
  }

  async markBackoff(
    tenantId: string,
    lastErrorCode: string,
    nextAllowedAt: Date,
    runToken: string,
    now = new Date(),
    leaseMs = 5 * 60_000
  ) {
    const cur = this.checkpoints.get(tenantId)!;
    const cutoff = now.getTime() - leaseMs;
    if (
      cur.status !== "running" ||
      cur.runToken !== runToken ||
      cur.updatedAt.getTime() < cutoff
    ) {
      throw new PollLockLostError("Stale runToken or expired lease");
    }
    const next: PollCheckpoint = {
      ...cur,
      status: "backoff",
      runToken: null,
      lastErrorCode,
      nextAllowedAt,
      updatedAt: now,
    };
    this.checkpoints.set(tenantId, next);
    return next;
  }

  async releasePollLockOnStop(
    tenantId: string,
    runToken: string,
    now = new Date(),
    leaseMs = 5 * 60_000
  ) {
    const cur = this.checkpoints.get(tenantId);
    const cutoff = now.getTime() - leaseMs;
    if (
      !cur ||
      cur.status !== "running" ||
      cur.runToken !== runToken ||
      cur.updatedAt.getTime() < cutoff
    ) {
      throw new PollLockLostError("Stale runToken or expired lease");
    }
    this.checkpoints.set(tenantId, {
      ...cur,
      status: "idle",
      runToken: null,
      updatedAt: now,
    });
  }

  async findShipmentByAwb(tenantId: string, awb: string) {
    return this.shipments.get(`${tenantId}:${awb}`) ?? null;
  }

  async findShipmentById(tenantId: string, shipmentId: string) {
    return (
      [...this.shipments.values()].find(
        (s) => s.tenantId === tenantId && s.id === shipmentId
      ) ?? null
    );
  }

  async isPhoneOptedOut() {
    return false;
  }

  async listPendingConversations(
    tenantId: string,
    now = new Date()
  ): Promise<PendingConversationWithShipment[]> {
    const results: PendingConversationWithShipment[] = [];
    for (const p of this.pending.values()) {
      const due =
        ((p.status === "pending" || p.status === "retry_wait") &&
          (!p.nextAttemptAt || p.nextAttemptAt.getTime() <= now.getTime())) ||
        (p.status === "processing" &&
          p.claimLeaseExpiresAt !== null &&
          p.claimLeaseExpiresAt.getTime() <= now.getTime());
      if (p.tenantId === tenantId && due) {
        const shipment = [...this.shipments.values()].find(
          (s) => s.tenantId === tenantId && s.id === p.shipmentId
        );
        if (shipment) {
          results.push({ ...p, shipment });
        }
      }
    }
    return results;
  }

  async claimPendingConversation(
    input: PendingClaimArgs
  ): Promise<PendingConversation | null> {
    await this.verifyPollLock(
      input.tenantId,
      input.pollRunToken,
      input.now,
      input.pollLeaseMs
    );
    const k = `${input.tenantId}:${input.shipmentId}:${input.ndrId}:${input.attemptNo}`;
    const cur = this.pending.get(k);
    if (!cur) return null;
    const next: PendingConversation = {
      ...cur,
      status: "processing",
      claimToken: input.claimToken,
      claimLeaseExpiresAt: new Date(input.now.getTime() + input.leaseMs),
      attemptCount: cur.attemptCount + 1,
      nextAttemptAt: null,
      updatedAt: input.now,
    };
    this.pending.set(k, next);
    return next;
  }

  async markPendingConversationFailed(
    input: PendingFailArgs
  ): Promise<PendingConversation> {
    await this.verifyPollLock(
      input.tenantId,
      input.pollRunToken,
      input.now,
      input.pollLeaseMs
    );
    const k = `${input.tenantId}:${input.shipmentId}:${input.ndrId}:${input.attemptNo}`;
    const existing = this.pending.get(k);
    if (
      !existing ||
      existing.status !== "processing" ||
      existing.claimToken !== input.claimToken
    ) {
      throw new PendingClaimLostError("Pending claim lost");
    }
    const next: PendingConversation = {
      ...existing,
      status: "retry_wait",
      lastError: input.errorCode,
      nextAttemptAt: new Date(input.now.getTime() + 5_000),
      claimToken: null,
      claimLeaseExpiresAt: null,
      updatedAt: input.now,
    };
    this.pending.set(k, next);
    return next;
  }

  async retirePendingConversation(
    input: PendingRetireArgs
  ): Promise<PendingConversation> {
    await this.verifyPollLock(
      input.tenantId,
      input.pollRunToken,
      input.now,
      input.pollLeaseMs
    );
    const k = `${input.tenantId}:${input.shipmentId}:${input.ndrId}:${input.attemptNo}`;
    const existing = this.pending.get(k);
    if (
      !existing ||
      existing.status !== "processing" ||
      existing.claimToken !== input.claimToken
    ) {
      throw new PendingClaimLostError("Pending claim lost");
    }
    const next: PendingConversation = {
      ...existing,
      status: input.status ?? "retired",
      retirementReason: input.reason,
      lastError: input.reason,
      retiredAt: input.now,
      nextAttemptAt: null,
      claimToken: null,
      claimLeaseExpiresAt: null,
      updatedAt: input.now,
    };
    this.pending.set(k, next);
    return next;
  }

  async releasePendingConversationClaim(input: PendingReleaseArgs): Promise<void> {
    await this.verifyPollLock(
      input.tenantId,
      input.pollRunToken,
      input.now,
      input.pollLeaseMs
    );
    const k = `${input.tenantId}:${input.shipmentId}:${input.ndrId}:${input.attemptNo}`;
    const existing = this.pending.get(k);
    if (
      !existing ||
      existing.status !== "processing" ||
      existing.claimToken !== input.claimToken
    ) {
      throw new PendingClaimLostError("Pending claim lost");
    }
    this.pending.set(k, {
      ...existing,
      status: "pending",
      attemptCount: Math.max(0, existing.attemptCount - 1),
      claimToken: null,
      claimLeaseExpiresAt: null,
      nextAttemptAt: null,
      updatedAt: input.now,
    });
  }

  async ingestNdrRecord(input: IngestNdrRecordInput): Promise<IngestNdrRecordResult> {
    if (input.expectedRunToken) {
      const cur = this.checkpoints.get(input.tenantId);
      if (!cur || cur.status !== "running" || cur.runToken !== input.expectedRunToken) {
        throw new ConflictError("Stale runToken");
      }
    }
    const key = `${input.tenantId}:${input.awb}`;
    const existing = this.shipments.get(key);
    const now = new Date();
    const row: Shipment = {
      id: existing?.id ?? `ship_${input.awb}`,
      tenantId: input.tenantId,
      awb: input.awb,
      ndrId: input.ndrId,
      brand: input.brand,
      reasonCode: input.reasonCode,
      courierRemark: input.courierRemark,
      attemptNo: input.attemptNo,
      attemptedAt: input.attemptedAt,
      paymentMode: input.paymentMode,
      codAmount: input.codAmount,
      tmsStatus: input.tmsStatus,
      customerName: input.customerName,
      customerPhoneEnc: input.customerPhoneEnc,
      customerPhoneHmac: input.customerPhoneHmac,
      addressEnc: input.addressEnc,
      city: input.city,
      pincode: input.pincode,
      preferredLanguage: input.preferredLanguage,
      optedOut: input.optedOut,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.shipments.set(key, row);
    const eligible = !existing && Boolean(input.customerPhoneHmac) && !input.optedOut;
    if (eligible) {
      const pendingKey = `${input.tenantId}:${row.id}:${input.ndrId}:${input.attemptNo}`;
      if (!this.pending.has(pendingKey)) {
        this.pending.set(pendingKey, {
          id: crypto.randomUUID(),
          tenantId: input.tenantId,
          shipmentId: row.id,
          ndrId: input.ndrId,
          attemptNo: input.attemptNo,
          status: "pending",
          claimToken: null,
          claimLeaseExpiresAt: null,
          attemptCount: 0,
          nextAttemptAt: null,
          lastError: null,
          retirementReason: null,
          completedAt: null,
          retiredAt: null,
          createdAt: now,
          updatedAt: now,
        });
      }
    }
    return {
      outcome: existing ? "duplicate_ignored" : "created",
      shipment: row,
      eligibleForConversation: eligible,
      ...(eligible ? {} : { skipReason: existing ? "duplicate_ndr_event" : "ineligible" }),
    };
  }
}

describe("NdrIngestionService & NdrPollingWorker (mocked TMS)", () => {
  it("paginates open NDRs cleanly, enriches partial NDRs via getShipment, and never logs PII or API keys", async () => {
    const repo = new InMemoryIngestionRepo();
    const logs: string[] = [];
    const logger = createLogger("debug", (line) => logs.push(line));
    const lookupCalls: string[] = [];

    const tmsClient = new TmsClient({
      rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
      sleep: async () => undefined,
      logger,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/ndr") {
          const page = Number(url.searchParams.get("page"));
          if (page === 1) {
            return jsonResponse({
              data: [
                makeNdrItem(1),
                // Partial record missing brand, payment_mode, address.city -> triggers getShipment
                makeNdrItem(2, {
                  brand: null,
                  payment_mode: null,
                  address: { pincode: "560038" },
                }),
              ],
              page: 1,
              per_page: 2,
              total: 3,
              next_page: 2,
            });
          }
          return jsonResponse({
            data: [makeNdrItem(3)],
            page: 2,
            per_page: 2,
            total: 3,
            next_page: null,
          });
        }
        if (url.pathname === "/v1/shipments/DLV_U_2") {
          lookupCalls.push(url.pathname);
          return jsonResponse({
            awb: "DLV_U_2",
            brand: "Snitch",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 799,
            address: { line1: "100 Main Rd", city: "Mumbai", pincode: "400013" },
            next_attempt: null,
            opted_out: false,
            timeline: [],
          });
        }
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Missing" } }, 404);
      },
    });

    const startedIds: string[] = [];
    const mockEngine = {
      async startConversation(p: { tenantId: string; shipmentId: string }) {
        startedIds.push(p.shipmentId);
        return { conversation: { id: `c_${p.shipmentId}` }, outboundMessages: ["Hi"], suppressed: false };
      },
    } as unknown as ConversationEngine;

    const service = new NdrIngestionService({
      repository: repo,
      tmsClient,
      conversationEngine: mockEngine,
      logger,
      piiHmacKey: "11".repeat(32),
      piiEncryptionKey: "22".repeat(32),
    });

    const res = await service.pollOnce({
      tenantId: "t1",
      apiKey: "tms_live_super_secret_key",
      pageSize: 2,
    });

    expect(res.status).toBe("completed");
    expect(res.pagesFetched).toBe(2);
    expect(res.recordsReceived).toBe(3);
    expect(res.shipmentsCreated).toBe(3);
    expect(res.conversationsCreated).toBe(3);
    expect(res.lastCompletedPage).toBe(0); // Reset on completed sweep
    expect(lookupCalls).toEqual(["/v1/shipments/DLV_U_2"]);
    expect(startedIds).toEqual(["ship_DLV_U_1", "ship_DLV_U_2", "ship_DLV_U_3"]);

    const enriched = repo.shipments.get("t1:DLV_U_2");
    expect(enriched?.brand).toBe("Snitch");
    expect(enriched?.city).toBe("Mumbai");
    expect(enriched?.customerPhoneEnc).toMatch(/^v1:/);
    expect(enriched?.addressEnc).toMatch(/^v1:/);

    const joinedLogs = logs.join("\n");
    expect(joinedLogs).not.toContain("tms_live_super_secret_key");
    expect(joinedLogs).not.toContain("9876543210");
    expect(joinedLogs).not.toContain("Secret Customer Name");
    expect(joinedLogs).not.toContain("42B Secret Street");
  });

  it("handles empty pages, pagination loop termination, 429 Retry-After backoff, and transient 500 retries", async () => {
    const repo = new InMemoryIngestionRepo();
    const mockEngine = {
      async startConversation() {
        return { conversation: { id: "c1" }, outboundMessages: [], suppressed: false };
      },
    } as unknown as ConversationEngine;

    // 1. Empty page completes cleanly
    const emptyService = new NdrIngestionService({
      repository: repo,
      tmsClient: new TmsClient({
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null }),
      }),
      conversationEngine: mockEngine,
    });
    const emptyRes = await emptyService.pollOnce({ tenantId: "t_empty", apiKey: "k1" });
    expect(emptyRes.status).toBe("completed");
    expect(emptyRes.pagesFetched).toBe(1);
    expect(emptyRes.recordsReceived).toBe(0);

    // 2. Non-advancing next_page is rejected by loop guard
    const loopService = new NdrIngestionService({
      repository: repo,
      tmsClient: new TmsClient({
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({ data: [makeNdrItem(1)], page: 1, per_page: 50, total: 2, next_page: 1 }),
      }),
      conversationEngine: mockEngine,
    });
    const loopRes = await loopService.pollOnce({ tenantId: "t_loop", apiKey: "k2" });
    expect(loopRes.status).toBe("failed");
    expect(loopRes.lastErrorCode).toBe("PAGINATION_NON_ADVANCING");

    // 3. 429 Retry-After sets backoff and pauses subsequent polls until nextAllowedAt
    let nowMs = 1_000_000;
    const rateService = new NdrIngestionService({
      repository: repo,
      now: () => new Date(nowMs),
      tmsClient: new TmsClient({
        maxRetries: 0,
        rateLimiter: new TmsRateLimiter({ now: () => nowMs, sleep: async () => undefined }),
        fetchImpl: async () =>
          jsonResponse(
            { error: { code: "RATE_LIMITED", message: "Too many" } },
            429,
            { "Retry-After": "12" }
          ),
      }),
      conversationEngine: mockEngine,
    });
    const first429 = await rateService.pollOnce({ tenantId: "t_429", apiKey: "k3" });
    expect(first429.status).toBe("failed");
    expect(first429.retryOrRateLimitEvents).toBe(1);
    const cp = await repo.getPollCheckpoint("t_429");
    expect(cp?.status).toBe("backoff");
    expect(cp?.nextAllowedAt?.getTime()).toBe(nowMs + 12_000);

    const skippedDuringBackoff = await rateService.pollOnce({ tenantId: "t_429", apiKey: "k3" });
    expect(skippedDuringBackoff.status).toBe("skipped_backoff");

    // 4. Transient 500s recover via TmsClient retry
    let attempts500 = 0;
    const retry500Service = new NdrIngestionService({
      repository: repo,
      tmsClient: new TmsClient({
        baseBackoffMs: 1,
        maxBackoffMs: 5,
        sleep: async () => undefined,
        fetchImpl: async () => {
          attempts500 += 1;
          if (attempts500 <= 2) {
            return jsonResponse({ error: { code: "INTERNAL", message: "Flaky" } }, 500);
          }
          return jsonResponse({ data: [makeNdrItem(9)], page: 1, per_page: 50, total: 1, next_page: null });
        },
      }),
      conversationEngine: mockEngine,
    });
    const res500 = await retry500Service.pollOnce({ tenantId: "t_500", apiKey: "k4" });
    expect(res500.status).toBe("completed");
    expect(res500.shipmentsCreated).toBe(1);
    expect(attempts500).toBe(3);
  });

  it("prevents overlapping polling cycles and supports graceful worker shutdown", async () => {
    const repo = new InMemoryIngestionRepo();
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    let fetchCount = 0;

    const service = new NdrIngestionService({
      repository: repo,
      tmsClient: new TmsClient({
        sleep: async () => undefined,
        fetchImpl: async () => {
          fetchCount += 1;
          await fetchGate;
          return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
        },
      }),
      conversationEngine: {
        async startConversation() {
          return { conversation: { id: "c" }, outboundMessages: [], suppressed: false };
        },
      } as unknown as ConversationEngine,
    });

    const worker = new NdrPollingWorker({
      ingestionService: service,
      tenantId: "t_worker",
      apiKey: "k_w",
      intervalMs: 100,
      runOnStart: false,
    });

    worker.start();
    const p1 = worker.triggerOnce();
    const p2 = worker.triggerOnce();

    await vi.waitFor(() => expect(fetchCount).toBe(1));

    let stopCompleted = false;
    const stopPromise = worker.stop().then(() => {
      stopCompleted = true;
    });
    await Promise.resolve();
    expect(stopCompleted).toBe(false); // Graceful shutdown waits for in-flight cycle

    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    await stopPromise;
    expect(fetchCount).toBe(1); // Non-overlapping single active cycle
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(stopCompleted).toBe(true);
    expect(worker.isRunning()).toBe(false);
  });

  it("5A.1: honors per-item getShipment 429 Retry-After >= 15s and always restarts sweeps at page 1 to recover shifted NDRs", async () => {
    const repo = new InMemoryIngestionRepo();
    let nowMs = 2_000_000;
    let retryAfterHeader = "45";

    const mockEngine = {
      async startConversation(p: { shipmentId: string }) {
        return { conversation: { id: `c_${p.shipmentId}` }, outboundMessages: [], suppressed: false };
      },
    } as unknown as ConversationEngine;

    const rate429Service = new NdrIngestionService({
      repository: repo,
      now: () => new Date(nowMs),
      tmsClient: new TmsClient({
        maxRetries: 0,
        rateLimiter: new TmsRateLimiter({ now: () => nowMs, sleep: async () => undefined }),
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            return jsonResponse({
              data: [
                makeNdrItem(10, {
                  brand: null,
                  payment_mode: null,
                  address: null,
                }),
              ],
              page: 1,
              per_page: 50,
              total: 1,
              next_page: null,
            });
          }
          return jsonResponse(
            { error: { code: "RATE_LIMITED", message: "Slow down" } },
            429,
            { "Retry-After": retryAfterHeader }
          );
        },
      }),
      conversationEngine: mockEngine,
    });

    const rLong = await rate429Service.pollOnce({ tenantId: "t_item_429", apiKey: "k_429_a" });
    expect(rLong.status).toBe("partial_failure");
    const cpLong = await repo.getPollCheckpoint("t_item_429");
    expect(cpLong?.nextAllowedAt?.getTime()).toBe(nowMs + 45_000);

    // Shorter server Retry-After respects 15_000ms minimum backoff
    retryAfterHeader = "5";
    nowMs += 50_000;
    const rShort = await rate429Service.pollOnce({ tenantId: "t_item_429", apiKey: "k_429_b" });
    expect(rShort.status).toBe("partial_failure");
    const cpShort = await repo.getPollCheckpoint("t_item_429");
    expect(cpShort?.nextAllowedAt?.getTime()).toBe(nowMs + 15_000);

    // Page-shift scenario: page 1 & page 2 fetched, page 1 closes shifting NDR #3 from page 3 onto page 2;
    // subsequent full sweep restarts from page 1 and discovers shifted NDR #3 safely.
    let sweep = 1;
    const requestedPages: number[] = [];
    const shiftService = new NdrIngestionService({
      repository: repo,
      tmsClient: new TmsClient({
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          const page = Number(url.searchParams.get("page"));
          requestedPages.push(page);
          if (sweep === 1) {
            if (page === 1) {
              return jsonResponse({ data: [makeNdrItem(101)], page: 1, per_page: 1, total: 3, next_page: 2 });
            }
            if (page === 2) {
              return jsonResponse({ data: [makeNdrItem(102)], page: 2, per_page: 1, total: 3, next_page: 3 });
            }
            // Simulate NDR 101 closing between page 2 & page 3 -> NDR 103 shifts into page 2, so page 3 is empty
            return jsonResponse({ data: [], page: 3, per_page: 1, total: 2, next_page: null });
          }
          // Next full sweep restarts at page 1 and finds shifted open NDR 103
          if (page === 1) {
            return jsonResponse({ data: [makeNdrItem(102)], page: 1, per_page: 1, total: 2, next_page: 2 });
          }
          return jsonResponse({ data: [makeNdrItem(103)], page: 2, per_page: 1, total: 2, next_page: null });
        },
      }),
      conversationEngine: mockEngine,
    });

    const s1 = await shiftService.pollOnce({ tenantId: "t_shift", apiKey: "k_shift", pageSize: 1 });
    expect(s1.status).toBe("completed");
    expect(repo.shipments.has("t_shift:DLV_U_103")).toBe(false); // Shifted during sweep 1

    sweep = 2;
    const s2 = await shiftService.pollOnce({ tenantId: "t_shift", apiKey: "k_shift", pageSize: 1 });
    expect(s2.status).toBe("completed");
    expect(requestedPages).toEqual([1, 2, 3, 1, 2]); // Sweep 2 starts cleanly at page 1
    expect(repo.shipments.has("t_shift:DLV_U_103")).toBe(true); // Discovered on next full sweep
    expect(s2.duplicatesIgnored).toBe(1);
    expect(s2.shipmentsCreated).toBe(1);
  });

  it("5A.2: preserves 429 Retry-After across default TmsClient retries through the shared rate limiter and picks max Retry-After across failed items", async () => {
    const repo = new InMemoryIngestionRepo();
    let nowMs = 5_000_000;
    const sleepCalls: number[] = [];
    const rateLimiter = new TmsRateLimiter({
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    });
    const acquireSpy = vi.spyOn(rateLimiter, "acquireSlot");
    const fetchPaths: string[] = [];

    const mockEngine = {
      async startConversation(p: { shipmentId: string }) {
        return { conversation: { id: `c_${p.shipmentId}` }, outboundMessages: [], suppressed: false };
      },
    } as unknown as ConversationEngine;

    // 1. Default TmsClient maxRetries (3): 429 Retry-After: 45 survives all retries,
    // every retry passes through shared rateLimiter.acquireSlot, and poller applies >= 45s backoff.
    const defaultRetryService = new NdrIngestionService({
      repository: repo,
      now: () => new Date(nowMs),
      tmsClient: new TmsClient({
        rateLimiter,
        sleep: async (ms) => {
          nowMs += ms;
        },
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          fetchPaths.push(url.pathname);
          if (url.pathname === "/v1/ndr") {
            return jsonResponse({
              data: [
                makeNdrItem(201, {
                  brand: null,
                  payment_mode: null,
                  address: null,
                }),
              ],
              page: 1,
              per_page: 50,
              total: 1,
              next_page: null,
            });
          }
          return jsonResponse(
            { error: { code: "RATE_LIMITED", message: "Busy" } },
            429,
            { "Retry-After": "45" }
          );
        },
      }),
      conversationEngine: mockEngine,
    });

    const retryRes = await defaultRetryService.pollOnce({
      tenantId: "t_retry_429",
      apiKey: "k_retry_shared",
    });
    expect(retryRes.status).toBe("partial_failure");
    expect(retryRes.recordsFailed).toBe(1);
    // 1 listNdrs + 4 getShipment attempts (initial + 3 retries)
    expect(fetchPaths).toEqual([
      "/v1/ndr",
      "/v1/shipments/DLV_U_201",
      "/v1/shipments/DLV_U_201",
      "/v1/shipments/DLV_U_201",
      "/v1/shipments/DLV_U_201",
    ]);
    // Every HTTP call (including retries) acquired its slot through the shared rate limiter.
    expect(acquireSpy).toHaveBeenCalledTimes(5);
    expect(acquireSpy).toHaveBeenCalledWith("k_retry_shared");
    // Rate limiter paused for 45_000ms between each 429 retry.
    expect(sleepCalls.filter((ms) => ms === 45_000).length).toBeGreaterThanOrEqual(3);
    const cpRetry = await repo.getPollCheckpoint("t_retry_429");
    expect(cpRetry?.status).toBe("backoff");
    expect(cpRetry?.nextAllowedAt?.getTime()).toBe(nowMs + 45_000);

    // 2. Two failed items on one page with Retry-After 20s and 65s -> uses 65_000ms max.
    let page2Now = 8_000_000;
    const multiLimiter = new TmsRateLimiter({
      now: () => page2Now,
      sleep: async (ms) => {
        page2Now += ms;
      },
    });
    const multiItemService = new NdrIngestionService({
      repository: repo,
      now: () => new Date(page2Now),
      tmsClient: new TmsClient({
        maxRetries: 0,
        rateLimiter: multiLimiter,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            return jsonResponse({
              data: [
                makeNdrItem(301, { brand: null, payment_mode: null, address: null }),
                makeNdrItem(302, { brand: null, payment_mode: null, address: null }),
              ],
              page: 1,
              per_page: 50,
              total: 2,
              next_page: null,
            });
          }
          if (url.pathname === "/v1/shipments/DLV_U_301") {
            return jsonResponse(
              { error: { code: "RATE_LIMITED", message: "Slow 20" } },
              429,
              { "Retry-After": "20" }
            );
          }
          return jsonResponse(
            { error: { code: "RATE_LIMITED", message: "Slow 65" } },
            429,
            { "Retry-After": "65" }
          );
        },
      }),
      conversationEngine: mockEngine,
    });

    const multiRes = await multiItemService.pollOnce({
      tenantId: "t_multi_429",
      apiKey: "k_multi_429",
    });
    expect(multiRes.status).toBe("partial_failure");
    expect(multiRes.recordsFailed).toBe(2);
    const cpMulti = await repo.getPollCheckpoint("t_multi_429");
    expect(cpMulti?.nextAllowedAt?.getTime()).toBe(page2Now + 65_000);
  });
});
