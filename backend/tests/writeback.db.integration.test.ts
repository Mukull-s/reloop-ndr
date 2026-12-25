import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaWritebackRepository } from "../src/repositories/writebackRepository.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";

const testDbUrl = process.env.TEST_DATABASE_URL;

describe.runIf(Boolean(testDbUrl))("WritebackService live PostgreSQL integration", () => {
  const prisma = new PrismaClient({
    datasources: testDbUrl ? { db: { url: testDbUrl } } : undefined,
  });

  let tenantId = "";
  let shipmentId = "";
  let outcomeId = "";

  beforeAll(async () => {
    await prisma.$connect();
    const tenant = await prisma.tenant.create({
      data: {
        name: "Writeback Test Tenant",
        apiKeyHmac: `wb_hmac_${crypto.randomUUID()}`,
      },
    });
    tenantId = tenant.id;

    const shipment = await prisma.shipment.create({
      data: {
        tenantId,
        awb: `TESTWB_${crypto.randomUUID().slice(0, 8)}`,
        ndrId: `TESTWBNDR_${crypto.randomUUID().slice(0, 8)}`,
        brand: "TestBrand",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        attemptedAt: new Date(),
        paymentMode: "COD",
        codAmount: 499,
        tmsStatus: "NDR",
        city: "Bengaluru",
        pincode: "560038",
      },
    });
    shipmentId = shipment.id;

    const conv = await prisma.conversation.create({
      data: { tenantId, shipmentId, state: "WRITEBACK_PENDING" },
    });
    const outcome = await prisma.outcome.create({
      data: {
        tenantId,
        conversationId: conv.id,
        outcomeType: "reattempt",
        payload: { date: "2026-12-26", slot: "morning" },
        validationStatus: "valid",
      },
    });
    outcomeId = outcome.id;
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.tenant.delete({ where: { id: tenantId } });
    }
    await prisma.$disconnect();
  });

  it("persists pending -> unknown -> confirmed transitions and shipment events in PostgreSQL", async () => {
    let phase: "500" | "reconcile_get" = "500";
    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (phase === "500" && url.includes("/reattempt")) {
          return new Response(
            JSON.stringify({ error: { code: "INTERNAL", message: "Upstream timeout" } }),
            { status: 500 }
          );
        }
        return new Response(
          JSON.stringify({
            awb: "DLV_IGNORED",
            brand: "TestBrand",
            status: "REATTEMPT_SCHEDULED",
            payment_mode: "COD",
            cod_amount: 499,
            address: { line1: "10, Road", city: "Bengaluru", pincode: "560038" },
            next_attempt: { date: "2026-12-26", slot: "morning" },
            opted_out: false,
            timeline: [
              { at: "2026-12-24T06:00:00Z", event: "REATTEMPT_SCHEDULED", detail: "2026-12-26" },
            ],
          }),
          { status: 200 }
        );
      },
    });

    const repo = createPrismaWritebackRepository(prisma);
    const service = new WritebackService({ repository: repo, tmsClient });
    const idempotencyKey = crypto.randomUUID();
    const payload = { date: "2026-12-26", slot: "morning" as const, note: "Confirmed" };

    const execResult = await service.execute({
      tenantId,
      shipmentId,
      outcomeId,
      awb: "TESTAWB_1",
      apiKey: "mock_key",
      idempotencyKey,
      operationType: "reattempt",
      payload,
    });

    expect(execResult.status).toBe("unknown");
    expect(execResult.operation.attemptCount).toBe(1);
    const outcomeWhileUnknown = await prisma.outcome.findUnique({ where: { id: outcomeId } });
    expect(outcomeWhileUnknown?.confirmedAt).toBeNull();

    phase = "reconcile_get";
    const reconcileResult = await service.reconcile({
      tenantId,
      awb: "TESTAWB_1",
      apiKey: "mock_key",
      idempotencyKey,
      operationType: "reattempt",
      payload,
    });

    expect(reconcileResult.status).toBe("confirmed");
    expect(reconcileResult.escalate).toBe(false);

    const persistedOp = await prisma.writebackOperation.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
    expect(persistedOp?.status).toBe("confirmed");
    const outcomeAfterConfirm = await prisma.outcome.findUnique({ where: { id: outcomeId } });
    expect(outcomeAfterConfirm?.confirmedAt).toBeInstanceOf(Date);

    const events = await prisma.shipmentEvent.findMany({
      where: { tenantId, shipmentId },
      orderBy: { createdAt: "asc" },
    });
    expect(events.map((e) => e.eventType)).toEqual([
      "WRITEBACK_REATTEMPT_UNKNOWN",
      "WRITEBACK_REATTEMPT_RECONCILED",
    ]);
  });

  it("sets outcome.confirmedAt on direct confirmed address_update and prepaid writebacks, leaving failed null", async () => {
    const conv = await prisma.conversation.create({
      data: { tenantId, shipmentId, state: "RESOLVED" },
    });
    const addrOutcome = await prisma.outcome.create({
      data: {
        tenantId,
        conversationId: conv.id,
        outcomeType: "address_update",
        payload: { line1: "Flat 1", landmark: "Gate 1", city: "Bengaluru", pincode: "560038" },
        validationStatus: "valid",
      },
    });
    const prepaidOutcome = await prisma.outcome.create({
      data: {
        tenantId,
        conversationId: conv.id,
        outcomeType: "prepaid",
        payload: { mode: "prepaid" },
        validationStatus: "valid",
      },
    });
    const failedOutcome = await prisma.outcome.create({
      data: {
        tenantId,
        conversationId: conv.id,
        outcomeType: "address_update",
        payload: { line1: "Flat 2", landmark: "Gate 2", city: "Bengaluru", pincode: "999999" },
        validationStatus: "valid",
      },
    });

    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/payment-mode")) {
          return new Response(
            JSON.stringify({
              awb: "TESTAWB_P",
              payment_mode: "PREPAID_PENDING",
              payment_link: "https://pay.dellivery.example/TESTAWB_P",
            }),
            { status: 200 }
          );
        }
        if (url.includes("/address") && url.includes("FAIL")) {
          return new Response(
            JSON.stringify({ error: { code: "NOT_SERVICEABLE", message: "No" } }),
            { status: 422 }
          );
        }
        return new Response(
          JSON.stringify({ awb: "TESTAWB_A", status: "NDR" }),
          { status: 200 }
        );
      },
    });

    const repo = createPrismaWritebackRepository(prisma);
    const service = new WritebackService({ repository: repo, tmsClient });

    const addrRes = await service.execute({
      tenantId,
      shipmentId,
      outcomeId: addrOutcome.id,
      awb: "TESTAWB_A",
      apiKey: "mock_key",
      idempotencyKey: crypto.randomUUID(),
      operationType: "address_update",
      payload: { line1: "Flat 1", landmark: "Gate 1", city: "Bengaluru", pincode: "560038" },
    });
    expect(addrRes.status).toBe("confirmed");
    expect((await prisma.outcome.findUnique({ where: { id: addrOutcome.id } }))?.confirmedAt).toBeInstanceOf(Date);

    const prepaidRes = await service.execute({
      tenantId,
      shipmentId,
      outcomeId: prepaidOutcome.id,
      awb: "TESTAWB_P",
      apiKey: "mock_key",
      idempotencyKey: crypto.randomUUID(),
      operationType: "payment_mode",
      payload: { mode: "prepaid" },
    });
    expect(prepaidRes.status).toBe("confirmed");
    expect((await prisma.outcome.findUnique({ where: { id: prepaidOutcome.id } }))?.confirmedAt).toBeInstanceOf(Date);

    const failedRes = await service.execute({
      tenantId,
      shipmentId,
      outcomeId: failedOutcome.id,
      awb: "TESTAWB_FAIL",
      apiKey: "mock_key",
      idempotencyKey: crypto.randomUUID(),
      operationType: "address_update",
      payload: { line1: "Flat 2", landmark: "Gate 2", city: "Bengaluru", pincode: "999999" },
    });
    expect(failedRes.status).toBe("failed");
    expect((await prisma.outcome.findUnique({ where: { id: failedOutcome.id } }))?.confirmedAt).toBeNull();
  });

  it("persists failed status on deterministic 4xx TMS rejection", async () => {
    const tmsClient = new TmsClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { code: "INVALID_PINCODE", message: "Unserviceable" } }),
          { status: 422 }
        ),
    });

    const repo = createPrismaWritebackRepository(prisma);
    const service = new WritebackService({ repository: repo, tmsClient });
    const idempotencyKey = crypto.randomUUID();

    const res = await service.execute({
      tenantId,
      shipmentId,
      outcomeId,
      awb: "TESTAWB_2",
      apiKey: "mock_key",
      idempotencyKey,
      operationType: "address_update",
      payload: {
        line1: "Flat 302",
        landmark: "SBI ATM",
        city: "Bengaluru",
        pincode: "000000",
      },
    });

    expect(res.status).toBe("failed");
    expect(res.errorCode).toBe("INVALID_PINCODE");

    const persistedOp = await prisma.writebackOperation.findUnique({
      where: { tenantId_idempotencyKey: { tenantId, idempotencyKey } },
    });
    expect(persistedOp?.status).toBe("failed");
    expect(persistedOp?.lastErrorCode).toBe("INVALID_PINCODE");
  });
});
