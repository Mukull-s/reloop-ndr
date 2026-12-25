import type { WritebackOperation, WritebackStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import type {
  CreatePendingWritebackInput,
  CreateShipmentEventInput,
  WritebackRepository,
} from "../src/repositories/writebackRepository.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";
import { ConflictError } from "../src/utils/errors.js";

class InMemoryWritebackRepository implements WritebackRepository {
  public readonly operations = new Map<string, WritebackOperation>();
  public readonly events: CreateShipmentEventInput[] = [];
  public callOrder: string[] = [];

  async findByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<WritebackOperation | null> {
    for (const op of this.operations.values()) {
      if (op.tenantId === tenantId && op.idempotencyKey === idempotencyKey) {
        return op;
      }
    }
    return null;
  }

  async createPending(input: CreatePendingWritebackInput): Promise<WritebackOperation> {
    this.callOrder.push("repo:createPending");
    const now = new Date();
    const op: WritebackOperation = {
      id: `op_${this.operations.size + 1}`,
      tenantId: input.tenantId,
      shipmentId: input.shipmentId,
      outcomeId: input.outcomeId,
      operationType: input.operationType,
      idempotencyKey: input.idempotencyKey,
      requestFingerprint: input.requestFingerprint,
      status: "pending",
      externalRef: null,
      attemptCount: 0,
      lastErrorCode: null,
      createdAt: now,
      updatedAt: now,
    };
    this.operations.set(op.id, op);
    return op;
  }

  async updateStatus(
    id: string,
    status: WritebackStatus,
    data: {
      attemptCount: number;
      externalRef?: Record<string, unknown> | null;
      lastErrorCode?: string | null;
    }
  ): Promise<WritebackOperation> {
    this.callOrder.push(`repo:updateStatus:${status}`);
    const existing = this.operations.get(id);
    if (!existing) {
      throw new Error("Operation missing");
    }
    const updated: WritebackOperation = {
      ...existing,
      status,
      attemptCount: data.attemptCount,
      externalRef: (data.externalRef ?? existing.externalRef) as WritebackOperation["externalRef"],
      lastErrorCode:
        data.lastErrorCode !== undefined ? data.lastErrorCode : existing.lastErrorCode,
      updatedAt: new Date(),
    };
    this.operations.set(id, updated);
    return updated;
  }

  async recordShipmentEvent(input: CreateShipmentEventInput): Promise<void> {
    this.events.push(input);
  }
}

describe("WritebackService & Reconciliation", () => {
  it("persists pending before TMS write, confirms on 200, and deduplicates repeat calls", async () => {
    const repo = new InMemoryWritebackRepository();
    let tmsCalls = 0;

    const tmsClient = new TmsClient({
      fetchImpl: async () => {
        repo.callOrder.push("tms:post");
        tmsCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const key = "44444444-4444-4444-8444-444444444444";

    const first = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "reattempt",
      payload: { date: "2026-12-26", slot: "morning", note: "confirmed" },
    });

    expect(first.status).toBe("confirmed");
    expect(first.reusedExisting).toBe(false);
    expect(repo.callOrder).toEqual([
      "repo:createPending",
      "tms:post",
      "repo:updateStatus:confirmed",
    ]);

    const replay = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "reattempt",
      payload: { date: "2026-12-26", slot: "morning", note: "confirmed" },
    });

    expect(replay.status).toBe("confirmed");
    expect(replay.reusedExisting).toBe(true);
    expect(tmsCalls).toBe(1);

    await expect(
      service.execute({
        tenantId: "t1",
        shipmentId: "s1",
        outcomeId: "o1",
        awb: "DLV1",
        apiKey: "api_k1",
        idempotencyKey: key,
        operationType: "reattempt",
        payload: { date: "2026-12-27", slot: "evening", note: "changed" },
      })
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it("marks deterministic 4xx errors as failed without retrying", async () => {
    const repo = new InMemoryWritebackRepository();
    const tmsClient = new TmsClient({
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: "INVALID_DATE", message: "Sunday" } }), {
          status: 400,
        }),
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const res = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: "55555555-5555-4555-8555-555555555555",
      operationType: "reattempt",
      payload: { date: "2026-12-27", slot: "morning", note: "" },
    });

    expect(res.status).toBe("failed");
    expect(res.errorCode).toBe("INVALID_DATE");
  });

  it("marks 500/timeout as unknown, reuses same idempotencyKey, and reconciles conservatively", async () => {
    const repo = new InMemoryWritebackRepository();
    let mode: "500" | "get_opted_out" = "500";

    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (mode === "500" && url.includes("/opt-out")) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Timeout" } }), {
            status: 500,
          });
        }
        return new Response(
          JSON.stringify({
            awb: "DLV1",
            brand: "TestBrand",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 500,
            address: { line1: "10, Road", city: "Mumbai", pincode: "400001" },
            next_attempt: null,
            opted_out: true,
            timeline: [{ at: "2026-12-24T06:00:00Z", event: "OPTED_OUT", detail: "STOP" }],
          }),
          { status: 200 }
        );
      },
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const key = "66666666-6666-4666-8666-666666666666";

    const writeRes = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "opt_out",
      payload: {},
    });
    expect(writeRes.status).toBe("unknown");

    mode = "get_opted_out";
    const reconciled = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "opt_out",
      payload: {},
    });
    expect(reconciled.status).toBe("confirmed");
    expect(reconciled.escalate).toBe(false);
  });

  it("keeps address_update UNKNOWN and escalates when shipment GET omits landmark verification", async () => {
    const repo = new InMemoryWritebackRepository();
    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/address")) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "500" } }), {
            status: 500,
          });
        }
        return new Response(
          JSON.stringify({
            awb: "DLV1",
            brand: "TestBrand",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 500,
            // Notice: line1/city/pincode match, but GET omits landmark and timeline lacks it.
            address: { line1: "Flat 302", city: "Bengaluru", pincode: "560038" },
            next_attempt: null,
            opted_out: false,
            timeline: [{ at: "2026-12-24T06:00:00Z", event: "ADDRESS_UPDATED", detail: "Updated" }],
          }),
          { status: 200 }
        );
      },
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const key = "77777777-7777-4777-8777-777777777777";

    await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "address_update",
      payload: { line1: "Flat 302", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    });

    const rec = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "address_update",
      payload: { line1: "Flat 302", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    });

    expect(rec.status).toBe("unknown");
    expect(rec.escalate).toBe(true);
    expect(rec.reason).toBe("landmark_not_verifiable_from_shipment_get");
  });

  it("keeps payment_mode UNKNOWN when payment_link is required but absent, and reconciles RTO conservatively", async () => {
    const repo = new InMemoryWritebackRepository();
    let shipmentStatus = "NDR";

    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/payment-mode") || url.includes("/rto")) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "500" } }), {
            status: 500,
          });
        }
        if (url.includes("/v1/ndr?awb=")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  ndr_id: "NDR1",
                  awb: "DLV1",
                  brand: "TestBrand",
                  reason_code: "CUSTOMER_REFUSED",
                  courier_remark: "Refused",
                  attempt_no: 1,
                  attempted_at: "2026-12-24T05:00:00Z",
                  payment_mode: "COD",
                  cod_amount: 500,
                  customer: { name: "Test", phone: "9000000000", preferred_language: null },
                  address: { line1: "10, Road", city: "Mumbai", pincode: "400001" },
                  items: [{ sku: "S1", name: "Item", qty: 1 }],
                  status: shipmentStatus === "RTO" ? "closed" : "open",
                },
              ],
              page: 1,
              per_page: 1,
              total: 1,
              next_page: null,
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            awb: "DLV1",
            brand: "TestBrand",
            status: shipmentStatus,
            payment_mode: "PREPAID",
            cod_amount: 500,
            address: { line1: "10, Road", city: "Mumbai", pincode: "400001" },
            next_attempt: null,
            opted_out: false,
            timeline: [],
          }),
          { status: 200 }
        );
      },
    });

    const service = new WritebackService({ repository: repo, tmsClient });

    const payKey = "88888888-8888-4888-8888-888888888888";
    await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: payKey,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
    });

    const payNoLink = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: payKey,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
      requirePaymentLink: true,
    });
    expect(payNoLink.status).toBe("unknown");
    expect(payNoLink.escalate).toBe(true);
    expect(payNoLink.reason).toBe("payment_link_not_recoverable_from_get");

    const payModeOnly = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: payKey,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
      requirePaymentLink: false,
    });
    expect(payModeOnly.status).toBe("confirmed");

    const rtoKey = "99999999-9999-4999-8999-999999999999";
    await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o2",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: rtoKey,
      operationType: "rto",
      payload: { reason: "Customer refused" },
    });

    const rtoStillNdr = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: rtoKey,
      operationType: "rto",
      payload: { reason: "Customer refused" },
    });
    expect(rtoStillNdr.status).toBe("unknown");
    expect(rtoStillNdr.escalate).toBe(true);

    shipmentStatus = "RTO";
    const rtoConfirmed = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: rtoKey,
      operationType: "rto",
      payload: { reason: "Customer refused" },
    });
    expect(rtoConfirmed.status).toBe("confirmed");
  });

  it("handles lost response after server-side mutation via same Idempotency-Key retry or GET reconciliation", async () => {
    const repo = new InMemoryWritebackRepository();
    let serverMutated = false;
    let simulateLostResponse = true;
    const seenKeys: string[] = [];

    const tmsClient = new TmsClient({
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes("/payment-mode")) {
          const key = headers.get("idempotency-key") ?? "";
          seenKeys.push(key);
          // Server processes the mutation!
          serverMutated = true;
          if (simulateLostResponse) {
            throw new TypeError("socket hang up / connection reset");
          }
          return new Response(
            JSON.stringify({
              awb: "DLV1",
              status: "NDR",
              payment_mode: "PREPAID_PENDING",
              payment_link: "https://pay.dellivery.example/DLV1",
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            awb: "DLV1",
            brand: "boAt",
            status: "NDR",
            payment_mode: serverMutated ? "PREPAID_PENDING" : "COD",
            cod_amount: 649,
            address: { line1: "10, Road", city: "Mumbai", pincode: "400012" },
            next_attempt: null,
            payment_link: serverMutated ? "https://pay.dellivery.example/DLV1" : null,
            opted_out: false,
            timeline: serverMutated
              ? [
                  {
                    at: "2026-12-24T08:20:00Z",
                    event: "PAYMENT_LINK_SENT",
                    detail: "https://pay.dellivery.example/DLV1",
                  },
                ]
              : [],
          }),
          { status: 200 }
        );
      },
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const idemKey = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

    // 1. First write succeeds on server but response is lost -> marked UNKNOWN (not confirmed).
    const first = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: idemKey,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
    });
    expect(first.status).toBe("unknown");
    expect(seenKeys).toEqual([idemKey]);

    // 2. Reconcile via GET /v1/shipments/{awb} -> confirms PREPAID_PENDING + recovers payment_link.
    const rec = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: idemKey,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
      requirePaymentLink: true,
    });
    expect(rec.status).toBe("confirmed");
    expect(rec.escalate).toBe(false);
    expect(rec.operation.externalRef).toMatchObject({
      payment_link: "https://pay.dellivery.example/DLV1",
    });

    // 3. Also verify retry with same idempotencyKey works if reconciled before confirmation.
    const key2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    simulateLostResponse = true;
    const lost = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o2",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key2,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
    });
    expect(lost.status).toBe("unknown");

    simulateLostResponse = false;
    const retried = await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o2",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key2,
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
    });
    expect(retried.status).toBe("confirmed");
    expect(seenKeys.slice(-2)).toEqual([key2, key2]);
  });

  it("confirms address_update when shipment GET exposes matching address including landmark", async () => {
    const repo = new InMemoryWritebackRepository();
    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        if (String(input).includes("/address")) {
          return new Response(JSON.stringify({ error: { code: "INTERNAL", message: "500" } }), {
            status: 500,
          });
        }
        return new Response(
          JSON.stringify({
            awb: "DLV1",
            brand: "Plum",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 749,
            address: {
              line1: "Flat 302",
              landmark: "SBI ATM",
              city: "Bengaluru",
              pincode: "560038",
            },
            next_attempt: null,
            opted_out: false,
            timeline: [
              { at: "2026-12-24T08:20:06Z", event: "ADDRESS_UPDATED", detail: "Flat 302, 560038" },
            ],
          }),
          { status: 200 }
        );
      },
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const key = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await service.execute({
      tenantId: "t1",
      shipmentId: "s1",
      outcomeId: "o1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "address_update",
      payload: { line1: "Flat 302", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    });

    const rec = await service.reconcile({
      tenantId: "t1",
      awb: "DLV1",
      apiKey: "api_k1",
      idempotencyKey: key,
      operationType: "address_update",
      payload: { line1: "Flat 302", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    });
    expect(rec.status).toBe("confirmed");
    expect(rec.escalate).toBe(false);
    expect(rec.reason).toBe("address_and_landmark_verified");
  });

  it("6.2 P1: marks payment_mode POST 200 without payment_link as unknown rather than confirmed", async () => {
    const repo = new InMemoryWritebackRepository();
    const tmsClient = new TmsClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            awb: "DLV_NOLINK",
            status: "NDR",
            payment_mode: "PREPAID_PENDING",
            opted_out: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        ),
    });

    const service = new WritebackService({ repository: repo, tmsClient });
    const res = await service.execute({
      tenantId: "t1",
      shipmentId: "s_nl",
      outcomeId: "o_nl",
      awb: "DLV_NOLINK",
      apiKey: "api_k1",
      idempotencyKey: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
    });

    expect(res.status).toBe("unknown");
    expect(res.errorCode).toBe("MISSING_PAYMENT_LINK");
    expect(res.operation.status).toBe("unknown");
    expect(res.operation.lastErrorCode).toBe("MISSING_PAYMENT_LINK");
    expect(repo.events.some((e) => e.eventType === "WRITEBACK_PAYMENT_MODE_UNKNOWN")).toBe(
      true
    );
    expect(repo.events.some((e) => e.eventType === "WRITEBACK_PAYMENT_MODE_CONFIRMED")).toBe(
      false
    );
  });
});
