import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaConversationRepository } from "../src/repositories/conversationRepository.js";
import { createPrismaNdrIngestionRepository } from "../src/repositories/ndrIngestionRepository.js";
import { createPrismaWritebackRepository } from "../src/repositories/writebackRepository.js";
import { ConversationEngine } from "../src/services/conversationEngine.js";
import { NdrIngestionService } from "../src/services/ndrIngestionService.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";
import { TmsRateLimiter } from "../src/tms/rateLimiter.js";
import {
  ConflictError,
  PendingClaimLostError,
  PollLockLostError,
} from "../src/utils/errors.js";
import { computeKeyedHmac } from "../src/utils/pii.js";

const testDbUrl = process.env.TEST_DATABASE_URL;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeNdr(
  awb: string,
  ndrId: string,
  overrides: Partial<Record<string, unknown>> = {}
) {
  return {
    ndr_id: ndrId,
    awb,
    brand: "Wakefit",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: "Phone switched off",
    attempt_no: 1,
    attempted_at: "2026-12-24T05:00:00.000Z",
    payment_mode: "COD",
    cod_amount: 499,
    customer: {
      name: "Customer Test",
      phone: "9876543210",
      preferred_language: null,
    },
    address: {
      line1: "10, MG Road",
      city: "Bengaluru",
      pincode: "560038",
    },
    items: [{ sku: "SKU1", name: "Pillow", qty: 1 }],
    ...overrides,
  };
}

describe.runIf(Boolean(testDbUrl))(
  "NdrIngestionService live PostgreSQL integration",
  () => {
    const prisma = new PrismaClient({
      datasources: testDbUrl ? { db: { url: testDbUrl } } : undefined,
    });
    const createdTenantIds: string[] = [];

    async function createTestTenant(label: string) {
      const tenant = await prisma.tenant.create({
        data: {
          name: label,
          apiKeyHmac: `ingest_hmac_${crypto.randomUUID()}`,
        },
      });
      createdTenantIds.push(tenant.id);
      return tenant;
    }

    function buildHarness(tmsClient: TmsClient) {
      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
      });
      const service = new NdrIngestionService({
        repository: ingRepo,
        tmsClient,
        conversationEngine: engine,
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
      });
      return { ingRepo, engine, service };
    }

    beforeAll(async () => {
      await prisma.$connect();
    });

    afterAll(async () => {
      for (const id of createdTenantIds) {
        await prisma.tenant.delete({ where: { id } }).catch(() => undefined);
      }
      await prisma.$disconnect();
    });

    it("isolates tenants, deduplicates repeated/overlapping NDRs, and prevents duplicate active conversations", async () => {
      const tenantA = await createTestTenant("Tenant A");
      const tenantB = await createTestTenant("Tenant B");
      const sharedAwb = `SHARED_${crypto.randomUUID().slice(0, 8)}`;
      const sharedNdr = `NDR_SHARED_${crypto.randomUUID().slice(0, 8)}`;

      let pollRound = 1;
      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () => {
          // Return same NDR on page 1 and repeated across consecutive polls
          return jsonResponse({
            data: [
              makeNdr(sharedAwb, sharedNdr),
              makeNdr(sharedAwb, sharedNdr), // duplicate on same page
            ],
            page: 1,
            per_page: 50,
            total: 2,
            next_page: pollRound === 1 ? null : null,
          });
        },
      });

      const { service } = buildHarness(tmsClient);

      const a1 = await service.pollOnce({ tenantId: tenantA.id, apiKey: "keyA" });
      pollRound = 2;
      const a2 = await service.pollOnce({ tenantId: tenantA.id, apiKey: "keyA" });
      const b1 = await service.pollOnce({ tenantId: tenantB.id, apiKey: "keyB" });

      expect(a1.shipmentsCreated).toBe(1);
      expect(a1.duplicatesIgnored).toBe(1);
      expect(a1.conversationsCreated).toBe(1);

      expect(a2.shipmentsCreated).toBe(0);
      expect(a2.duplicatesIgnored).toBe(2);
      expect(a2.conversationsCreated).toBe(0);

      expect(b1.shipmentsCreated).toBe(1);
      expect(b1.conversationsCreated).toBe(1);

      const convA = await prisma.conversation.findMany({ where: { tenantId: tenantA.id } });
      const convB = await prisma.conversation.findMany({ where: { tenantId: tenantB.id } });
      expect(convA).toHaveLength(1);
      expect(convB).toHaveLength(1);
      expect(convA[0]?.state).toBe("WAITING_CUSTOMER");
    });

    it("handles concurrent ingestion without duplicate shipments or conversations", async () => {
      const tenant = await createTestTenant("Concurrent Tenant");
      const awb = `CONC_${crypto.randomUUID().slice(0, 8)}`;
      const ndrId = `NDR_CONC_${crypto.randomUUID().slice(0, 8)}`;
      const tmsClient = new TmsClient({
        sleep: async () => undefined,
        fetchImpl: async () => jsonResponse({ ok: true }),
      });
      const { ingRepo } = buildHarness(tmsClient);

      const payload = {
        tenantId: tenant.id,
        ndrId,
        awb,
        brand: "Wakefit",
        reasonCode: "ADDRESS_ISSUE",
        courierRemark: "Landmark missing",
        attemptNo: 1,
        attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
        paymentMode: "COD",
        codAmount: 599,
        tmsStatus: "NDR",
        customerName: "User",
        customerPhoneEnc: null,
        customerPhoneHmac: computeKeyedHmac("+919876543210", "ab".repeat(32)),
        addressEnc: null,
        city: "Bengaluru",
        pincode: "560038",
        preferredLanguage: null,
        optedOut: false,
      };

      const results = await Promise.all([
        ingRepo.ingestNdrRecord(payload),
        ingRepo.ingestNdrRecord(payload),
        ingRepo.ingestNdrRecord(payload),
      ]);

      expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "duplicate_ignored")).toHaveLength(2);
      const ships = await prisma.shipment.findMany({ where: { tenantId: tenant.id, awb } });
      expect(ships).toHaveLength(1);

      // Concurrent pollOnce calls for same tenant: second is safely skipped_running
      let releasePoll!: () => void;
      const gate = new Promise<void>((r) => {
        releasePoll = r;
      });
      const slowTms = new TmsClient({
        sleep: async () => undefined,
        fetchImpl: async () => {
          await gate;
          return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
        },
      });
      const { service: slowService } = buildHarness(slowTms);
      const first = slowService.pollOnce({ tenantId: tenant.id, apiKey: "k_conc" });
      const second = slowService.pollOnce({ tenantId: tenant.id, apiKey: "k_conc" });
      releasePoll();
      const [r1, r2] = await Promise.all([first, second]);
      expect([r1.status, r2.status].sort()).toEqual(["completed", "skipped_running"]);
    });

    it("persists PollCheckpoint per page, never advances past failed page, and resumes safely after worker restart", async () => {
      const tenant = await createTestTenant("Checkpoint Tenant");
      const p1Awb = `CP1_${crypto.randomUUID().slice(0, 8)}`;
      const p2ValidAwb = `CP2V_${crypto.randomUUID().slice(0, 8)}`;
      const p2BadAwb = `CP2B_${crypto.randomUUID().slice(0, 8)}`;

      let failBadLookup = true;
      const tmsClient = new TmsClient({
        maxRetries: 0,
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            const page = Number(url.searchParams.get("page"));
            if (page === 1) {
              return jsonResponse({
                data: [makeNdr(p1Awb, `NDR_${p1Awb}`)],
                page: 1,
                per_page: 1,
                total: 3,
                next_page: 2,
              });
            }
            return jsonResponse({
              data: [
                makeNdr(p2ValidAwb, `NDR_${p2ValidAwb}`),
                // Missing brand/payment/city -> requires getShipment lookup
                makeNdr(p2BadAwb, `NDR_${p2BadAwb}`, {
                  brand: null,
                  payment_mode: null,
                  address: null,
                }),
              ],
              page: 2,
              per_page: 2,
              total: 3,
              next_page: null,
            });
          }
          if (url.pathname === `/v1/shipments/${p2BadAwb}`) {
            if (failBadLookup) {
              return jsonResponse({ error: { code: "NOT_FOUND", message: "missing" } }, 404);
            }
            return jsonResponse({
              awb: p2BadAwb,
              brand: "Plum",
              status: "NDR",
              payment_mode: "COD",
              cod_amount: 399,
              address: { line1: "22 Park Lane", city: "Pune", pincode: "411001" },
              next_attempt: null,
              opted_out: false,
              timeline: [],
            });
          }
          return jsonResponse({}, 404);
        },
      });

      const h1 = buildHarness(tmsClient);
      const partialRes = await h1.service.pollOnce({
        tenantId: tenant.id,
        apiKey: "k_cp",
        pageSize: 2,
      });

      expect(partialRes.status).toBe("partial_failure");
      expect(partialRes.pagesFetched).toBe(2);
      expect(partialRes.shipmentsCreated).toBe(2); // page 1 item + page 2 valid item persisted
      expect(partialRes.recordsFailed).toBe(1);
      // Checkpoint advanced after page 1, but did NOT advance past failed page 2!
      expect(partialRes.lastCompletedPage).toBe(1);

      const cpAfterPartial = await prisma.pollCheckpoint.findUniqueOrThrow({
        where: { tenantId: tenant.id },
      });
      expect(cpAfterPartial.lastCompletedPage).toBe(1);
      expect(cpAfterPartial.status).toBe("backoff");

      // Simulate worker restart (new service instance) after backoff expires & TMS recovers:
      failBadLookup = false;
      await prisma.pollCheckpoint.update({
        where: { tenantId: tenant.id },
        data: { nextAllowedAt: new Date(Date.now() - 1000) },
      });

      const pagesRequestedAfterRestart: number[] = [];
      const recoveryTms = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            const p = Number(url.searchParams.get("page"));
            pagesRequestedAfterRestart.push(p);
            if (p === 1) {
              return jsonResponse({
                data: [makeNdr(p1Awb, `NDR_${p1Awb}`)],
                page: 1,
                per_page: 2,
                total: 3,
                next_page: 2,
              });
            }
            return jsonResponse({
              data: [
                makeNdr(p2ValidAwb, `NDR_${p2ValidAwb}`),
                makeNdr(p2BadAwb, `NDR_${p2BadAwb}`, {
                  brand: null,
                  payment_mode: null,
                  address: null,
                }),
              ],
              page: p,
              per_page: 2,
              total: 3,
              next_page: null,
            });
          }
          if (url.pathname === `/v1/shipments/${p2BadAwb}`) {
            return jsonResponse({
              awb: p2BadAwb,
              brand: "Plum",
              status: "NDR",
              payment_mode: "COD",
              cod_amount: 399,
              address: { line1: "22 Park Lane", city: "Pune", pincode: "411001" },
              next_attempt: null,
              opted_out: false,
              timeline: [],
            });
          }
          return jsonResponse({}, 404);
        },
      });

      const h2 = buildHarness(recoveryTms);
      const recovered = await h2.service.pollOnce({
        tenantId: tenant.id,
        apiKey: "k_cp",
        pageSize: 2,
      });

      expect(pagesRequestedAfterRestart).toEqual([1, 2]); // Resumed safely from page 1!
      expect(recovered.status).toBe("completed");
      expect(recovered.shipmentsCreated).toBe(1); // Only p2BadAwb created; p1Awb & p2ValidAwb deduplicated
      expect(recovered.duplicatesIgnored).toBe(2);
      expect(recovered.conversationsCreated).toBe(1);
      expect(recovered.lastCompletedPage).toBe(0);
    });

    it("suppresses opted-out & missing-phone shipments safely, preserves terminal states, and blocks stale overwrites", async () => {
      const tenant = await createTestTenant("Eligibility & Guard Tenant");
      const optedOutAwb = `OO_${crypto.randomUUID().slice(0, 8)}`;
      const termAwb = `TERM_${crypto.randomUUID().slice(0, 8)}`;
      const missingPhoneAwb = `NOPH_${crypto.randomUUID().slice(0, 8)}`;
      const newerAwb = `NEWER_${crypto.randomUUID().slice(0, 8)}`;

      // Seed global OptOut for phone 9999988888
      const ooHmac = computeKeyedHmac("+919999988888", "ab".repeat(32));
      await prisma.optOut.create({
        data: { tenantId: tenant.id, phoneHmac: ooHmac, source: "customer_stop" },
      });

      // Seed terminal RESOLVED conversation on termAwb
      const termShip = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb: termAwb,
          ndrId: `NDR_${termAwb}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Delhi",
          pincode: "110001",
          customerPhoneHmac: computeKeyedHmac("+919111122222", "ab".repeat(32)),
        },
      });
      const termConv = await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: termShip.id,
          state: "HUMAN_TAKEOVER",
          resolvedAt: new Date(),
        },
      });

      // Seed newer attempt_no=2 shipment for stale poll protection test
      await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb: newerAwb,
          ndrId: `NDR_NEW_${newerAwb}`,
          brand: "Snitch",
          reasonCode: "ADDRESS_ISSUE",
          courierRemark: "Updated landmark note",
          attemptNo: 2,
          attemptedAt: new Date("2026-12-24T12:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 899,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: computeKeyedHmac("+919222233333", "ab".repeat(32)),
        },
      });

      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({
            data: [
              // 1. Globally opted out phone
              makeNdr(optedOutAwb, `NDR_${optedOutAwb}`, {
                customer: { name: "Opted Out", phone: "9999988888", preferred_language: "en" },
              }),
              // 2. Existing HUMAN_TAKEOVER terminal conversation with attempt update
              makeNdr(termAwb, `NDR_NEW_${termAwb}`, {
                attempt_no: 2,
                attempted_at: "2026-12-24T09:00:00.000Z",
                customer: { name: "Term User", phone: "9111122222", preferred_language: "en" },
              }),
              // 3. Missing phone & remark
              makeNdr(missingPhoneAwb, `NDR_${missingPhoneAwb}`, {
                courier_remark: null,
                customer: { name: null, phone: null, preferred_language: null },
              }),
              // 4. Stale attempt_no=1 polling data for newerAwb (existing is attempt_no=2)
              makeNdr(newerAwb, `NDR_OLD_${newerAwb}`, {
                reason_code: "CUSTOMER_NOT_REACHABLE",
                courier_remark: "Old stale remark",
                attempt_no: 1,
                attempted_at: "2026-12-24T06:00:00.000Z",
              }),
            ],
            page: 1,
            per_page: 50,
            total: 4,
            next_page: null,
          }),
      });

      const { service } = buildHarness(tmsClient);
      const res = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_elig" });

      expect(res.status).toBe("completed");
      expect(res.conversationsCreated).toBe(0);
      expect(res.ineligibleSkipped).toBe(3); // optedOutAwb, termAwb, missingPhoneAwb
      expect(res.duplicatesIgnored).toBe(1); // newerAwb stale rejected

      const persistedOptedOut = await prisma.shipment.findUniqueOrThrow({
        where: { tenantId_awb: { tenantId: tenant.id, awb: optedOutAwb } },
      });
      expect(persistedOptedOut.optedOut).toBe(true);

      const persistedTermConv = await prisma.conversation.findUniqueOrThrow({
        where: { id: termConv.id },
      });
      expect(persistedTermConv.state).toBe("HUMAN_TAKEOVER");
      expect(
        await prisma.conversation.count({
          where: { tenantId: tenant.id, shipmentId: termShip.id },
        })
      ).toBe(1);

      const persistedMissingPhone = await prisma.shipment.findUniqueOrThrow({
        where: { tenantId_awb: { tenantId: tenant.id, awb: missingPhoneAwb } },
      });
      expect(persistedMissingPhone.customerPhoneHmac).toBeNull();
      expect(persistedMissingPhone.customerName).toBeNull();
      expect(
        await prisma.conversation.count({
          where: { tenantId: tenant.id, shipmentId: persistedMissingPhone.id },
        })
      ).toBe(0);

      const persistedNewer = await prisma.shipment.findUniqueOrThrow({
        where: { tenantId_awb: { tenantId: tenant.id, awb: newerAwb } },
      });
      expect(persistedNewer.attemptNo).toBe(2);
      expect(persistedNewer.reasonCode).toBe("ADDRESS_ISSUE");
      expect(persistedNewer.courierRemark).toBe("Updated landmark note");
    });

    it("5A.1: allows a single new conversation when a new ndrId and higher attemptNo arrive after RESOLVED, while blocking duplicates/stale replays and non-RESOLVED terminal states", async () => {
      const tenant = await createTestTenant("New Attempt After RESOLVED Tenant");
      const awbResolved = `RES_${crypto.randomUUID().slice(0, 8)}`;
      const awbClosed = `CLP_${crypto.randomUUID().slice(0, 8)}`;
      const awbHanded = `HTOPS_${crypto.randomUUID().slice(0, 8)}`;
      const phoneHmac = computeKeyedHmac("+919333344444", "ab".repeat(32));

      const sResolved = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb: awbResolved,
          ndrId: `NDR1_${awbResolved}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      const conv1 = await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: sResolved.id,
          state: "RESOLVED",
          resolvedAt: new Date("2026-12-24T06:00:00.000Z"),
        },
      });

      for (const [awb, state] of [
        [awbClosed, "CLOSED_POLITELY"],
        [awbHanded, "HANDED_TO_OPS"],
      ] as const) {
        const s = await prisma.shipment.create({
          data: {
            tenantId: tenant.id,
            awb,
            ndrId: `NDR1_${awb}`,
            brand: "Wakefit",
            reasonCode: "CUSTOMER_NOT_REACHABLE",
            attemptNo: 1,
            attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
            paymentMode: "COD",
            codAmount: 499,
            tmsStatus: "NDR",
            city: "Bengaluru",
            pincode: "560038",
            customerPhoneHmac: phoneHmac,
          },
        });
        await prisma.conversation.create({
          data: {
            tenantId: tenant.id,
            shipmentId: s.id,
            state,
            resolvedAt: new Date("2026-12-24T06:00:00.000Z"),
          },
        });
      }

      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () => jsonResponse({ ok: true }),
      });
      const { ingRepo, service } = buildHarness(tmsClient);

      // 1. Concurrent Attempt 2 ingestion on RESOLVED -> exactly 1 eligible
      const attempt2Input = {
        tenantId: tenant.id,
        ndrId: `NDR2_${awbResolved}`,
        awb: awbResolved,
        brand: "Wakefit",
        reasonCode: "ADDRESS_ISSUE",
        courierRemark: "Door locked attempt 2",
        attemptNo: 2,
        attemptedAt: new Date("2026-12-24T10:00:00.000Z"),
        paymentMode: "COD",
        codAmount: 499,
        tmsStatus: "NDR",
        customerName: "User",
        customerPhoneEnc: null,
        customerPhoneHmac: phoneHmac,
        addressEnc: null,
        city: "Bengaluru",
        pincode: "560038",
        preferredLanguage: null,
        optedOut: false,
      };
      const concAttempt2 = await Promise.all([
        ingRepo.ingestNdrRecord(attempt2Input),
        ingRepo.ingestNdrRecord(attempt2Input),
      ]);
      expect(concAttempt2.filter((r) => r.eligibleForConversation)).toHaveLength(1);

      // Now run full pollOnce on CLOSED_POLITELY, HANDED_TO_OPS, RESOLVED duplicate, and stale Attempt 1
      const pollTms = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({
            data: [
              // Duplicate Attempt 2 for awbResolved -> ignored (no 2nd conversation)
              makeNdr(awbResolved, `NDR2_${awbResolved}`, {
                reason_code: "ADDRESS_ISSUE",
                courier_remark: "Door locked attempt 2",
                attempt_no: 2,
                attempted_at: "2026-12-24T10:00:00.000Z",
                customer: { name: "User", phone: "9333344444", preferred_language: null },
              }),
              // Stale Attempt 1 replay for awbResolved -> rejected
              makeNdr(awbResolved, `NDR1_${awbResolved}`, {
                reason_code: "CUSTOMER_NOT_REACHABLE",
                attempt_no: 1,
                attempted_at: "2026-12-24T05:00:00.000Z",
              }),
              // CLOSED_POLITELY with Attempt 2 -> stays suppressed
              makeNdr(awbClosed, `NDR2_${awbClosed}`, {
                attempt_no: 2,
                attempted_at: "2026-12-24T10:00:00.000Z",
              }),
              // HANDED_TO_OPS with Attempt 2 -> stays suppressed
              makeNdr(awbHanded, `NDR2_${awbHanded}`, {
                attempt_no: 2,
                attempted_at: "2026-12-24T10:00:00.000Z",
              }),
            ],
            page: 1,
            per_page: 50,
            total: 4,
            next_page: null,
          }),
      });
      const hPoll = buildHarness(pollTms);
      // Create conversation for eligible attempt 2 via startConversation
      const { engine } = buildHarness(tmsClient);
      await engine.startConversation({ tenantId: tenant.id, shipmentId: sResolved.id });

      const pollRes = await hPoll.service.pollOnce({ tenantId: tenant.id, apiKey: "k_res2" });
      expect(pollRes.conversationsCreated).toBe(0);
      expect(pollRes.duplicatesIgnored).toBe(2); // duplicate attempt-2 + stale attempt-1

      const convsResolved = await prisma.conversation.findMany({
        where: { tenantId: tenant.id, shipmentId: sResolved.id },
        orderBy: { startedAt: "asc" },
      });
      expect(convsResolved).toHaveLength(2);
      expect(convsResolved[0]?.id).toBe(conv1.id);
      expect(convsResolved[0]?.state).toBe("RESOLVED");
      expect(convsResolved[1]?.state).toBe("WAITING_CUSTOMER");

      const updatedShip = await prisma.shipment.findUniqueOrThrow({ where: { id: sResolved.id } });
      expect(updatedShip.attemptNo).toBe(2);
      expect(updatedShip.ndrId).toBe(`NDR2_${awbResolved}`);
      expect(updatedShip.reasonCode).toBe("ADDRESS_ISSUE");
      void service;
    });

    it("5A.1: PollCheckpoint runToken prevents a stale worker from overwriting a new worker's checkpoint", async () => {
      const tenant = await createTestTenant("Fenced Checkpoint Tenant");
      const ingRepo = createPrismaNdrIngestionRepository(prisma);

      const lockA = await ingRepo.acquirePollLock(tenant.id, new Date(), 100);
      expect(lockA.acquired).toBe(true);
      if (!lockA.acquired) throw new Error("expected lockA");

      // Wait past 100ms staleRunningLeaseMs -> Worker B reclaims
      await new Promise((r) => setTimeout(r, 140));
      const lockB = await ingRepo.acquirePollLock(tenant.id, new Date(), 100);
      expect(lockB.acquired).toBe(true);
      if (!lockB.acquired) throw new Error("expected lockB");
      expect(lockB.runToken).not.toBe(lockA.runToken);

      // Worker B advances page 1
      await ingRepo.markPageCompleted(tenant.id, 1, new Date("2026-12-24T08:00:00.000Z"), lockB.runToken);

      // Stale Worker A attempts late completion/page/backoff -> all fenced with ConflictError
      await expect(
        ingRepo.markPageCompleted(tenant.id, 2, new Date("2026-12-24T09:00:00.000Z"), lockA.runToken)
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        ingRepo.markSweepCompleted(tenant.id, new Date("2026-12-24T09:00:00.000Z"), lockA.runToken)
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        ingRepo.markBackoff(tenant.id, "STALE_ERR", new Date(), lockA.runToken)
      ).rejects.toBeInstanceOf(ConflictError);

      // Worker B's checkpoint remains intact
      const cp = await prisma.pollCheckpoint.findUniqueOrThrow({ where: { tenantId: tenant.id } });
      expect(cp.status).toBe("running");
      expect(cp.runToken).toBe(lockB.runToken);
      expect(cp.lastCompletedPage).toBe(1);

      await ingRepo.markSweepCompleted(tenant.id, new Date("2026-12-24T08:00:00.000Z"), lockB.runToken);
    });

    it("5A.2 E2E: Attempt 1 RESOLVED -> Attempt 2 via pollOnce creates exactly one conversation with NDR identity, and duplicate pollOnce creates zero more", async () => {
      const tenant = await createTestTenant("5A.2 Attempt2 Direct PollOnce Tenant");
      const awb = `E2E2_${crypto.randomUUID().slice(0, 8)}`;
      const ndr1 = `NDR1_${awb}`;
      const ndr2 = `NDR2_${awb}`;
      const phoneHmac = computeKeyedHmac("+919444455555", "ab".repeat(32));

      const ship = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb,
          ndrId: ndr1,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 599,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      const conv1 = await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId: ndr1,
          attemptNo: 1,
          state: "RESOLVED",
          resolvedAt: new Date("2026-12-24T06:00:00.000Z"),
        },
      });

      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({
            data: [
              makeNdr(awb, ndr2, {
                reason_code: "ADDRESS_ISSUE",
                attempt_no: 2,
                attempted_at: "2026-12-24T10:00:00.000Z",
                customer: { name: "Riya", phone: "9444455555", preferred_language: "en" },
              }),
            ],
            page: 1,
            per_page: 50,
            total: 1,
            next_page: null,
          }),
      });
      const { service } = buildHarness(tmsClient);

      const res1 = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_e2e_a2" });
      expect(res1.status).toBe("completed");
      expect(res1.shipmentsUpdated).toBe(1);
      expect(res1.conversationsCreated).toBe(1);

      const resDup = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_e2e_a2" });
      expect(resDup.status).toBe("completed");
      expect(resDup.conversationsCreated).toBe(0);
      expect(resDup.duplicatesIgnored).toBe(1);

      const convs = await prisma.conversation.findMany({
        where: { tenantId: tenant.id, shipmentId: ship.id },
        include: { messages: true },
        orderBy: [{ attemptNo: "asc" }],
      });
      expect(convs).toHaveLength(2);
      expect(convs[0]?.id).toBe(conv1.id);
      expect(convs[0]?.state).toBe("RESOLVED");
      expect(convs[1]?.ndrId).toBe(ndr2);
      expect(convs[1]?.attemptNo).toBe(2);
      expect(convs[1]?.state).toBe("WAITING_CUSTOMER");
      expect(convs[1]?.messages).toHaveLength(1);

      const pendingRow = await prisma.pendingConversation.findUniqueOrThrow({
        where: {
          tenantId_shipmentId_ndrId_attemptNo: {
            tenantId: tenant.id,
            shipmentId: ship.id,
            ndrId: ndr2,
            attemptNo: 2,
          },
        },
      });
      expect(pendingRow.status).toBe("completed");
    });

    it("5A.2 recovery: Attempt 2 commits then startConversation fails once -> next pollOnce recovers and creates exactly one conversation", async () => {
      const tenant = await createTestTenant("5A.2 StartConversation Failure Recovery Tenant");
      const awb = `REC1_${crypto.randomUUID().slice(0, 8)}`;
      const ndr1 = `NDR1_${awb}`;
      const ndr2 = `NDR2_${awb}`;
      const phoneHmac = computeKeyedHmac("+919555566666", "ab".repeat(32));

      const ship = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb,
          ndrId: ndr1,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      const conv1 = await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId: ndr1,
          attemptNo: 1,
          state: "RESOLVED",
          resolvedAt: new Date("2026-12-24T06:00:00.000Z"),
        },
      });

      let nowMs = new Date("2026-12-24T10:00:00.000Z").getTime();
      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === `/v1/shipments/${awb}`) {
            return jsonResponse({
              awb,
              brand: "Wakefit",
              status: "NDR",
              payment_mode: "COD",
              cod_amount: 499,
              address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
              next_attempt: null,
              opted_out: false,
              timeline: [],
            });
          }
          return jsonResponse({
            data: [
              makeNdr(awb, ndr2, {
                status: "open",
                reason_code: "ADDRESS_ISSUE",
                attempt_no: 2,
                attempted_at: "2026-12-24T10:00:00.000Z",
                customer: { name: "Kiran", phone: "9555566666", preferred_language: "en" },
              }),
            ],
            page: 1,
            per_page: 50,
            total: 1,
            next_page: null,
          });
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const realEngine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
      });

      let failOnce = true;
      const flakyEngine = {
        async startConversation(p: { tenantId: string; shipmentId: string }) {
          if (failOnce) {
            failOnce = false;
            throw new Error("Simulated transient failure before conversation creation");
          }
          return realEngine.startConversation(p);
        },
      } as unknown as ConversationEngine;

      const failingService = new NdrIngestionService({
        repository: ingRepo,
        tmsClient,
        conversationEngine: flakyEngine,
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
        now: () => new Date(nowMs),
      });

      const res1 = await failingService.pollOnce({ tenantId: tenant.id, apiKey: "k_rec1" });
      expect(res1.status).toBe("partial_failure");
      expect(res1.conversationsCreated).toBe(0);
      expect(res1.recordsFailed).toBe(1);

      // Verify Attempt 2 Shipment & durable pending work committed cleanly despite failure.
      const midShip = await prisma.shipment.findUniqueOrThrow({ where: { id: ship.id } });
      expect(midShip.ndrId).toBe(ndr2);
      expect(midShip.attemptNo).toBe(2);
      const midPending = await prisma.pendingConversation.findUniqueOrThrow({
        where: {
          tenantId_shipmentId_ndrId_attemptNo: {
            tenantId: tenant.id,
            shipmentId: ship.id,
            ndrId: ndr2,
            attemptNo: 2,
          },
        },
      });
      expect(midPending.status).toBe("retry_wait");
      expect(midPending.attemptCount).toBe(1);
      expect(midPending.nextAttemptAt).not.toBeNull();
      expect(midPending.lastError).toBe("NDR_RECORD_PROCESSING_FAILED");

      // Advance past 15s backoff and poll again with a fresh service instance.
      nowMs += 20_000;
      const recoveringService = new NdrIngestionService({
        repository: createPrismaNdrIngestionRepository(prisma),
        tmsClient,
        conversationEngine: realEngine,
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
        now: () => new Date(nowMs),
      });

      const res2 = await recoveringService.pollOnce({ tenantId: tenant.id, apiKey: "k_rec1" });
      expect(res2.status).toBe("completed");
      expect(res2.conversationsCreated).toBe(1);

      const convs = await prisma.conversation.findMany({
        where: { tenantId: tenant.id, shipmentId: ship.id },
        include: { messages: true },
        orderBy: [{ attemptNo: "asc" }],
      });
      expect(convs).toHaveLength(2);
      expect(convs[0]?.id).toBe(conv1.id);
      expect(convs[0]?.state).toBe("RESOLVED");
      expect(convs[1]?.ndrId).toBe(ndr2);
      expect(convs[1]?.attemptNo).toBe(2);
      expect(convs[1]?.state).toBe("WAITING_CUSTOMER");
      expect(convs[1]?.messages).toHaveLength(1);

      const donePending = await prisma.pendingConversation.findUniqueOrThrow({
        where: { id: midPending.id },
      });
      expect(donePending.status).toBe("completed");
    });

    it("5A.2 crash/restart: recovers cleanly from durable pending_conversations AND interrupted NDR_RECEIVED conversation initialization", async () => {
      // Boundary A: Worker 1 commits Attempt 2 + pending_conversations(pending), crashes before startConversation.
      // Fresh Worker 2 restarts and runs pollOnce (even when TMS feed returns empty), recovering Attempt 2 cleanly.
      const tenantA = await createTestTenant("5A.2 Crash Boundary A Tenant");
      const awbA = `CRSHA_${crypto.randomUUID().slice(0, 8)}`;
      const ndrA1 = `NDR1_${awbA}`;
      const ndrA2 = `NDR2_${awbA}`;
      const phoneHmac = computeKeyedHmac("+919666677777", "ab".repeat(32));

      const shipA = await prisma.shipment.create({
        data: {
          tenantId: tenantA.id,
          awb: awbA,
          ndrId: ndrA1,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      await prisma.conversation.create({
        data: {
          tenantId: tenantA.id,
          shipmentId: shipA.id,
          ndrId: ndrA1,
          attemptNo: 1,
          state: "RESOLVED",
          resolvedAt: new Date("2026-12-24T06:00:00.000Z"),
        },
      });

      const feedA2 = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({
            data: [
              makeNdr(awbA, ndrA2, {
                attempt_no: 2,
                attempted_at: "2026-12-24T10:00:00.000Z",
                customer: { name: "Arjun", phone: "9666677777", preferred_language: "en" },
              }),
            ],
            page: 1,
            per_page: 50,
            total: 1,
            next_page: null,
          }),
      });

      let crashClockMs = new Date("2026-12-24T10:00:00.000Z").getTime();
      const crashingWorker = new NdrIngestionService({
        repository: createPrismaNdrIngestionRepository(prisma),
        tmsClient: feedA2,
        staleRunningLeaseMs: 80,
        now: () => new Date(crashClockMs),
        conversationEngine: {
          async startConversation() {
            throw new Error("SIMULATED_PROCESS_CRASH_SIGKILL");
          },
        } as unknown as ConversationEngine,
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
      });

      // Simulate unexpected crash mid-poll leaving pending_conversations(retry_wait) + backoff
      const crashRes = await crashingWorker.pollOnce({ tenantId: tenantA.id, apiKey: "k_cr1" });
      expect(crashRes.status).toBe("partial_failure");
      // Advance 20s past both poll backoff and pending retry_wait nextAttemptAt
      crashClockMs += 20_000;

      const emptyFeedWithRevalidationClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            const qAwb = url.searchParams.get("awb");
            if (qAwb === awbA) {
              return jsonResponse({
                data: [
                  makeNdr(awbA, ndrA2, {
                    status: "open",
                    attempt_no: 2,
                    attempted_at: "2026-12-24T10:00:00.000Z",
                    customer: { name: "Arjun", phone: "9666677777", preferred_language: "en" },
                  }),
                ],
                page: 1,
                per_page: 50,
                total: 1,
                next_page: null,
              });
            }
            return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
          }
          if (url.pathname.startsWith("/v1/shipments/")) {
            const targetAwb = url.pathname.split("/").pop() ?? awbA;
            return jsonResponse({
              awb: targetAwb,
              brand: "Wakefit",
              status: "NDR",
              payment_mode: "COD",
              cod_amount: 499,
              address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
              next_attempt: null,
              opted_out: false,
              timeline: [],
            });
          }
          return jsonResponse({}, 404);
        },
      });
      const convRepoRestart = createPrismaConversationRepository(prisma);
      const wbRepoRestart = createPrismaWritebackRepository(prisma);
      const restartedWorker = new NdrIngestionService({
        repository: createPrismaNdrIngestionRepository(prisma),
        tmsClient: emptyFeedWithRevalidationClient,
        conversationEngine: new ConversationEngine({
          repository: convRepoRestart,
          tmsClient: emptyFeedWithRevalidationClient,
          writebackService: new WritebackService({
            repository: wbRepoRestart,
            tmsClient: emptyFeedWithRevalidationClient,
          }),
        }),
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
        now: () => new Date(crashClockMs),
      });
      const recResA = await restartedWorker.pollOnce({ tenantId: tenantA.id, apiKey: "k_cr1" });
      expect(recResA.status).toBe("completed");
      expect(recResA.conversationsCreated).toBe(1);

      const convsA = await prisma.conversation.findMany({
        where: { tenantId: tenantA.id, shipmentId: shipA.id, ndrId: ndrA2, attemptNo: 2 },
        include: { messages: true },
      });
      expect(convsA).toHaveLength(1);
      expect(convsA[0]?.state).toBe("WAITING_CUSTOMER");
      expect(convsA[0]?.messages).toHaveLength(1);

      // Boundary B: Worker crashed AFTER Conversation(NDR_RECEIVED) row was created, BEFORE commitTurn emitted opening message.
      const tenantB = await createTestTenant("5A.2 Crash Boundary B Tenant");
      const awbB = `CRSHB_${crypto.randomUUID().slice(0, 8)}`;
      const ndrB = `NDR2_${awbB}`;
      const shipB = await prisma.shipment.create({
        data: {
          tenantId: tenantB.id,
          awb: awbB,
          ndrId: ndrB,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 2,
          attemptedAt: new Date("2026-12-24T10:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      const partialConv = await prisma.conversation.create({
        data: {
          tenantId: tenantB.id,
          shipmentId: shipB.id,
          ndrId: ndrB,
          attemptNo: 2,
          state: "NDR_RECEIVED",
          language: "en",
        },
      });
      await prisma.pendingConversation.create({
        data: {
          tenantId: tenantB.id,
          shipmentId: shipB.id,
          ndrId: ndrB,
          attemptNo: 2,
          status: "pending",
        },
      });

      const workerBRevalidationClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            const qAwb = url.searchParams.get("awb");
            if (qAwb === awbB) {
              return jsonResponse({
                data: [
                  makeNdr(awbB, ndrB, {
                    status: "open",
                    attempt_no: 2,
                    attempted_at: "2026-12-24T10:00:00.000Z",
                    customer: { name: "Arjun", phone: "9666677777", preferred_language: "en" },
                  }),
                ],
                page: 1,
                per_page: 50,
                total: 1,
                next_page: null,
              });
            }
            return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
          }
          return jsonResponse({
            awb: awbB,
            brand: "Wakefit",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 499,
            address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
            next_attempt: null,
            opted_out: false,
            timeline: [],
          });
        },
      });
      const workerB = buildHarness(workerBRevalidationClient).service;
      const recResB = await workerB.pollOnce({ tenantId: tenantB.id, apiKey: "k_cr2" });
      expect(recResB.status).toBe("completed");
      expect(recResB.conversationsCreated).toBe(1);

      const convsB = await prisma.conversation.findMany({
        where: { tenantId: tenantB.id, shipmentId: shipB.id },
        include: { messages: true },
      });
      expect(convsB).toHaveLength(1);
      expect(convsB[0]?.id).toBe(partialConv.id);
      expect(convsB[0]?.state).toBe("WAITING_CUSTOMER");
      expect(convsB[0]?.messages).toHaveLength(1);
      const pendingB = await prisma.pendingConversation.findUniqueOrThrow({
        where: {
          tenantId_shipmentId_ndrId_attemptNo: {
            tenantId: tenantB.id,
            shipmentId: shipB.id,
            ndrId: ndrB,
            attemptNo: 2,
          },
        },
      });
      expect(pendingB.status).toBe("completed");
    });

    it("5A.2 concurrency: two concurrent pollOnce workers on the same Attempt 2 create exactly one conversation", async () => {
      const tenant = await createTestTenant("5A.2 Concurrent Attempt2 PollOnce Tenant");
      const awb = `CONC2_${crypto.randomUUID().slice(0, 8)}`;
      const ndr1 = `NDR1_${awb}`;
      const ndr2 = `NDR2_${awb}`;
      const phoneHmac = computeKeyedHmac("+919777788888", "ab".repeat(32));

      const ship = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb,
          ndrId: ndr1,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-24T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId: ndr1,
          attemptNo: 1,
          state: "RESOLVED",
          resolvedAt: new Date("2026-12-24T06:00:00.000Z"),
        },
      });

      const makeWorker = () => {
        const client = new TmsClient({
          rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
          sleep: async () => undefined,
          fetchImpl: async () =>
            jsonResponse({
              data: [
                makeNdr(awb, ndr2, {
                  attempt_no: 2,
                  attempted_at: "2026-12-24T10:00:00.000Z",
                  customer: { name: "Conc User", phone: "9777788888", preferred_language: "en" },
                }),
              ],
              page: 1,
              per_page: 50,
              total: 1,
              next_page: null,
            }),
        });
        return buildHarness(client);
      };

      const w1 = makeWorker();
      const w2 = makeWorker();
      const [r1, r2] = await Promise.all([
        w1.service.pollOnce({ tenantId: tenant.id, apiKey: "k_conc_2" }),
        w2.service.pollOnce({ tenantId: tenant.id, apiKey: "k_conc_2" }),
      ]);

      expect([r1.status, r2.status].sort()).toEqual(["completed", "skipped_running"]);
      expect(r1.conversationsCreated + r2.conversationsCreated).toBe(1);

      // Even if two separate ConversationEngine instances race directly on startConversation
      // after Attempt 2 exists, unique constraints keep Attempt 2 conversations at exactly 1.
      const racedStarts = await Promise.all([
        w1.engine.startConversation({ tenantId: tenant.id, shipmentId: ship.id }),
        w2.engine.startConversation({ tenantId: tenant.id, shipmentId: ship.id }),
      ]);
      expect(racedStarts.every((t) => t.suppressed)).toBe(true);

      const attempt2Convs = await prisma.conversation.findMany({
        where: { tenantId: tenant.id, shipmentId: ship.id, ndrId: ndr2, attemptNo: 2 },
      });
      expect(attempt2Convs).toHaveLength(1);
    });

    it("5A.2 fencing: stale Worker A stops immediately before item side effects when Worker B reclaims mid-page lease, and Worker A cannot heartbeat", async () => {
      const tenant = await createTestTenant("5A.2 Mid-Page Fencing Tenant");
      const awb1 = `FENC1_${crypto.randomUUID().slice(0, 8)}`;
      const awb2 = `FENC2_${crypto.randomUUID().slice(0, 8)}`;

      let releaseLookup1!: () => void;
      const lookup1Entered = new Promise<void>((resolve) => {
        // Triggered inside workerA's first getShipment lookup
        void resolve;
      });
      let notifyLookup1Entered!: () => void;
      const lookup1StartedPromise = new Promise<void>((r) => {
        notifyLookup1Entered = r;
      });
      const lookup1Gate = new Promise<void>((r) => {
        releaseLookup1 = r;
      });
      void lookup1Entered;

      const workerALookupAwbs: string[] = [];
      const tmsWorkerA = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            return jsonResponse({
              data: [
                makeNdr(awb1, `NDR_${awb1}`, {
                  brand: null,
                  payment_mode: null,
                  address: null,
                }),
                makeNdr(awb2, `NDR_${awb2}`, {
                  brand: null,
                  payment_mode: null,
                  address: null,
                }),
              ],
              page: 1,
              per_page: 50,
              total: 2,
              next_page: null,
            });
          }
          const awb = url.pathname.split("/").pop() ?? "";
          workerALookupAwbs.push(awb);
          if (awb === awb1) {
            notifyLookup1Entered();
            await lookup1Gate;
          }
          return jsonResponse({
            awb,
            brand: "Wakefit",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 499,
            address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
            next_attempt: null,
            opted_out: false,
            timeline: [],
          });
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const ingRepoA = createPrismaNdrIngestionRepository(prisma);
      const ingestSpy = vi.spyOn(ingRepoA, "ingestNdrRecord");
      const engineA = new ConversationEngine({
        repository: convRepo,
        tmsClient: tmsWorkerA,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient: tmsWorkerA }),
      });
      const startSpyA = vi.spyOn(engineA, "startConversation");

      const workerA = new NdrIngestionService({
        repository: ingRepoA,
        tmsClient: tmsWorkerA,
        conversationEngine: engineA,
        staleRunningLeaseMs: 120,
        heartbeatIntervalMs: 60_000, // disable automatic renewal so controlled 160ms stall loses lease
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
      });

      const workerAPromise = workerA.pollOnce({ tenantId: tenant.id, apiKey: "k_fenc_a" });
      await lookup1StartedPromise;

      const cpOwnedByA = await prisma.pollCheckpoint.findUniqueOrThrow({
        where: { tenantId: tenant.id },
      });
      const tokenA = cpOwnedByA.runToken!;
      expect(tokenA).toBeTruthy();

      // Wait past 120ms lease so Worker B reclaims ownership mid-page
      await new Promise((r) => setTimeout(r, 160));
      const tmsWorkerB = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null }),
      });
      const workerB = new NdrIngestionService({
        repository: createPrismaNdrIngestionRepository(prisma),
        tmsClient: tmsWorkerB,
        conversationEngine: new ConversationEngine({
          repository: convRepo,
          tmsClient: tmsWorkerB,
          writebackService: new WritebackService({ repository: wbRepo, tmsClient: tmsWorkerB }),
        }),
        staleRunningLeaseMs: 120,
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
      });

      // Verify Worker B reclaims and Worker A cannot heartbeat old tokenA even after Worker B owns lease
      const ingRepoB = createPrismaNdrIngestionRepository(prisma);
      const lockB = await ingRepoB.acquirePollLock(tenant.id, new Date(), 120);
      expect(lockB.acquired).toBe(true);
      if (!lockB.acquired) throw new Error("Expected Worker B to reclaim stale lease");

      await expect(ingRepoB.heartbeatPollLock(tenant.id, tokenA)).rejects.toBeInstanceOf(
        ConflictError
      );
      await ingRepoB.markSweepCompleted(tenant.id, null, lockB.runToken);

      // Now unblock Worker A's pending getShipment(awb1): Worker A must fence BEFORE ingesting awb1,
      // BEFORE starting any conversation, and BEFORE looking up awb2!
      releaseLookup1();
      const resA = await workerAPromise;
      expect(resA.status).toBe("failed");
      expect(resA.lastErrorCode).toBe("POLL_LOCK_LOST");
      expect(workerALookupAwbs).toEqual([awb1]); // awb2 lookup never started
      expect(ingestSpy).not.toHaveBeenCalled();
      expect(startSpyA).not.toHaveBeenCalled();
      expect(
        await prisma.shipment.count({ where: { tenantId: tenant.id } })
      ).toBe(0);
      expect(
        await prisma.conversation.count({ where: { tenantId: tenant.id } })
      ).toBe(0);
      void workerB;
    });

    it("5A.2 heartbeat: legitimate slow page renews its lease via conditional heartbeat and rejects stale contenders", async () => {
      const tenant = await createTestTenant("5A.2 Heartbeat Renewal Tenant");
      const awb1 = `HB1_${crypto.randomUUID().slice(0, 8)}`;
      const awb2 = `HB2_${crypto.randomUUID().slice(0, 8)}`;
      const awb3 = `HB3_${crypto.randomUUID().slice(0, 8)}`;

      let secondWorkerBlockedMidSweep: boolean | null = null;
      let contenderChecked = false;
      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const heartbeatSpy = vi.spyOn(ingRepo, "heartbeatPollLock");

      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            return jsonResponse({
              data: [
                makeNdr(awb1, `NDR_${awb1}`, { brand: null, payment_mode: null, address: null }),
                makeNdr(awb2, `NDR_${awb2}`, { brand: null, payment_mode: null, address: null }),
                makeNdr(awb3, `NDR_${awb3}`, { brand: null, payment_mode: null, address: null }),
              ],
              page: 1,
              per_page: 50,
              total: 3,
              next_page: null,
            });
          }
          // Each item lookup takes 55ms -> total 165ms > 150ms lease, kept alive by 40ms heartbeat
          await new Promise((r) => setTimeout(r, 55));
          const awb = url.pathname.split("/").pop() ?? "";
          if (awb === awb3 && !contenderChecked) {
            contenderChecked = true;
            const contenderLock = await ingRepo.acquirePollLock(tenant.id, new Date(), 150);
            secondWorkerBlockedMidSweep = !contenderLock.acquired;
          }
          return jsonResponse({
            awb,
            brand: "Wakefit",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 499,
            address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
            next_attempt: null,
            opted_out: false,
            timeline: [],
          });
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const service = new NdrIngestionService({
        repository: ingRepo,
        tmsClient,
        conversationEngine: new ConversationEngine({
          repository: convRepo,
          tmsClient,
          writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        }),
        staleRunningLeaseMs: 150,
        heartbeatIntervalMs: 40,
        piiHmacKey: "ab".repeat(32),
        piiEncryptionKey: "cd".repeat(32),
      });

      const res = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_hb" });
      expect(res.status).toBe("completed");
      expect(res.shipmentsCreated).toBe(3);
      expect(res.conversationsCreated).toBe(3);
      expect(heartbeatSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(secondWorkerBlockedMidSweep).toBe(true);
    });

    it("5A.2 deterministic ordering: equal startedAt timestamps with differing terminal states select latest attempt/terminal state rather than highest version", async () => {
      const tenant = await createTestTenant("5A.2 Equal StartedAt Ordering Tenant");
      const awb = `TIE_${crypto.randomUUID().slice(0, 8)}`;
      const equalStartedAt = new Date("2026-12-24T06:00:00.000Z");
      const phoneHmac = computeKeyedHmac("+919888877777", "ab".repeat(32));

      const ship = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb,
          ndrId: `NDR2_${awb}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 2,
          attemptedAt: new Date("2026-12-24T08:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });

      // Earlier attempt RESOLVED with HIGHER version (9) vs later attempt HANDED_TO_OPS with LOWER version (1),
      // both sharing the EXACT same startedAt timestamp!
      await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId: `NDR1_${awb}`,
          attemptNo: 1,
          state: "RESOLVED",
          version: 9,
          startedAt: equalStartedAt,
          resolvedAt: new Date("2026-12-24T07:00:00.000Z"),
        },
      });
      await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId: `NDR2_${awb}`,
          attemptNo: 2,
          state: "HANDED_TO_OPS",
          version: 1,
          startedAt: equalStartedAt,
          resolvedAt: new Date("2026-12-24T09:00:00.000Z"),
        },
      });

      // Second shipment with legacy null attemptNo/ndrId + equal startedAt (RESOLVED version=9 vs HANDED_TO_OPS version=1)
      const awbLegacy = `TIEL_${crypto.randomUUID().slice(0, 8)}`;
      const shipLegacy = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb: awbLegacy,
          ndrId: `NDR2_${awbLegacy}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 2,
          attemptedAt: new Date("2026-12-24T08:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: shipLegacy.id,
          state: "RESOLVED",
          version: 9,
          startedAt: equalStartedAt,
          resolvedAt: new Date("2026-12-24T07:00:00.000Z"),
        },
      });
      await prisma.conversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: shipLegacy.id,
          state: "HANDED_TO_OPS",
          version: 1,
          startedAt: equalStartedAt,
          resolvedAt: new Date("2026-12-24T09:00:00.000Z"),
        },
      });

      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async () =>
          jsonResponse({
            data: [
              makeNdr(awb, `NDR3_${awb}`, {
                attempt_no: 3,
                attempted_at: "2026-12-24T11:00:00.000Z",
                customer: { name: "Tie", phone: "9888877777", preferred_language: "en" },
              }),
              makeNdr(awbLegacy, `NDR3_${awbLegacy}`, {
                attempt_no: 3,
                attempted_at: "2026-12-24T11:00:00.000Z",
                customer: { name: "TieL", phone: "9888877777", preferred_language: "en" },
              }),
            ],
            page: 1,
            per_page: 50,
            total: 2,
            next_page: null,
          }),
      });

      const { service } = buildHarness(tmsClient);
      const res = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_tie" });
      expect(res.status).toBe("completed");
      expect(res.conversationsCreated).toBe(0);
      expect(res.ineligibleSkipped).toBe(2);
      expect(
        await prisma.conversation.count({ where: { tenantId: tenant.id, shipmentId: ship.id } })
      ).toBe(2);
      expect(
        await prisma.conversation.count({ where: { tenantId: tenant.id, shipmentId: shipLegacy.id } })
      ).toBe(2);
    });

    it("5A.3 P0: rejects heartbeat, page/sweep completion, backoff, and clean stop after poll lease expires", async () => {
      const tenant = await createTestTenant("5A.3 Lease Expiry Rejection Tenant");
      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const t0 = new Date("2026-12-25T08:00:00.000Z");
      const leaseMs = 500;

      const lockA = await ingRepo.acquirePollLock(tenant.id, t0, leaseMs);
      expect(lockA.acquired).toBe(true);
      if (!lockA.acquired) throw new Error("expected lockA");

      // Valid before expiry
      await ingRepo.heartbeatPollLock(
        tenant.id,
        lockA.runToken,
        new Date(t0.getTime() + 200),
        leaseMs
      );

      // Advance past leaseMs (t0 + 200 + 600 = t0 + 800 > t0 + 200 + 500)
      const expiredNow = new Date(t0.getTime() + 800);
      await expect(
        ingRepo.heartbeatPollLock(tenant.id, lockA.runToken, expiredNow, leaseMs)
      ).rejects.toBeInstanceOf(PollLockLostError);
      await expect(
        ingRepo.verifyPollLock(tenant.id, lockA.runToken, expiredNow, leaseMs)
      ).rejects.toBeInstanceOf(PollLockLostError);
      await expect(
        ingRepo.markPageCompleted(tenant.id, 1, null, lockA.runToken, expiredNow, leaseMs)
      ).rejects.toBeInstanceOf(PollLockLostError);
      await expect(
        ingRepo.markSweepCompleted(tenant.id, null, lockA.runToken, expiredNow, leaseMs)
      ).rejects.toBeInstanceOf(PollLockLostError);
      await expect(
        ingRepo.markBackoff(tenant.id, "ERR", expiredNow, lockA.runToken, expiredNow, leaseMs)
      ).rejects.toBeInstanceOf(PollLockLostError);
      await expect(
        ingRepo.releasePollLockOnStop(tenant.id, lockA.runToken, expiredNow, leaseMs)
      ).rejects.toBeInstanceOf(PollLockLostError);
    });

    it("5A.3 P0: transactional pollFence + pendingClaim blocks conversation creation and commitTurn when poll lease expires or is stolen", async () => {
      const tenant = await createTestTenant("5A.3 Transactional Fence Tenant");
      const awb = `FNC_${crypto.randomUUID().slice(0, 8)}`;
      const ndrId = `NDR1_${awb}`;
      const phoneHmac = computeKeyedHmac("+919111100001", "ab".repeat(32));

      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const convRepo = createPrismaConversationRepository(prisma);
      const t0 = new Date("2026-12-25T09:00:00.000Z");
      const leaseMs = 500;

      const lockA = await ingRepo.acquirePollLock(tenant.id, t0, leaseMs);
      if (!lockA.acquired) throw new Error("expected lockA");

      const ingestRes = await ingRepo.ingestNdrRecord({
        tenantId: tenant.id,
        ndrId,
        awb,
        brand: "Wakefit",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        courierRemark: "Door locked",
        attemptNo: 1,
        attemptedAt: t0,
        paymentMode: "COD",
        codAmount: 499,
        tmsStatus: "NDR",
        customerName: "Fence User",
        customerPhoneEnc: null,
        customerPhoneHmac: phoneHmac,
        addressEnc: null,
        city: "Bengaluru",
        pincode: "560038",
        preferredLanguage: "en",
        optedOut: false,
        expectedRunToken: lockA.runToken,
        expectedLeaseMs: leaseMs,
        expectedNow: t0,
      });
      expect(ingestRes.eligibleForConversation).toBe(true);

      const claimToken = crypto.randomUUID();
      await ingRepo.claimPendingConversation({
        tenantId: tenant.id,
        shipmentId: ingestRes.shipment.id,
        ndrId,
        attemptNo: 1,
        claimToken,
        leaseMs: 5_000,
        now: t0,
        pollRunToken: lockA.runToken,
        pollLeaseMs: leaseMs,
      });

      const pendingClaim = {
        shipmentId: ingestRes.shipment.id,
        ndrId,
        attemptNo: 1,
        claimToken,
      };

      // 1. Expired poll lease rejects createConversation
      const expiredNow = new Date(t0.getTime() + 1_000);
      await expect(
        convRepo.createConversation({
          tenantId: tenant.id,
          shipmentId: ingestRes.shipment.id,
          ndrId,
          attemptNo: 1,
          state: "NDR_RECEIVED",
          language: "en",
          pollFence: { runToken: lockA.runToken, leaseMs, now: expiredNow },
          pendingClaim,
        })
      ).rejects.toBeInstanceOf(PollLockLostError);
      expect(
        await prisma.conversation.count({ where: { tenantId: tenant.id } })
      ).toBe(0);

      // 2. Create & claim while valid, then Worker B steals poll lease before commitTurn
      const validConv = await convRepo.createConversation({
        tenantId: tenant.id,
        shipmentId: ingestRes.shipment.id,
        ndrId,
        attemptNo: 1,
        state: "NDR_RECEIVED",
        language: "en",
        pollFence: { runToken: lockA.runToken, leaseMs, now: t0 },
        pendingClaim,
      });
      const { conversation: claimedConv, claimToken: convClaim } =
        await convRepo.claimProcessing(tenant.id, validConv.id, undefined, 10_000, {
          pollFence: { runToken: lockA.runToken, leaseMs, now: t0 },
          pendingClaim,
          now: t0,
        });

      const stealTime = new Date(t0.getTime() + 700);
      const lockB = await ingRepo.acquirePollLock(tenant.id, stealTime, leaseMs);
      expect(lockB.acquired).toBe(true);

      await expect(
        convRepo.commitTurn({
          tenantId: tenant.id,
          conversationId: claimedConv.id,
          claimToken: convClaim,
          expectedVersion: claimedConv.version,
          nextState: "WAITING_CUSTOMER",
          language: "en",
          messages: [
            {
              direction: "outbound",
              senderType: "bot",
              redactedText: "Hello",
              language: "en",
            },
          ],
          openingMessageCommit: true,
          pollFence: { runToken: lockA.runToken, leaseMs, now: stealTime },
          pendingCompletion: { ...pendingClaim, leaseMs, now: stealTime },
        })
      ).rejects.toBeInstanceOf(PollLockLostError);

      const convAfter = await prisma.conversation.findUniqueOrThrow({
        where: { id: validConv.id },
      });
      expect(convAfter.state).toBe("NDR_RECEIVED");
      expect(
        await prisma.message.count({ where: { conversationId: validConv.id } })
      ).toBe(0);
      const pendingAfter = await prisma.pendingConversation.findUniqueOrThrow({
        where: {
          tenantId_shipmentId_ndrId_attemptNo: {
            tenantId: tenant.id,
            shipmentId: ingestRes.shipment.id,
            ndrId,
            attemptNo: 1,
          },
        },
      });
      expect(pendingAfter.status).toBe("processing");
    });

    it("5A.3 P1: pending retry_wait enforces nextAttemptAt backoff and transitions to dead_letter after maxPendingAttempts", async () => {
      const tenant = await createTestTenant("5A.3 Retry & DeadLetter Tenant");
      const awb = `DLQ_${crypto.randomUUID().slice(0, 8)}`;
      const ndrId = `NDR1_${awb}`;
      const phoneHmac = computeKeyedHmac("+919111100002", "ab".repeat(32));

      const ship = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb,
          ndrId,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-25T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });
      await prisma.pendingConversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId,
          attemptNo: 1,
          status: "pending",
        },
      });

      let nowMs = new Date("2026-12-25T06:00:00.000Z").getTime();
      let revalCalls = 0;
      const tmsClient = new TmsClient({
        maxRetries: 0,
        rateLimiter: new TmsRateLimiter({ now: () => nowMs, sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === `/v1/shipments/${awb}`) {
            revalCalls += 1;
            return jsonResponse({ error: { code: "INTERNAL", message: "Upstream error" } }, 500);
          }
          if (url.pathname === "/v1/ndr") {
            const qAwb = url.searchParams.get("awb");
            if (qAwb === awb) {
              return jsonResponse({
                data: [makeNdr(awb, ndrId, { status: "open" })],
                page: 1,
                per_page: 50,
                total: 1,
                next_page: null,
              });
            }
            return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
          }
          return jsonResponse({}, 404);
        },
      });

      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const engine = buildHarness(tmsClient).engine;
      const service = new NdrIngestionService({
        repository: ingRepo,
        tmsClient,
        conversationEngine: engine,
        maxPendingAttempts: 2,
        now: () => new Date(nowMs),
      });

      // Attempt 1 fails -> moves to retry_wait with nextAttemptAt >= now + 5_000ms
      const r1 = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_dlq" });
      expect(r1.status).toBe("completed");
      expect(r1.recordsFailed).toBe(1);
      expect(revalCalls).toBe(1);

      const pAfter1 = await prisma.pendingConversation.findUniqueOrThrow({
        where: {
          tenantId_shipmentId_ndrId_attemptNo: {
            tenantId: tenant.id,
            shipmentId: ship.id,
            ndrId,
            attemptNo: 1,
          },
        },
      });
      expect(pAfter1.status).toBe("retry_wait");
      expect(pAfter1.attemptCount).toBe(1);
      expect(pAfter1.nextAttemptAt).not.toBeNull();
      expect(pAfter1.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(nowMs + 5_000);

      // Polling too early (+1s) skips the backed-off row
      nowMs += 1_000;
      const rEarly = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_dlq" });
      expect(rEarly.status).toBe("completed");
      expect(revalCalls).toBe(1); // Not retried while in backoff

      // Advance past nextAttemptAt -> Attempt 2 hits maxPendingAttempts=2 -> dead_letter
      nowMs = pAfter1.nextAttemptAt!.getTime() + 100;
      const r2 = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_dlq" });
      expect(r2.status).toBe("completed");
      expect(revalCalls).toBe(2);

      const pDead = await prisma.pendingConversation.findUniqueOrThrow({
        where: { id: pAfter1.id },
      });
      expect(pDead.status).toBe("dead_letter");
      expect(pDead.attemptCount).toBe(2);
      expect(pDead.retirementReason).toBe("max_attempts_exceeded");
      expect(pDead.claimToken).toBeNull();
      expect(pDead.retiredAt).not.toBeNull();
    });

    it("5A.3 P1: TMS terminal-status and opt-out revalidation retires pending rows without opening conversations", async () => {
      const tenant = await createTestTenant("5A.3 TMS Revalidation Tenant");
      const awbDelivered = `DELIV_${crypto.randomUUID().slice(0, 8)}`;
      const awbOptedOut = `TMSOO_${crypto.randomUUID().slice(0, 8)}`;
      const phoneHmac = computeKeyedHmac("+919111100003", "ab".repeat(32));

      for (const [awb, ndrId] of [
        [awbDelivered, `NDR_${awbDelivered}`],
        [awbOptedOut, `NDR_${awbOptedOut}`],
      ] as const) {
        const s = await prisma.shipment.create({
          data: {
            tenantId: tenant.id,
            awb,
            ndrId,
            brand: "Wakefit",
            reasonCode: "CUSTOMER_NOT_REACHABLE",
            attemptNo: 1,
            attemptedAt: new Date("2026-12-25T05:00:00.000Z"),
            paymentMode: "COD",
            codAmount: 499,
            tmsStatus: "NDR",
            city: "Bengaluru",
            pincode: "560038",
            customerPhoneHmac: phoneHmac,
          },
        });
        await prisma.pendingConversation.create({
          data: {
            tenantId: tenant.id,
            shipmentId: s.id,
            ndrId,
            attemptNo: 1,
            status: "pending",
          },
        });
      }

      const tmsClient = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            const qAwb = url.searchParams.get("awb");
            if (qAwb === awbDelivered || qAwb === awbOptedOut) {
              return jsonResponse({
                data: [
                  makeNdr(qAwb, `NDR_${qAwb}`, {
                    status: "open",
                    opted_out: qAwb === awbOptedOut,
                  }),
                ],
                page: 1,
                per_page: 50,
                total: 1,
                next_page: null,
              });
            }
            return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
          }
          if (url.pathname === `/v1/shipments/${awbDelivered}`) {
            return jsonResponse({
              awb: awbDelivered,
              brand: "Wakefit",
              status: "DELIVERED",
              payment_mode: "COD",
              cod_amount: 499,
              address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
              next_attempt: null,
              opted_out: false,
              timeline: [],
            });
          }
          if (url.pathname === `/v1/shipments/${awbOptedOut}`) {
            return jsonResponse({
              awb: awbOptedOut,
              brand: "Wakefit",
              status: "NDR",
              payment_mode: "COD",
              cod_amount: 499,
              address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
              next_attempt: null,
              opted_out: true,
              timeline: [],
            });
          }
          return jsonResponse({}, 404);
        },
      });

      const { service } = buildHarness(tmsClient);
      const res = await service.pollOnce({ tenantId: tenant.id, apiKey: "k_reval" });
      expect(res.status).toBe("completed");
      expect(res.conversationsCreated).toBe(0);

      expect(
        await prisma.conversation.count({ where: { tenantId: tenant.id } })
      ).toBe(0);

      const pendingRows = await prisma.pendingConversation.findMany({
        where: { tenantId: tenant.id },
        orderBy: { ndrId: "asc" },
      });
      expect(pendingRows).toHaveLength(2);
      expect(pendingRows.every((p) => p.status === "retired")).toBe(true);
      const reasons = pendingRows.map((p) => p.retirementReason).sort();
      expect(reasons).toEqual(["opted_out", "tms_status_DELIVERED"]);
    });

    it("5A.3 P1: enforces CHECK constraint on processing claim, serializes concurrent pending claims, and handles shutdown cleanly", async () => {
      const tenant = await createTestTenant("5A.3 Check & Shutdown Tenant");
      const awb = `CHK_${crypto.randomUUID().slice(0, 8)}`;
      const ndrId = `NDR1_${awb}`;
      const phoneHmac = computeKeyedHmac("+919111100004", "ab".repeat(32));

      const ship = await prisma.shipment.create({
        data: {
          tenantId: tenant.id,
          awb,
          ndrId,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptNo: 1,
          attemptedAt: new Date("2026-12-25T05:00:00.000Z"),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: phoneHmac,
        },
      });

      // DB CHECK constraint must reject status='processing' without claimToken & claimLeaseExpiresAt
      await expect(
        prisma.pendingConversation.create({
          data: {
            tenantId: tenant.id,
            shipmentId: ship.id,
            ndrId,
            attemptNo: 1,
            status: "processing",
          },
        })
      ).rejects.toThrow();

      await prisma.pendingConversation.create({
        data: {
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId,
          attemptNo: 1,
          status: "pending",
        },
      });

      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const t0 = new Date("2026-12-25T07:00:00.000Z");
      const lock = await ingRepo.acquirePollLock(tenant.id, t0, 10_000);
      if (!lock.acquired) throw new Error("expected lock");

      // Concurrent claimPendingConversation -> only 1 succeeds
      const [c1, c2] = await Promise.all([
        ingRepo.claimPendingConversation({
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId,
          attemptNo: 1,
          claimToken: crypto.randomUUID(),
          leaseMs: 5_000,
          now: t0,
          pollRunToken: lock.runToken,
          pollLeaseMs: 10_000,
        }),
        ingRepo.claimPendingConversation({
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId,
          attemptNo: 1,
          claimToken: crypto.randomUUID(),
          leaseMs: 5_000,
          now: t0,
          pollRunToken: lock.runToken,
          pollLeaseMs: 10_000,
        }),
      ]);
      const claimedWinner = c1 ?? c2;
      expect([c1, c2].filter(Boolean)).toHaveLength(1);
      expect(claimedWinner?.attemptCount).toBe(1);
      await expect(
        ingRepo.markPendingConversationFailed({
          tenantId: tenant.id,
          shipmentId: ship.id,
          ndrId,
          attemptNo: 1,
          claimToken: crypto.randomUUID(),
          errorCode: "STALE_CLAIM",
          now: t0,
          pollRunToken: lock.runToken,
          pollLeaseMs: 10_000,
        })
      ).rejects.toBeInstanceOf(PendingClaimLostError);
      await ingRepo.releasePendingConversationClaim({
        tenantId: tenant.id,
        shipmentId: ship.id,
        ndrId,
        attemptNo: 1,
        claimToken: claimedWinner!.claimToken!,
        now: t0,
        pollRunToken: lock.runToken,
        pollLeaseMs: 10_000,
      });
      await ingRepo.markSweepCompleted(tenant.id, null, lock.runToken, t0, 10_000);

      // Shutdown during pending recovery releases claim back to pending with attemptCount=0
      let shouldStopFlag = false;
      const shutdownTms = new TmsClient({
        rateLimiter: new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.pathname === "/v1/ndr") {
            return jsonResponse({
              data: [makeNdr(awb, ndrId, { status: "open" })],
              page: 1,
              per_page: 50,
              total: 1,
              next_page: null,
            });
          }
          shouldStopFlag = true;
          return jsonResponse({
            awb,
            brand: "Wakefit",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 499,
            address: { line1: "10 MG Road", city: "Bengaluru", pincode: "560038" },
            next_attempt: null,
            opted_out: false,
            timeline: [],
          });
        },
      });
      const { service } = buildHarness(shutdownTms);
      const stopRes = await service.pollOnce({
        tenantId: tenant.id,
        apiKey: "k_stop_pend",
        shouldStop: () => shouldStopFlag,
      });
      expect(stopRes.status).toBe("stopped");
      expect(
        await prisma.conversation.count({ where: { tenantId: tenant.id } })
      ).toBe(0);

      const pendingAfterStop = await prisma.pendingConversation.findUniqueOrThrow({
        where: {
          tenantId_shipmentId_ndrId_attemptNo: {
            tenantId: tenant.id,
            shipmentId: ship.id,
            ndrId,
            attemptNo: 1,
          },
        },
      });
      expect(pendingAfterStop.status).toBe("pending");
      expect(pendingAfterStop.attemptCount).toBe(0);
      expect(pendingAfterStop.claimToken).toBeNull();
    });
  }
);
