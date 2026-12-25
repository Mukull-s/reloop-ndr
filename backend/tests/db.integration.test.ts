import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkDatabaseReadiness } from "../src/repositories/prisma.js";

const testDbUrl = process.env.TEST_DATABASE_URL;

describe.runIf(Boolean(testDbUrl))("PostgreSQL live constraint integration", () => {
  const prisma = new PrismaClient({
    datasources: testDbUrl ? { db: { url: testDbUrl } } : undefined,
  });

  let tenantAId = "";
  let tenantBId = "";

  beforeAll(async () => {
    await prisma.$connect();
    const tenantA = await prisma.tenant.create({
      data: {
        name: "Test Tenant A",
        apiKeyHmac: `test_hmac_a_${crypto.randomUUID()}`,
      },
    });
    const tenantB = await prisma.tenant.create({
      data: {
        name: "Test Tenant B",
        apiKeyHmac: `test_hmac_b_${crypto.randomUUID()}`,
      },
    });
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
  });

  afterAll(async () => {
    if (tenantAId || tenantBId) {
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantAId, tenantBId].filter(Boolean) } },
      });
    }
    await prisma.$disconnect();
  });

  it("executes SELECT 1 and passes checkDatabaseReadiness against live PostgreSQL", async () => {
    const rows = await prisma.$queryRawUnsafe<{ ok: number }[]>("SELECT 1 AS ok");
    expect(rows[0]?.ok).toBe(1);

    const readiness = await checkDatabaseReadiness(prisma);
    expect(readiness).toEqual({ ready: true });
  });

  it("enforces (tenantId, awb) and (tenantId, ndrId) per tenant while allowing across tenants", async () => {
    const baseShipment = {
      awb: `TESTAWB_${crypto.randomUUID().slice(0, 8)}`,
      ndrId: `TESTNDR_${crypto.randomUUID().slice(0, 8)}`,
      brand: "TestBrand",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      attemptedAt: new Date(),
      paymentMode: "COD",
      codAmount: 500,
      tmsStatus: "NDR",
      city: "TestCity",
      pincode: "560001",
    };

    const sA = await prisma.shipment.create({
      data: { tenantId: tenantAId, ...baseShipment },
    });
    const sB = await prisma.shipment.create({
      data: { tenantId: tenantBId, ...baseShipment },
    });
    expect(sA.id).not.toBe(sB.id);

    await expect(
      prisma.shipment.create({
        data: { tenantId: tenantAId, ...baseShipment, ndrId: `OTHER_${crypto.randomUUID()}` },
      })
    ).rejects.toThrow();
  });

  it("blocks cross-tenant shipment and conversation associations via composite foreign keys", async () => {
    const shipmentA = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: `TESTAWB_FK_${crypto.randomUUID().slice(0, 8)}`,
        ndrId: `TESTNDR_FK_${crypto.randomUUID().slice(0, 8)}`,
        brand: "TestBrand",
        reasonCode: "ADDRESS_ISSUE",
        attemptedAt: new Date(),
        paymentMode: "COD",
        codAmount: 450,
        tmsStatus: "NDR",
        city: "TestCity",
        pincode: "560001",
      },
    });

    await expect(
      prisma.conversation.create({
        data: {
          tenantId: tenantBId,
          shipmentId: shipmentA.id,
          state: "NDR_RECEIVED",
        },
      })
    ).rejects.toThrow();

    const convA = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: shipmentA.id,
        state: "CONTACTED",
      },
    });

    await expect(
      prisma.message.create({
        data: {
          tenantId: tenantBId,
          conversationId: convA.id,
          seq: 1,
          direction: "outbound",
          senderType: "bot",
          redactedText: "Synthetic test message",
        },
      })
    ).rejects.toThrow();
  });

  it("enforces at most one active conversation per (tenantId, shipmentId) via partial unique index", async () => {
    const shipment = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: `TESTAWB_CONV_${crypto.randomUUID().slice(0, 8)}`,
        ndrId: `TESTNDR_CONV_${crypto.randomUUID().slice(0, 8)}`,
        brand: "TestBrand",
        reasonCode: "COD_NOT_READY",
        attemptedAt: new Date(),
        paymentMode: "COD",
        codAmount: 799,
        tmsStatus: "NDR",
        city: "TestCity",
        pincode: "400001",
      },
    });

    const conv1 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: shipment.id,
        state: "WAITING_CUSTOMER",
        language: "en",
      },
    });

    await expect(
      prisma.conversation.create({
        data: {
          tenantId: tenantAId,
          shipmentId: shipment.id,
          state: "NDR_RECEIVED",
        },
      })
    ).rejects.toThrow();

    await prisma.conversation.update({
      where: { id: conv1.id },
      data: { state: "RESOLVED", resolvedAt: new Date() },
    });

    const conv2 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: shipment.id,
        state: "NDR_RECEIVED",
      },
    });
    expect(conv2.id).not.toBe(conv1.id);

    await prisma.conversation.update({
      where: { id: conv2.id },
      data: { state: "HANDED_TO_OPS", resolvedAt: new Date() },
    });

    const conv3 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: shipment.id,
        state: "COLLECTING_DETAILS",
        language: "hinglish",
      },
    });
    expect(conv3.id).not.toBe(conv2.id);
  });

  it("enforces (tenantId, idempotencyKey) uniqueness within tenant while allowing same key across tenants", async () => {
    const sharedKey = crypto.randomUUID();

    const shipmentA = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: `TESTAWB_WB_A_${crypto.randomUUID().slice(0, 8)}`,
        ndrId: `TESTNDR_WB_A_${crypto.randomUUID().slice(0, 8)}`,
        brand: "TestBrand",
        reasonCode: "FUTURE_DELIVERY_REQUESTED",
        attemptedAt: new Date(),
        paymentMode: "COD",
        codAmount: 650,
        tmsStatus: "NDR",
        city: "TestCity",
        pincode: "110001",
      },
    });
    const convA = await prisma.conversation.create({
      data: { tenantId: tenantAId, shipmentId: shipmentA.id, state: "WRITEBACK_PENDING" },
    });
    const outcomeA = await prisma.outcome.create({
      data: {
        tenantId: tenantAId,
        conversationId: convA.id,
        outcomeType: "reattempt",
        payload: { date: "2026-12-26", slot: "morning" },
        validationStatus: "valid",
      },
    });

    await prisma.writebackOperation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: shipmentA.id,
        outcomeId: outcomeA.id,
        operationType: "reattempt",
        idempotencyKey: sharedKey,
        requestFingerprint: "sha256:test-a",
        status: "pending",
      },
    });

    await expect(
      prisma.writebackOperation.create({
        data: {
          tenantId: tenantAId,
          shipmentId: shipmentA.id,
          outcomeId: outcomeA.id,
          operationType: "reattempt",
          idempotencyKey: sharedKey,
          requestFingerprint: "sha256:test-a-dup",
          status: "pending",
        },
      })
    ).rejects.toThrow();

    const shipmentB = await prisma.shipment.create({
      data: {
        tenantId: tenantBId,
        awb: `TESTAWB_WB_B_${crypto.randomUUID().slice(0, 8)}`,
        ndrId: `TESTNDR_WB_B_${crypto.randomUUID().slice(0, 8)}`,
        brand: "TestBrand",
        reasonCode: "FUTURE_DELIVERY_REQUESTED",
        attemptedAt: new Date(),
        paymentMode: "COD",
        codAmount: 650,
        tmsStatus: "NDR",
        city: "TestCity",
        pincode: "110001",
      },
    });
    const convB = await prisma.conversation.create({
      data: { tenantId: tenantBId, shipmentId: shipmentB.id, state: "WRITEBACK_PENDING" },
    });
    const outcomeB = await prisma.outcome.create({
      data: {
        tenantId: tenantBId,
        conversationId: convB.id,
        outcomeType: "reattempt",
        payload: { date: "2026-12-26", slot: "morning" },
        validationStatus: "valid",
      },
    });

    const wbB = await prisma.writebackOperation.create({
      data: {
        tenantId: tenantBId,
        shipmentId: shipmentB.id,
        outcomeId: outcomeB.id,
        operationType: "reattempt",
        idempotencyKey: sharedKey,
        requestFingerprint: "sha256:test-b",
        status: "pending",
      },
    });
    expect(wbB.idempotencyKey).toBe(sharedKey);
  });
});
