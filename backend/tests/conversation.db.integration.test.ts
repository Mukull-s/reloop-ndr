import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPrismaConversationRepository,
  type ConversationRepository,
} from "../src/repositories/conversationRepository.js";
import { createPrismaWritebackRepository } from "../src/repositories/writebackRepository.js";
import { ConversationEngine } from "../src/services/conversationEngine.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";
import { ConflictError } from "../src/utils/errors.js";

const testDbUrl = process.env.TEST_DATABASE_URL;

describe.runIf(Boolean(testDbUrl))(
  "ConversationEngine live PostgreSQL persistence & concurrency",
  () => {
    const prisma = new PrismaClient({
      datasources: testDbUrl ? { db: { url: testDbUrl } } : undefined,
    });

    let tenantId = "";

    beforeAll(async () => {
      await prisma.$connect();
      const tenant = await prisma.tenant.create({
        data: {
          name: "Conversation Engine Test Tenant",
          apiKeyHmac: `ce_hmac_${crypto.randomUUID()}`,
        },
      });
      tenantId = tenant.id;
    });

    afterAll(async () => {
      if (tenantId) {
        await prisma.tenant.delete({ where: { id: tenantId } });
      }
      await prisma.$disconnect();
    });

    it("serializes concurrent turns in PostgreSQL via DB claim without corrupting message seq", async () => {
      const shipment = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `TESTCE_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `TESTCENDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "TestBrand",
          reasonCode: "ADDRESS_ISSUE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 699,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: `phone_hmac_${crypto.randomUUID()}`,
        },
      });

      const tmsClient = new TmsClient({
        fetchImpl: async () => {
          await new Promise((r) => setTimeout(r, 40));
          return new Response(
            JSON.stringify({ pincode: "560038", valid: true, serviceable: true }),
            { status: 200 }
          );
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const wbService = new WritebackService({ repository: wbRepo, tmsClient });
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: wbService,
      });

      const started = await engine.startConversation({
        tenantId,
        shipmentId: shipment.id,
      });

      const results = await Promise.allSettled([
        engine.processCustomerTurn({
          tenantId,
          conversationId: started.conversation.id,
          apiKey: "mock_key",
          customerText: "Flat 302, near SBI ATM, 560038",
          inboundMessageId: "conc_msg_1",
          extractedIntent: {
            intent: "address_update",
            language: "en",
            line1: "Flat 302",
            landmark: "SBI ATM",
            pincode: "560038",
          },
        }),
        engine.processCustomerTurn({
          tenantId,
          conversationId: started.conversation.id,
          apiKey: "mock_key",
          customerText: "Deliver tomorrow morning",
          inboundMessageId: "conc_msg_2",
          extractedIntent: {
            intent: "reattempt",
            language: "en",
            dayOffset: 1,
            slot: "morning",
          },
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);

      const msgs = await prisma.message.findMany({
        where: { conversationId: started.conversation.id },
        orderBy: { seq: "asc" },
      });
      // Opening bot message (1) + winning inbound (2) + winning outbound (3)
      expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3]);
    });

    it("CRITICAL-1: preserves OPTED_OUT when customer sends STOP during delayed reattempt TMS writeback", async () => {
      const shipment = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `STOPWB_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `STOPNDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: `phone_hmac_stop_${crypto.randomUUID()}`,
        },
      });

      let resolveTmsPost!: (res: Response) => void;
      let postStartedResolve!: () => void;
      const postStarted = new Promise<void>((r) => {
        postStartedResolve = r;
      });
      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          if (String(input).includes("/opt-out")) {
            return new Response(JSON.stringify({ awb: shipment.awb, opted_out: true }), {
              status: 200,
            });
          }
          postStartedResolve();
          return new Promise<Response>((resolve) => {
            resolveTmsPost = resolve;
          });
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const wbService = new WritebackService({ repository: wbRepo, tmsClient });
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: wbService,
      });

      const started = await engine.startConversation({
        tenantId,
        shipmentId: shipment.id,
      });
      const now = new Date("2026-12-24T04:30:00.000Z");

      await engine.processCustomerTurn({
        tenantId,
        conversationId: started.conversation.id,
        apiKey: "mock_key",
        customerText: "Deliver tomorrow morning",
        extractedIntent: {
          intent: "reattempt",
          language: "en",
          dayOffset: 1,
          slot: "morning",
        },
        now,
      });

      // Start confirmation writeback (delayed TMS POST)
      const pendingConfirmPromise = engine.processCustomerTurn({
        tenantId,
        conversationId: started.conversation.id,
        apiKey: "mock_key",
        customerText: "Yes, correct",
        inboundMessageId: "confirm_before_stop",
        now,
      });

      await postStarted;

      // While TMS POST is in flight and DB lock is released, customer sends STOP
      const stopRes = await engine.processCustomerTurn({
        tenantId,
        conversationId: started.conversation.id,
        apiKey: "mock_key",
        customerText: "STOP",
        inboundMessageId: "stop_during_wb",
        now,
      });
      expect(stopRes.conversation.state).toBe("OPTED_OUT");

      // Delayed TMS POST finishes cleanly
      resolveTmsPost(
        new Response(JSON.stringify({ awb: shipment.awb, status: "REATTEMPT_SCHEDULED" }), {
          status: 200,
        })
      );

      const postConfirmRes = await pendingConfirmPromise;
      expect(postConfirmRes.suppressed).toBe(true);
      expect(postConfirmRes.outboundMessages).toEqual([]);
      expect(postConfirmRes.conversation.state).toBe("OPTED_OUT");

      const persistedConv = await prisma.conversation.findUniqueOrThrow({
        where: { id: started.conversation.id },
      });
      expect(persistedConv.state).toBe("OPTED_OUT");

      const reattemptWb = await prisma.writebackOperation.findMany({
        where: { shipmentId: shipment.id, operationType: "reattempt" },
      });
      expect(reattemptWb).toHaveLength(1);
      expect(reattemptWb[0]?.status).toBe("confirmed");

      const optOutWb = await prisma.writebackOperation.findMany({
        where: { shipmentId: shipment.id, operationType: "opt_out" },
      });
      expect(optOutWb).toHaveLength(1);
      expect(optOutWb[0]?.status).toBe("confirmed");

      const terminalEvent = await prisma.shipmentEvent.findFirst({
        where: { shipmentId: shipment.id, eventType: "WRITEBACK_CONFIRMED_WHILE_TERMINAL" },
      });
      expect(terminalEvent).not.toBeNull();

      const msgs = await prisma.message.findMany({
        where: { conversationId: started.conversation.id },
        orderBy: { seq: "asc" },
      });
      const staleReattemptReplies = msgs.filter(
        (m) => m.direction === "outbound" && m.redactedText.toLowerCase().includes("scheduled")
      );
      expect(staleReattemptReplies).toHaveLength(0);
    });

    it("CRITICAL-1: preserves HUMAN_TAKEOVER when operator intervenes during delayed reattempt TMS writeback", async () => {
      const shipment = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `HTOWB_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `HTONDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Snitch",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 799,
          tmsStatus: "NDR",
          city: "Delhi",
          pincode: "110001",
          customerPhoneHmac: `phone_hmac_hto_${crypto.randomUUID()}`,
        },
      });

      let resolveTmsPost!: (res: Response) => void;
      let postStartedResolve!: () => void;
      const postStarted = new Promise<void>((r) => {
        postStartedResolve = r;
      });
      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          if (String(input).includes("/opt-out")) {
            return new Response(JSON.stringify({ awb: shipment.awb, opted_out: true }), {
              status: 200,
            });
          }
          postStartedResolve();
          return new Promise<Response>((resolve) => {
            resolveTmsPost = resolve;
          });
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const wbService = new WritebackService({ repository: wbRepo, tmsClient });
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: wbService,
      });

      const started = await engine.startConversation({
        tenantId,
        shipmentId: shipment.id,
      });
      const now = new Date("2026-12-24T04:30:00.000Z");

      await engine.processCustomerTurn({
        tenantId,
        conversationId: started.conversation.id,
        apiKey: "mock_key",
        customerText: "Deliver tomorrow evening",
        extractedIntent: {
          intent: "reattempt",
          language: "en",
          dayOffset: 1,
          slot: "evening",
        },
        now,
      });

      const pendingConfirmPromise = engine.processCustomerTurn({
        tenantId,
        conversationId: started.conversation.id,
        apiKey: "mock_key",
        customerText: "Yes, correct",
        inboundMessageId: "confirm_before_hto",
        now,
      });

      await postStarted;

      const takenOver = await engine.initiateHumanTakeover({
        tenantId,
        conversationId: started.conversation.id,
        operatorId: "ops_user_42",
      });
      expect(takenOver.state).toBe("HUMAN_TAKEOVER");

      resolveTmsPost(
        new Response(JSON.stringify({ awb: shipment.awb, status: "REATTEMPT_SCHEDULED" }), {
          status: 200,
        })
      );

      const postConfirmRes = await pendingConfirmPromise;
      expect(postConfirmRes.suppressed).toBe(true);
      expect(postConfirmRes.outboundMessages).toEqual([]);
      expect(postConfirmRes.conversation.state).toBe("HUMAN_TAKEOVER");

      const persistedConv = await prisma.conversation.findUniqueOrThrow({
        where: { id: started.conversation.id },
      });
      expect(persistedConv.state).toBe("HUMAN_TAKEOVER");

      const reattemptWb = await prisma.writebackOperation.findMany({
        where: { shipmentId: shipment.id, operationType: "reattempt" },
      });
      expect(reattemptWb).toHaveLength(1);
      expect(reattemptWb[0]?.status).toBe("confirmed");

      const terminalEvent = await prisma.shipmentEvent.findFirst({
        where: { shipmentId: shipment.id, eventType: "WRITEBACK_CONFIRMED_WHILE_TERMINAL" },
      });
      expect(terminalEvent).not.toBeNull();

      const msgs = await prisma.message.findMany({
        where: { conversationId: started.conversation.id },
        orderBy: { seq: "asc" },
      });
      const staleReattemptReplies = msgs.filter(
        (m) => m.direction === "outbound" && m.redactedText.toLowerCase().includes("scheduled")
      );
      expect(staleReattemptReplies).toHaveLength(0);
    });

    it("HIGH-3: prevents a second worker from stealing an active lease renewed across delays in PostgreSQL", async () => {
      const shipment = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `LEASE_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `LEASENDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 550,
          tmsStatus: "NDR",
          city: "Pune",
          pincode: "411001",
          customerPhoneHmac: `phone_hmac_lease_${crypto.randomUUID()}`,
        },
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const tmsClient = new TmsClient({
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        leaseMs: 180,
      });

      const started = await engine.startConversation({
        tenantId,
        shipmentId: shipment.id,
      });

      // Slow extractor takes 420ms (> 2x the 180ms lease) while heartbeat keeps renewing every 60ms.
      const slowEngine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        leaseMs: 180,
        intentExtractor: {
          async extract() {
            await new Promise((r) => setTimeout(r, 420));
            return {
              extracted: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
              confirmationSignal: "none",
              fallbackUsed: false,
            };
          },
        },
      });

      const firstTurn = slowEngine.processCustomerTurn({
        tenantId,
        conversationId: started.conversation.id,
        apiKey: "k1",
        customerText: "Deliver tomorrow morning",
        now: new Date("2026-12-24T04:30:00.000Z"),
      });

      // Attempt steal well past the 180ms raw lease (at 260ms): heartbeat kept claim alive!
      await new Promise((r) => setTimeout(r, 260));
      await expect(
        convRepo.claimProcessing(tenantId, started.conversation.id, crypto.randomUUID(), 180)
      ).rejects.toBeInstanceOf(ConflictError);

      const res = await firstTurn;
      expect(res.conversation.state).toBe("AWAITING_CONFIRMATION");
    });

    it("P0: global opt-out from another conversation suppresses a turn paused after its opt-out check, keeping conversations and OptOut consistent", async () => {
      const phoneHmac = `phone_hmac_p0_race_${crypto.randomUUID()}`;
      const shipmentA = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `P0A_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `P0ANDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmac,
        },
      });
      const shipmentB = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `P0B_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `P0BNDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 699,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmac,
        },
      });

      const tmsCalls: string[] = [];
      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          const url = String(input);
          tmsCalls.push(url);
          if (url.includes("/opt-out")) {
            return new Response(JSON.stringify({ awb: shipmentB.awb, opted_out: true }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      let releaseExtractor!: () => void;
      const extractorGate = new Promise<void>((resolve) => {
        releaseExtractor = resolve;
      });
      let extractorEnteredResolve!: () => void;
      const extractorEntered = new Promise<void>((resolve) => {
        extractorEnteredResolve = resolve;
      });

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const tmsClientForEngine = tmsClient;
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient: tmsClientForEngine,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        intentExtractor: {
          async extract() {
            extractorEnteredResolve();
            await extractorGate;
            return {
              extracted: {
                intent: "reattempt",
                language: "en",
                dayOffset: 1,
                slot: "morning",
              },
              confirmationSignal: "none",
              fallbackUsed: false,
            };
          },
        },
      });

      const startedA = await engine.startConversation({
        tenantId,
        shipmentId: shipmentA.id,
      });
      const startedB = await engine.startConversation({
        tenantId,
        shipmentId: shipmentB.id,
      });

      // A pauses inside the extractor, after its pre-LLM opt-out check passed.
      const aTurnPromise = engine.processCustomerTurn({
        tenantId,
        conversationId: startedA.conversation.id,
        apiKey: "mock_key",
        customerText: "Deliver tomorrow morning",
        inboundMessageId: "p0_race_a_inbound",
        now: new Date("2026-12-24T04:30:00.000Z"),
      });
      await extractorEntered;

      // B records STOP for the same (tenantId, phoneHmac) while A is paused.
      // This must not block on any lock held across A's LLM call.
      const bStop = await engine.processCustomerTurn({
        tenantId,
        conversationId: startedB.conversation.id,
        apiKey: "mock_key",
        customerText: "STOP",
        inboundMessageId: "p0_race_b_stop",
        now: new Date("2026-12-24T04:30:01.000Z"),
      });
      expect(bStop.conversation.state).toBe("OPTED_OUT");
      expect(bStop.outboundMessages).toHaveLength(1);

      releaseExtractor();
      const aTurn = await aTurnPromise;
      expect(aTurn.suppressed).toBe(true);
      expect(aTurn.reason).toBe("opted_out");
      expect(aTurn.outboundMessages).toEqual([]);
      expect(aTurn.conversation.state).toBe("OPTED_OUT");

      const [convA, convB] = await Promise.all([
        prisma.conversation.findUniqueOrThrow({ where: { id: startedA.conversation.id } }),
        prisma.conversation.findUniqueOrThrow({ where: { id: startedB.conversation.id } }),
      ]);
      expect(convA.state).toBe("OPTED_OUT");
      expect(convB.state).toBe("OPTED_OUT");

      const optOut = await prisma.optOut.findUnique({
        where: { tenantId_phoneHmac: { tenantId, phoneHmac } },
      });
      expect(optOut).not.toBeNull();
      expect(optOut?.conversationId).toBe(startedB.conversation.id);
      expect(optOut?.shipmentId).toBe(shipmentB.id);

      const shipments = await prisma.shipment.findMany({
        where: { id: { in: [shipmentA.id, shipmentB.id] } },
      });
      expect(shipments).toHaveLength(2);
      expect(shipments.every((s) => s.optedOut)).toBe(true);

      const msgsA = await prisma.message.findMany({
        where: { conversationId: startedA.conversation.id },
        orderBy: { seq: "asc" },
      });
      // Opening outbound only; the paused turn persisted inbound but suppressed outbound.
      expect(msgsA.map((m) => m.direction)).toEqual(["outbound", "inbound"]);

      const msgsB = await prisma.message.findMany({
        where: { conversationId: startedB.conversation.id },
        orderBy: { seq: "asc" },
      });
      expect(msgsB.map((m) => m.direction)).toEqual(["outbound", "inbound", "outbound"]);
      expect(tmsCalls.some((url) => url.includes("/opt-out"))).toBe(true);
    });

    it("P0: when A commits before B opts out the same phone, A emits no future outbound", async () => {
      const phoneHmac = `phone_hmac_p0_order_${crypto.randomUUID()}`;
      const shipmentA = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `P0OA_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `P0OANDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmac,
        },
      });
      const shipmentB = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `P0OB_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `P0OBNDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 699,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmac,
        },
      });

      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          if (String(input).includes("/opt-out")) {
            return new Response(JSON.stringify({ awb: shipmentB.awb, opted_out: true }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
      });

      const startedA = await engine.startConversation({
        tenantId,
        shipmentId: shipmentA.id,
      });
      const startedB = await engine.startConversation({
        tenantId,
        shipmentId: shipmentB.id,
      });

      const firstA = await engine.processCustomerTurn({
        tenantId,
        conversationId: startedA.conversation.id,
        apiKey: "mock_key",
        customerText: "Deliver tomorrow morning",
        inboundMessageId: "p0_order_a_first",
        extractedIntent: {
          intent: "reattempt",
          language: "en",
          dayOffset: 1,
          slot: "morning",
        },
        now: new Date("2026-12-24T04:30:00.000Z"),
      });
      expect(firstA.conversation.state).toBe("AWAITING_CONFIRMATION");
      expect(firstA.outboundMessages).toHaveLength(1);
      const outboundBefore = await prisma.message.count({
        where: { conversationId: startedA.conversation.id, direction: "outbound" },
      });
      expect(outboundBefore).toBe(2);

      const bStop = await engine.processCustomerTurn({
        tenantId,
        conversationId: startedB.conversation.id,
        apiKey: "mock_key",
        customerText: "STOP",
        inboundMessageId: "p0_order_b_stop",
        now: new Date("2026-12-24T04:30:01.000Z"),
      });
      expect(bStop.conversation.state).toBe("OPTED_OUT");

      const nextA = await engine.processCustomerTurn({
        tenantId,
        conversationId: startedA.conversation.id,
        apiKey: "mock_key",
        customerText: "Yes, correct",
        inboundMessageId: "p0_order_a_after_stop",
        now: new Date("2026-12-24T04:30:02.000Z"),
      });
      expect(nextA.suppressed).toBe(true);
      expect(nextA.outboundMessages).toEqual([]);
      expect(nextA.conversation.state).toBe("OPTED_OUT");

      const reminder = await engine.sendNoReplyReminder({
        tenantId,
        conversationId: startedA.conversation.id,
        now: new Date("2026-12-24T04:30:03.000Z"),
      });
      expect(reminder.suppressed).toBe(true);
      expect(reminder.outboundMessages).toEqual([]);

      const outboundAfter = await prisma.message.count({
        where: { conversationId: startedA.conversation.id, direction: "outbound" },
      });
      expect(outboundAfter).toBe(outboundBefore);
      const msgsA = await prisma.message.findMany({
        where: { conversationId: startedA.conversation.id },
        orderBy: { seq: "asc" },
      });
      expect(msgsA.at(-1)?.direction).toBe("inbound");
    });

    it("P0: STOP on an already-terminal conversation records global opt-out while preserving terminal state", async () => {
      const phoneHmac = `phone_hmac_p0_term_${crypto.randomUUID()}`;
      const shipmentA = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `P0TA_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `P0TANDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Delhi",
          pincode: "110001",
          customerPhoneHmac: phoneHmac,
        },
      });
      const shipmentB = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `P0TB_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `P0TBNDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 699,
          tmsStatus: "NDR",
          city: "Delhi",
          pincode: "110001",
          customerPhoneHmac: phoneHmac,
        },
      });

      const tmsClient = new TmsClient({
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });
      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
      });

      const startedA = await engine.startConversation({
        tenantId,
        shipmentId: shipmentA.id,
      });
      const startedB = await engine.startConversation({
        tenantId,
        shipmentId: shipmentB.id,
      });

      await engine.initiateHumanTakeover({
        tenantId,
        conversationId: startedA.conversation.id,
        operatorId: "ops_terminal_test",
      });

      const stopOnTerminal = await engine.processCustomerTurn({
        tenantId,
        conversationId: startedA.conversation.id,
        apiKey: "mock_key",
        customerText: "STOP",
        inboundMessageId: "p0_terminal_stop",
      });
      expect(stopOnTerminal.suppressed).toBe(true);
      expect(stopOnTerminal.outboundMessages).toEqual([]);
      expect(stopOnTerminal.conversation.state).toBe("HUMAN_TAKEOVER");

      const persistedA = await prisma.conversation.findUniqueOrThrow({
        where: { id: startedA.conversation.id },
      });
      expect(persistedA.state).toBe("HUMAN_TAKEOVER");
      const optOut = await prisma.optOut.findUnique({
        where: { tenantId_phoneHmac: { tenantId, phoneHmac } },
      });
      expect(optOut).not.toBeNull();
      expect(optOut?.conversationId).toBe(startedA.conversation.id);

      const reminderB = await engine.sendNoReplyReminder({
        tenantId,
        conversationId: startedB.conversation.id,
      });
      expect(reminderB.suppressed).toBe(true);
      expect(reminderB.outboundMessages).toEqual([]);
      expect(reminderB.conversation.state).toBe("OPTED_OUT");
      const outboundB = await prisma.message.count({
        where: { conversationId: startedB.conversation.id, direction: "outbound" },
      });
      expect(outboundB).toBe(1);
    });

    it("HIGH-3/P3: expired lease lets B steal claim; stale A cannot renew or commit and creates no messages, outcomes, events, or outbound", async () => {
      const shipment = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `STALE_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `STALENDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 550,
          tmsStatus: "NDR",
          city: "Pune",
          pincode: "411001",
          customerPhoneHmac: `phone_hmac_stale_${crypto.randomUUID()}`,
        },
      });

      const tmsClient = new TmsClient({
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });
      const convRepo = createPrismaConversationRepository(prisma, { leaseMs: 150 });
      const wbRepo = createPrismaWritebackRepository(prisma);
      const staleRepo: ConversationRepository = {
        ...convRepo,
        renewClaim: undefined,
      };
      let releaseExtractor!: () => void;
      const extractorGate = new Promise<void>((resolve) => {
        releaseExtractor = resolve;
      });
      let enteredResolve!: () => void;
      const extractorEntered = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });

      const staleEngine = new ConversationEngine({
        repository: staleRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        leaseMs: 150,
        intentExtractor: {
          async extract() {
            enteredResolve();
            await extractorGate;
            return {
              extracted: {
                intent: "reattempt",
                language: "en",
                dayOffset: 1,
                slot: "morning",
              },
              confirmationSignal: "none",
              fallbackUsed: false,
            };
          },
        },
      });

      const started = await staleEngine.startConversation({
        tenantId,
        shipmentId: shipment.id,
      });
      const convId = started.conversation.id;

      const counts = async () => {
        const [messages, outbound, outcomes, events] = await Promise.all([
          prisma.message.count({ where: { conversationId: convId } }),
          prisma.message.count({ where: { conversationId: convId, direction: "outbound" } }),
          prisma.outcome.count({ where: { conversationId: convId } }),
          prisma.shipmentEvent.count({ where: { shipmentId: shipment.id } }),
        ]);
        return { messages, outbound, outcomes, events };
      };

      const staleTurn = staleEngine.processCustomerTurn({
        tenantId,
        conversationId: convId,
        apiKey: "k1",
        customerText: "Deliver tomorrow morning",
        inboundMessageId: "stale_turn_inbound",
        now: new Date("2026-12-24T04:30:00.000Z"),
      });
      await extractorEntered;

      const claimedByA = await prisma.conversation.findUniqueOrThrow({
        where: { id: convId },
      });
      const staleToken = claimedByA.processingToken;
      expect(staleToken).not.toBeNull();
      const staleVersion = claimedByA.version;
      const before = await counts();

      // Let the real 150ms lease expire; heartbeat is disabled on this stale worker.
      await new Promise((resolve) => setTimeout(resolve, 260));

      const newToken = crypto.randomUUID();
      const stolen = await convRepo.claimProcessing(tenantId, convId, newToken, 150);
      expect(stolen.conversation.processingToken).toBe(newToken);
      expect(stolen.conversation.version).toBe(staleVersion + 1);

      await expect(
        convRepo.renewClaim!(tenantId, convId, staleToken as string)
      ).rejects.toBeInstanceOf(ConflictError);

      releaseExtractor();
      await expect(staleTurn).rejects.toBeInstanceOf(ConflictError);

      const after = await counts();
      expect(after).toEqual(before);

      const rowAfter = await prisma.conversation.findUniqueOrThrow({
        where: { id: convId },
      });
      expect(rowAfter.processingToken).toBe(newToken);
      expect(rowAfter.version).toBe(stolen.conversation.version);
      expect(rowAfter.state).toBe("WAITING_CUSTOMER");

      const persistedMsgs = await prisma.message.findMany({
        where: { conversationId: convId },
      });
      expect(
        persistedMsgs.some((m) => m.inboundMessageId === "stale_turn_inbound")
      ).toBe(false);
      expect(
        persistedMsgs.filter((m) => m.direction === "outbound")
      ).toHaveLength(1);

      await convRepo.releaseClaim(tenantId, convId, newToken);
    });

    it("4B.4 residual: STOP and pincode validation fail immediately without side effects after worker loses its claim", async () => {
      const phoneHmacStop = `phone_hmac_lost_stop_${crypto.randomUUID()}`;
      const shipmentStop = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `LOSTSTOP_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `LOSTSTOPNDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmacStop,
        },
      });
      const shipmentAddr = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `LOSTADDR_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `LOSTADDRNDR_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "ADDRESS_ISSUE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Bengaluru",
          pincode: "560038",
          customerPhoneHmac: `phone_hmac_lost_addr_${crypto.randomUUID()}`,
        },
      });

      let pincodeApiCalls = 0;
      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          if (String(input).includes("/v1/pincodes/")) {
            pincodeApiCalls += 1;
          }
          return new Response(
            JSON.stringify({ pincode: "560038", valid: true, serviceable: true }),
            { status: 200 }
          );
        },
      });
      const convRepo = createPrismaConversationRepository(prisma, { leaseMs: 120 });
      const wbRepo = createPrismaWritebackRepository(prisma);

      let stealTargetConvId = "";
      let stealFired = false;
      const stealOnceIfNeeded = async () => {
        if (!stealFired && stealTargetConvId) {
          stealFired = true;
          await new Promise((r) => setTimeout(r, 160));
          await convRepo.claimProcessing(tenantId, stealTargetConvId, crypto.randomUUID(), 120);
        }
      };

      // Disable heartbeat so claim stays expired across extraction, then steal before STOP/pincode runs
      const engineRepo: ConversationRepository = {
        ...convRepo,
        renewClaim: convRepo.renewClaim,
      };
      const engine = new ConversationEngine({
        repository: engineRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        leaseMs: 120,
        intentExtractor: {
          async extract(input) {
            await stealOnceIfNeeded();
            if (input.customerText.includes("band")) {
              return {
                extracted: { intent: "opt_out", language: "hinglish" },
                confirmationSignal: "none",
                fallbackUsed: false,
              };
            }
            return {
              extracted: {
                intent: "address_update",
                language: "en",
                line1: "42B Lotus Apt",
                landmark: "CMH Hospital",
                city: "Bengaluru",
                pincode: "560038",
              },
              confirmationSignal: "none",
              fallbackUsed: false,
            };
          },
        },
      });

      // Case 1: Worker loses claim before extracted STOP -> recordOptOut must NOT execute
      const s1 = await engine.startConversation({ tenantId, shipmentId: shipmentStop.id });
      stealTargetConvId = s1.conversation.id;
      await expect(
        engine.processCustomerTurn({
          tenantId,
          conversationId: s1.conversation.id,
          apiKey: "k1",
          customerText: "Please band karo sab",
        })
      ).rejects.toBeInstanceOf(ConflictError);
      expect(await convRepo.isOptedOut(tenantId, phoneHmacStop)).toBe(false);

      // Case 2: Worker loses claim before pincode validation -> TMS /v1/pincodes/ must NOT execute
      const s2 = await engine.startConversation({ tenantId, shipmentId: shipmentAddr.id });
      stealTargetConvId = s2.conversation.id;
      stealFired = false;
      await expect(
        engine.processCustomerTurn({
          tenantId,
          conversationId: s2.conversation.id,
          apiKey: "k1",
          customerText: "42B Lotus Apt, CMH Hospital, Bengaluru 560038",
        })
      ).rejects.toBeInstanceOf(ConflictError);
      expect(pincodeApiCalls).toBe(0);
    });

    it("4B.4 residual: logs accurate OPTED_OUT state and persists event when global opt-out suppresses writeback commit", async () => {
      const phoneHmac = `phone_hmac_wb_supp_${crypto.randomUUID()}`;
      const shipmentA = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `WBSUPPA_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `WBSUPPNDRA_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmac,
        },
      });
      const shipmentB = await prisma.shipment.create({
        data: {
          tenantId,
          awb: `WBSUPPB_${crypto.randomUUID().slice(0, 8)}`,
          ndrId: `WBSUPPNDRB_${crypto.randomUUID().slice(0, 8)}`,
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          attemptedAt: new Date(),
          paymentMode: "COD",
          codAmount: 499,
          tmsStatus: "NDR",
          city: "Mumbai",
          pincode: "400013",
          customerPhoneHmac: phoneHmac,
        },
      });

      const baseConvRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          if (String(input).includes("/opt-out")) {
            return new Response(JSON.stringify({ awb: shipmentB.awb, opted_out: true }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ awb: shipmentA.awb, status: "REATTEMPT_SCHEDULED" }), {
            status: 200,
          });
        },
      });

      let isOptedOutCallCount = 0;
      let armedHook = false;
      const logLines: string[] = [];
      const logger = {
        debug: () => {},
        info: (message: string, meta?: Record<string, unknown>) => {
          logLines.push(JSON.stringify({ message, meta }));
        },
        warn: () => {},
        error: () => {},
      };

      const startedB = await new ConversationEngine({
        repository: baseConvRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
      }).startConversation({ tenantId, shipmentId: shipmentB.id });

      // Intercept the 2nd isOptedOut check (post-writeback re-claim in handleConfirmationTurn)
      // so sibling STOP races directly into commitTurn's advisory lock.
      const racingRepo: ConversationRepository = {
        ...baseConvRepo,
        async isOptedOut(tId, pHmac) {
          const res = await baseConvRepo.isOptedOut(tId, pHmac);
          if (armedHook) {
            isOptedOutCallCount += 1;
          }
          if (armedHook && !res && isOptedOutCallCount === 2) {
            armedHook = false;
            await new ConversationEngine({
              repository: baseConvRepo,
              tmsClient,
              writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
            }).processCustomerTurn({
              tenantId,
              conversationId: startedB.conversation.id,
              apiKey: "k1",
              customerText: "STOP",
            });
          }
          return res;
        },
      };

      const engineA = new ConversationEngine({
        repository: racingRepo,
        tmsClient,
        writebackService: new WritebackService({ repository: wbRepo, tmsClient }),
        logger,
      });

      const startedA = await engineA.startConversation({ tenantId, shipmentId: shipmentA.id });
      const now = new Date("2026-12-24T04:30:00.000Z");

      await engineA.processCustomerTurn({
        tenantId,
        conversationId: startedA.conversation.id,
        apiKey: "k1",
        customerText: "Deliver tomorrow morning",
        extractedIntent: { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" },
        now,
      });

      isOptedOutCallCount = 0;
      armedHook = true;
      const confirmedA = await engineA.processCustomerTurn({
        tenantId,
        conversationId: startedA.conversation.id,
        apiKey: "k1",
        customerText: "Yes, correct",
        now,
      });

      expect(confirmedA.suppressed).toBe(true);
      expect(confirmedA.outboundMessages).toEqual([]);
      expect(confirmedA.conversation.state).toBe("OPTED_OUT");

      const suppressedEvent = await prisma.shipmentEvent.findFirst({
        where: {
          shipmentId: shipmentA.id,
          eventType: "OUTBOUND_SUPPRESSED_GLOBAL_OPT_OUT",
        },
      });
      expect(suppressedEvent).not.toBeNull();

      const wbDoneLog = logLines
        .map((line) => JSON.parse(line) as { message: string; meta?: Record<string, unknown> })
        .find((entry) => entry.message === "Writeback turn completed");
      expect(wbDoneLog, `Observed logs: ${JSON.stringify(logLines)}`).toBeDefined();
      expect(wbDoneLog?.meta?.finalState).toBe("OPTED_OUT");
      expect(wbDoneLog?.meta?.outboundSuppressed).toBe(true);
    });
  }
);
