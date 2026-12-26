import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { createPrismaConversationRepository } from "../src/repositories/conversationRepository.js";
import { createConversationEngineFromEnv } from "../src/services/conversationEngineFactory.js";
import { TmsClient } from "../src/tms/client.js";

const testDbUrl = process.env.TEST_DATABASE_URL;
const OPS_TOKEN = "ops_test_token_value_1234567890";
const OPS_OPERATOR = "ops-lead-server";

describe.runIf(Boolean(testDbUrl))("Operations API live PostgreSQL integration", () => {
  const prisma = new PrismaClient({
    datasources: testDbUrl ? { db: { url: testDbUrl } } : undefined,
  });

  let tenantAId = "";
  let tenantBId = "";
  let convRescuedId = "";
  let convPendingAddrId = "";
  let convUnknownWbId = "";
  let convOtherTenantId = "";
  let convEscalatedId = "";

  function makeEnv(overrides: Record<string, string | undefined> = {}) {
    return parseEnv({
      NODE_ENV: "test",
      DATABASE_URL: testDbUrl ?? "postgresql://reloop:reloop@localhost:5432/reloop_test",
      ENABLE_EVAL_ROUTES: "false",
      ENABLE_OPS_ROUTES: "true",
      OPS_API_TOKEN: OPS_TOKEN,
      OPS_TENANT_ID: tenantAId,
      OPS_OPERATOR_ID: OPS_OPERATOR,
      LLM_PROVIDER: "none",
      ...overrides,
    });
  }

  beforeAll(async () => {
    await prisma.$connect();

    const tenantA = await prisma.tenant.create({
      data: { name: "Ops Tenant A", apiKeyHmac: `ops_a_${crypto.randomUUID()}` },
    });
    const tenantB = await prisma.tenant.create({
      data: { name: "Ops Tenant B", apiKeyHmac: `ops_b_${crypto.randomUUID()}` },
    });
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;

    const baseTime = new Date("2026-12-25T10:00:00.000Z");

    // 1. Confirmed reattempt (RESCUED, 10 min resolution)
    const s1 = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: "OPSAWB_001",
        ndrId: `NDR_OPS_${crypto.randomUUID().slice(0, 8)}`,
        brand: "Snitch",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        paymentMode: "COD",
        codAmount: 500,
        tmsStatus: "REATTEMPT_SCHEDULED",
        customerName: "Synthetic One",
        customerPhoneEnc: "enc_secret_phone_1",
        customerPhoneHmac: `hmac_${crypto.randomUUID()}`,
        addressEnc: "enc_secret_addr_1",
        city: "Bengaluru",
        pincode: "560038",
        attemptedAt: baseTime,
      },
    });
    const c1 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s1.id,
        state: "RESOLVED",
        language: "en",
        startedAt: new Date(baseTime.getTime()),
        resolvedAt: new Date(baseTime.getTime() + 10 * 60_000),
      },
    });
    convRescuedId = c1.id;
    const o1 = await prisma.outcome.create({
      data: {
        tenantId: tenantAId,
        conversationId: c1.id,
        outcomeType: "reattempt",
        payload: { action: "reattempt", date: "2026-12-26", slot: "morning" },
        validationStatus: "valid",
        confirmedAt: new Date(baseTime.getTime() + 10 * 60_000),
      },
    });
    await prisma.writebackOperation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s1.id,
        outcomeId: o1.id,
        operationType: "reattempt",
        idempotencyKey: crypto.randomUUID(),
        requestFingerprint: "fp1",
        status: "confirmed",
        attemptCount: 1,
        externalRef: {
          status: "REATTEMPT_SCHEDULED",
          next_attempt: { date: "2026-12-26", slot: "morning" },
          address: { line1: "SECRET_LINE_1", landmark: "SECRET_LANDMARK" },
        },
      },
    });
    await prisma.message.createMany({
      data: [
        {
          tenantId: tenantAId,
          conversationId: c1.id,
          seq: 1,
          direction: "outbound",
          senderType: "bot",
          redactedText: "Hi! Please pick a slot.",
          language: "en",
        },
        {
          tenantId: tenantAId,
          conversationId: c1.id,
          seq: 2,
          direction: "inbound",
          senderType: "customer",
          redactedText: "Tomorrow morning",
          language: "en",
        },
      ],
    });
    await prisma.shipmentEvent.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s1.id,
        eventType: "WRITEBACK_REATTEMPT_CONFIRMED",
        source: "writeback",
        description: "Confirmed reattempt",
        metadata: { action: "reattempt", secretLeakKey: "MUST_NOT_APPEAR" },
      },
    });

    // 2. Confirmed prepaid conversion (RESCUED, 30 min resolution)
    const s2 = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: "OPSAWB_002",
        ndrId: `NDR_OPS_${crypto.randomUUID().slice(0, 8)}`,
        brand: "Wakefit",
        reasonCode: "COD_NOT_READY",
        paymentMode: "PREPAID_PENDING",
        codAmount: 1200,
        tmsStatus: "NDR",
        city: "Pune",
        pincode: "411021",
        attemptedAt: new Date(baseTime.getTime() + 1000),
      },
    });
    const c2 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s2.id,
        state: "RESOLVED",
        language: "hinglish",
        startedAt: baseTime,
        resolvedAt: new Date(baseTime.getTime() + 30 * 60_000),
      },
    });
    const o2 = await prisma.outcome.create({
      data: {
        tenantId: tenantAId,
        conversationId: c2.id,
        outcomeType: "prepaid",
        payload: { action: "prepaid", mode: "prepaid" },
        validationStatus: "valid",
        confirmedAt: new Date(baseTime.getTime() + 30 * 60_000),
      },
    });
    await prisma.writebackOperation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s2.id,
        outcomeId: o2.id,
        operationType: "payment_mode",
        idempotencyKey: crypto.randomUUID(),
        requestFingerprint: "fp2",
        status: "confirmed",
        attemptCount: 1,
        externalRef: { payment_mode: "PREPAID_PENDING", payment_link: "https://pay.dellivery.example/OPSAWB_002" },
      },
    });

    // 3. Pending address_update with sensitive pendingAction (must redact line1/landmark!)
    const s3 = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: "OPSAWB_003",
        ndrId: `NDR_OPS_${crypto.randomUUID().slice(0, 8)}`,
        brand: "Plum",
        reasonCode: "ADDRESS_ISSUE",
        paymentMode: "COD",
        codAmount: 450,
        tmsStatus: "NDR",
        city: "Hyderabad",
        pincode: "500032",
        attemptedAt: new Date(baseTime.getTime() + 2000),
      },
    });
    const c3 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s3.id,
        state: "AWAITING_CONFIRMATION",
        language: "en",
        pendingAction: {
          action: "address_update",
          line1: "42 Secret Street",
          landmark: "Hidden Temple",
          city: "Hyderabad",
          pincode: "500032",
        },
        startedAt: baseTime,
      },
    });
    convPendingAddrId = c3.id;

    // 4. Unknown writeback handed to ops (MUST NOT count as rescued!)
    const s4 = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: "OPSAWB_004",
        ndrId: `NDR_OPS_${crypto.randomUUID().slice(0, 8)}`,
        brand: "Mamaearth",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        paymentMode: "COD",
        codAmount: 800,
        tmsStatus: "NDR",
        city: "Mumbai",
        pincode: "400013",
        attemptedAt: new Date(baseTime.getTime() + 3000),
      },
    });
    const c4 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s4.id,
        state: "HANDED_TO_OPS",
        language: "en",
        startedAt: baseTime,
        resolvedAt: new Date(baseTime.getTime() + 5 * 60_000),
      },
    });
    convUnknownWbId = c4.id;
    const o4 = await prisma.outcome.create({
      data: {
        tenantId: tenantAId,
        conversationId: c4.id,
        outcomeType: "reattempt",
        payload: { action: "reattempt", date: "2026-12-26", slot: "evening" },
        validationStatus: "valid",
      },
    });
    await prisma.writebackOperation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s4.id,
        outcomeId: o4.id,
        operationType: "reattempt",
        idempotencyKey: crypto.randomUUID(),
        requestFingerprint: "fp4",
        status: "unknown",
        attemptCount: 1,
        lastErrorCode: "TIMEOUT",
      },
    });

    // 5. OPTED_OUT + confirmed opt_out writeback (MUST NOT count as rescued!)
    const s5 = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: "OPSAWB_005",
        ndrId: `NDR_OPS_${crypto.randomUUID().slice(0, 8)}`,
        brand: "Snitch",
        reasonCode: "CUSTOMER_REFUSED",
        paymentMode: "COD",
        codAmount: 350,
        tmsStatus: "NDR",
        optedOut: true,
        city: "Chennai",
        pincode: "600020",
        attemptedAt: new Date(baseTime.getTime() + 4000),
      },
    });
    const c5 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s5.id,
        state: "OPTED_OUT",
        language: "ta",
        startedAt: baseTime,
        resolvedAt: new Date(baseTime.getTime() + 2 * 60_000),
      },
    });
    const o5 = await prisma.outcome.create({
      data: {
        tenantId: tenantAId,
        conversationId: c5.id,
        outcomeType: "opt_out",
        payload: { action: "opt_out" },
        validationStatus: "valid",
        confirmedAt: new Date(baseTime.getTime() + 2 * 60_000),
      },
    });
    await prisma.writebackOperation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s5.id,
        outcomeId: o5.id,
        operationType: "opt_out",
        idempotencyKey: crypto.randomUUID(),
        requestFingerprint: "fp5",
        status: "confirmed",
        attemptCount: 1,
      },
    });

    // 6. Active conversation to test human takeover
    const s6 = await prisma.shipment.create({
      data: {
        tenantId: tenantAId,
        awb: "OPSAWB_006",
        ndrId: `NDR_OPS_${crypto.randomUUID().slice(0, 8)}`,
        brand: "Sugar",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        paymentMode: "COD",
        codAmount: 900,
        tmsStatus: "NDR",
        city: "Delhi",
        pincode: "110016",
        attemptedAt: new Date(baseTime.getTime() + 5000),
      },
    });
    const c6 = await prisma.conversation.create({
      data: {
        tenantId: tenantAId,
        shipmentId: s6.id,
        state: "WAITING_CUSTOMER",
        language: "en",
        startedAt: baseTime,
      },
    });
    convEscalatedId = c6.id;

    // 7. Other tenant record (MUST NEVER leak to tenant A)
    const sB = await prisma.shipment.create({
      data: {
        tenantId: tenantBId,
        awb: "OTHER_TENANT_AWB",
        ndrId: `NDR_B_${crypto.randomUUID().slice(0, 8)}`,
        brand: "SecretBrand",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        paymentMode: "COD",
        codAmount: 9999,
        tmsStatus: "NDR",
        city: "Kochi",
        pincode: "682001",
        attemptedAt: baseTime,
      },
    });
    const cB = await prisma.conversation.create({
      data: {
        tenantId: tenantBId,
        shipmentId: sB.id,
        state: "WAITING_CUSTOMER",
        language: "en",
        startedAt: baseTime,
      },
    });
    convOtherTenantId = cB.id;
  });

  afterAll(async () => {
    if (tenantAId) await prisma.tenant.delete({ where: { id: tenantAId } }).catch(() => undefined);
    if (tenantBId) await prisma.tenant.delete({ where: { id: tenantBId } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it("gates routes when disabled and rejects missing/invalid OPS_API_TOKEN with 401", async () => {
    const disabledApp = createApp({ env: makeEnv({ ENABLE_OPS_ROUTES: "false" }), prisma });
    expect((await request(disabledApp).get("/api/ops/metrics")).status).toBe(404);

    const app = createApp({ env: makeEnv(), prisma });
    expect((await request(app).get("/api/ops/metrics")).status).toBe(401);
    expect(
      (await request(app).get("/api/ops/metrics").set("Authorization", "Basic abc")).status
    ).toBe(401);
    expect(
      (await request(app).get("/api/ops/metrics").set("Authorization", "Bearer wrong_token")).status
    ).toBe(401);
    expect(
      (await request(app).get("/api/ops/metrics").set("Authorization", `Bearer ${OPS_TOKEN}`)).status
    ).toBe(200);
  });

  it("computes real tenant-scoped metrics excluding opt_out, unknown, and other tenants", async () => {
    const app = createApp({ env: makeEnv(), prisma });
    const res = await request(app)
      .get("/api/ops/metrics")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.totalNdrShipments).toBe(6);
    expect(res.body.contactedShipments).toBe(6);
    expect(res.body.resolvedConversations).toBe(2);
    expect(res.body.confirmedRescuedShipments).toBe(2); // reattempt + prepaid only
    expect(res.body.rescueRatePct).toBe(33.33);
    expect(res.body.avgResolutionMinutes).toBe(20);
    expect(res.body.medianResolutionMinutes).toBe(20);
    expect(res.body.pendingCases).toBe(2); // c3 + c6
    expect(res.body.escalatedCases).toBe(1); // c4
    expect(res.body.breakdown.optedOut).toBe(1);
    expect(res.body.breakdown.writebacksUnknown).toBe(1);
    expect(res.body.breakdown.writebacksConfirmed).toBe(3); // includes opt_out, NOT counted as rescued
    expect(res.body.definitions.rescueRate).toContain("confirmedRescuedShipments");
    expect(res.body.rtoConfirmedShipments).toBe(0);
    expect(res.body.rtoRatePct).toBe(0);
    expect(res.body.reattemptScheduledShipments).toBe(1);
    expect(res.body.deliveredAfterReattemptShipments).toBe(0);
    expect(res.body.reattemptSuccessPct).toBeNull(); // REATTEMPT_SCHEDULED is never counted as delivered
    expect(res.body.aiCost.isEstimated).toBe(true);
    expect(res.body.savings.grossAvoidedRtoLowInr).toBe(300); // 2 * 150
    expect(res.body.savings.grossAvoidedRtoHighInr).toBe(400); // 2 * 200
    expect(res.body.avgTimeFromNdrIngestionMinutes).not.toBeUndefined();
  });

  it("supports search, filters, sorting, pagination, and tenant isolation in shipment queue", async () => {
    const app = createApp({ env: makeEnv(), prisma });

    const allRes = await request(app)
      .get("/api/ops/shipments?sortBy=codAmount&sortDir=desc&page=1&perPage=2")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(allRes.status).toBe(200);
    expect(allRes.body.pagination).toEqual({ page: 1, perPage: 2, total: 6, totalPages: 3 });
    expect(allRes.body.items.map((i: { awb: string }) => i.awb)).toEqual([
      "OPSAWB_002",
      "OPSAWB_006",
    ]);

    const searchRes = await request(app)
      .get("/api/ops/shipments?search=OTHER_TENANT")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.items).toHaveLength(0);

    const filterRes = await request(app)
      .get("/api/ops/shipments?status=escalated")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(filterRes.status).toBe(200);
    expect(filterRes.body.items.map((i: { awb: string }) => i.awb)).toEqual(["OPSAWB_004"]);

    const reasonRes = await request(app)
      .get("/api/ops/shipments?reasonCode=ADDRESS_ISSUE&paymentMode=COD")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(reasonRes.status).toBe(200);
    expect(reasonRes.body.items.map((i: { awb: string }) => i.awb)).toEqual(["OPSAWB_003"]);
  });

  it("returns redacted conversation details without PII or raw addresses and blocks cross-tenant access", async () => {
    const app = createApp({ env: makeEnv(), prisma });

    const detail = await request(app)
      .get(`/api/ops/conversations/${convRescuedId}`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(detail.status).toBe(200);
    const rawDetail = JSON.stringify(detail.body);
    expect(rawDetail).not.toContain("enc_secret_phone_1");
    expect(rawDetail).not.toContain("enc_secret_addr_1");
    expect(rawDetail).not.toContain("SECRET_LINE_1");
    expect(rawDetail).not.toContain("SECRET_LANDMARK");
    expect(rawDetail).not.toContain("MUST_NOT_APPEAR");
    expect(detail.body.messages).toHaveLength(2);
    expect(detail.body.writebacks[0].status).toBe("confirmed");

    const addrDetail = await request(app)
      .get(`/api/ops/conversations/${convPendingAddrId}`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(addrDetail.status).toBe(200);
    expect(JSON.stringify(addrDetail.body)).not.toContain("42 Secret Street");
    expect(JSON.stringify(addrDetail.body)).not.toContain("Hidden Temple");
    expect(addrDetail.body.conversation.pendingAction).toMatchObject({
      action: "address_update",
      city: "Hyderabad",
      pincode: "500032",
      addressRedacted: true,
    });

    const crossTenant = await request(app)
      .get(`/api/ops/conversations/${convOtherTenantId}`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(crossTenant.status).toBe(404);
  });

  it("executes real human takeover using server-derived operatorId, blocks automation, and rejects cross-tenant or terminal takeover", async () => {
    const env = makeEnv();
    const app = createApp({ env, prisma });

    // Cross-tenant takeover rejected
    const crossRes = await request(app)
      .post(`/api/ops/conversations/${convOtherTenantId}/takeover`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`)
      .send({ operatorId: "spoofed-attacker" });
    expect(crossRes.status).toBe(404);

    // Terminal RESOLVED takeover rejected with 409
    const resolvedRes = await request(app)
      .post(`/api/ops/conversations/${convRescuedId}/takeover`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`)
      .send({});
    expect(resolvedRes.status).toBe(409);

    // Valid takeover ignores client-supplied operatorId and uses OPS_OPERATOR_ID
    const okRes = await request(app)
      .post(`/api/ops/conversations/${convEscalatedId}/takeover`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`)
      .send({ operatorId: "spoofed-admin", tenantId: tenantBId });
    expect(okRes.status).toBe(200);
    expect(okRes.body.conversation.state).toBe("HUMAN_TAKEOVER");
    expect(okRes.body.conversation.takenOverBy).toBe(OPS_OPERATOR);
    expect(okRes.body.conversation.humanTakeoverAt).toBeTruthy();

    // Idempotent repeat takeover
    const repeatRes = await request(app)
      .post(`/api/ops/conversations/${convEscalatedId}/takeover`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`)
      .send({});
    expect(repeatRes.status).toBe(200);
    expect(repeatRes.body.conversation.state).toBe("HUMAN_TAKEOVER");

    // Verify automation is completely stopped afterwards
    const engine = createConversationEngineFromEnv({
      env,
      prisma,
      repository: createPrismaConversationRepository(prisma),
      tmsClient: new TmsClient({ fetchImpl: async () => new Response("{}", { status: 200 }) }),
    });
    const suppressedTurn = await engine.processCustomerTurn({
      tenantId: tenantAId,
      conversationId: convEscalatedId,
      apiKey: "unused",
      customerText: "Deliver tomorrow please",
    });
    expect(suppressedTurn.suppressed).toBe(true);
    expect(suppressedTurn.outboundMessages).toHaveLength(0);
    expect(suppressedTurn.conversation.state).toBe("HUMAN_TAKEOVER");

    // Unknown writeback remains excluded from rescued count even after takeover
    const metricsAfter = await request(app)
      .get("/api/ops/metrics")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(metricsAfter.body.escalatedCases).toBe(2);
    expect(metricsAfter.body.confirmedRescuedShipments).toBe(2);

    // Detail reflects takeover & unknown writeback
    const unknownDetail = await request(app)
      .get(`/api/ops/conversations/${convUnknownWbId}`)
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(unknownDetail.body.writebacks[0].status).toBe("unknown");
  });
});
