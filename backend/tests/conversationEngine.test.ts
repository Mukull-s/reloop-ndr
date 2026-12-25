import crypto from "node:crypto";
import type {
  Conversation,
  ConversationState,
  Outcome,
  Shipment,
} from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type {
  CommitTurnInput,
  ConversationRepository,
  NewMessageRecord,
} from "../src/repositories/conversationRepository.js";
import type {
  CreatePendingWritebackInput,
  CreateShipmentEventInput,
  WritebackRepository,
} from "../src/repositories/writebackRepository.js";
import { ConversationEngine } from "../src/services/conversationEngine.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";
import { ConflictError } from "../src/utils/errors.js";

class InMemoryEngineStore implements ConversationRepository, WritebackRepository {
  public shipments = new Map<string, Shipment>();
  public conversations = new Map<string, Conversation>();
  public messages: (NewMessageRecord & { conversationId: string; seq: number })[] = [];
  public outcomes: Outcome[] = [];
  public optOuts = new Set<string>();
  public writebacks = new Map<string, import("@prisma/client").WritebackOperation>();
  public events: CreateShipmentEventInput[] = [];

  seedShipment(partial: Partial<Shipment> & { id: string; tenantId: string; awb: string }): Shipment {
    const now = new Date();
    const s: Shipment = {
      ndrId: `NDR_${partial.awb}`,
      brand: "Wakefit",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      courierRemark: "Phone switched off",
      attemptNo: 1,
      attemptedAt: now,
      paymentMode: "COD",
      codAmount: 599,
      tmsStatus: "NDR",
      customerName: "Test Customer",
      customerPhoneEnc: "enc:phone",
      customerPhoneHmac: `hmac_${partial.awb}`,
      addressEnc: "enc:addr",
      city: "Bengaluru",
      pincode: "560038",
      preferredLanguage: null,
      optedOut: false,
      createdAt: now,
      updatedAt: now,
      ...partial,
    };
    this.shipments.set(s.id, s);
    return s;
  }

  async getShipment(tenantId: string, shipmentId: string) {
    const s = this.shipments.get(shipmentId);
    return s && s.tenantId === tenantId ? s : null;
  }

  async getConversation(tenantId: string, conversationId: string) {
    const c = this.conversations.get(conversationId);
    return c && c.tenantId === tenantId ? c : null;
  }

  async findActiveByShipment(tenantId: string, shipmentId: string) {
    const terminal = new Set<ConversationState>([
      "RESOLVED",
      "OPTED_OUT",
      "CLOSED_POLITELY",
      "HUMAN_TAKEOVER",
      "HANDED_TO_OPS",
    ]);
    for (const c of this.conversations.values()) {
      if (c.tenantId === tenantId && c.shipmentId === shipmentId && !terminal.has(c.state)) {
        return c;
      }
    }
    return null;
  }

  async createConversation(input: {
    tenantId: string;
    shipmentId: string;
    ndrId?: string | null;
    attemptNo?: number | null;
    state: ConversationState;
    language?: import("../src/domain/intents.js").SupportedLanguage | null;
  }): Promise<Conversation> {
    if (await this.findActiveByShipment(input.tenantId, input.shipmentId)) {
      throw new ConflictError("Active conversation already exists");
    }
    const now = new Date();
    const conv: Conversation = {
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      shipmentId: input.shipmentId,
      ndrId: input.ndrId ?? null,
      attemptNo: input.attemptNo ?? null,
      state: input.state,
      language: input.language ?? null,
      pendingAction: null,
      reminderSentAt: null,
      humanTakeoverAt: null,
      takenOverBy: null,
      processingToken: null,
      processingClaimedAt: null,
      version: 0,
      startedAt: now,
      resolvedAt: null,
      updatedAt: now,
    };
    this.conversations.set(conv.id, conv);
    return conv;
  }

  async isOptedOut(tenantId: string, phoneHmac: string) {
    return this.optOuts.has(`${tenantId}:${phoneHmac}`);
  }

  async recordOptOut(input: {
    tenantId: string;
    phoneHmac: string;
    shipmentId: string;
    conversationId: string;
  }) {
    this.optOuts.add(`${input.tenantId}:${input.phoneHmac}`);
    const s = this.shipments.get(input.shipmentId);
    if (s) {
      this.shipments.set(s.id, { ...s, optedOut: true });
    }
  }

  async hasInboundMessage(conversationId: string, inboundMessageId: string) {
    return this.messages.some(
      (m) => m.conversationId === conversationId && m.inboundMessageId === inboundMessageId
    );
  }

  async claimProcessing(
    tenantId: string,
    conversationId: string,
    claimToken = crypto.randomUUID(),
    leaseMs = 145_000
  ) {
    const c = this.conversations.get(conversationId);
    if (!c || c.tenantId !== tenantId) {
      throw new Error("Conversation not found");
    }
    const now = new Date();
    const expired =
      c.processingClaimedAt !== null &&
      c.processingClaimedAt.getTime() < now.getTime() - leaseMs;
    if (c.processingToken !== null && !expired) {
      throw new ConflictError("Conversation is currently processing another message");
    }
    const updated: Conversation = {
      ...c,
      processingToken: claimToken,
      processingClaimedAt: now,
      version: c.version + 1,
    };
    this.conversations.set(c.id, updated);
    return { conversation: updated, claimToken };
  }

  async renewClaim(tenantId: string, conversationId: string, claimToken: string) {
    const c = this.conversations.get(conversationId);
    if (!c || c.tenantId !== tenantId || c.processingToken !== claimToken) {
      throw new ConflictError("Processing lease lost; claim is no longer active");
    }
    this.conversations.set(c.id, { ...c, processingClaimedAt: new Date() });
  }

  async releaseClaim(tenantId: string, conversationId: string, claimToken: string) {
    const c = this.conversations.get(conversationId);
    if (c && c.tenantId === tenantId && c.processingToken === claimToken) {
      this.conversations.set(c.id, {
        ...c,
        processingToken: null,
        processingClaimedAt: null,
      });
    }
  }

  async commitTurn(input: CommitTurnInput) {
    const c = this.conversations.get(input.conversationId);
    if (
      !c ||
      c.tenantId !== input.tenantId ||
      c.processingToken !== input.claimToken ||
      c.version !== input.expectedVersion
    ) {
      throw new ConflictError("Concurrent state modification detected");
    }
    const updated: Conversation = {
      ...c,
      state: input.nextState,
      language: input.language !== undefined ? input.language : c.language,
      pendingAction:
        input.pendingAction !== undefined
          ? (input.pendingAction as Conversation["pendingAction"])
          : c.pendingAction,
      reminderSentAt:
        input.reminderSentAt !== undefined ? input.reminderSentAt : c.reminderSentAt,
      humanTakeoverAt:
        input.humanTakeoverAt !== undefined ? input.humanTakeoverAt : c.humanTakeoverAt,
      takenOverBy: input.takenOverBy !== undefined ? input.takenOverBy : c.takenOverBy,
      resolvedAt: input.resolvedAt !== undefined ? input.resolvedAt : c.resolvedAt,
      processingToken: null,
      processingClaimedAt: null,
      version: c.version + 1,
      updatedAt: new Date(),
    };
    this.conversations.set(c.id, updated);

    let seq = this.messages.filter((m) => m.conversationId === c.id).length;
    for (const msg of input.messages) {
      seq += 1;
      this.messages.push({ ...msg, conversationId: c.id, seq });
    }

    let createdOutcome: Outcome | undefined;
    if (input.outcome) {
      createdOutcome = {
        id: input.outcome.id ?? crypto.randomUUID(),
        tenantId: input.tenantId,
        conversationId: c.id,
        outcomeType: input.outcome.outcomeType,
        payload: input.outcome.payload as Outcome["payload"],
        validationStatus: input.outcome.validationStatus,
        confirmedAt: input.outcome.confirmedAt ?? null,
        createdAt: new Date(),
      };
      this.outcomes.push(createdOutcome);
    }
    return { conversation: updated, outcome: createdOutcome };
  }

  async findByIdempotencyKey(tenantId: string, idempotencyKey: string) {
    for (const op of this.writebacks.values()) {
      if (op.tenantId === tenantId && op.idempotencyKey === idempotencyKey) {
        return op;
      }
    }
    return null;
  }

  async createPending(input: CreatePendingWritebackInput) {
    const now = new Date();
    const op: import("@prisma/client").WritebackOperation = {
      id: crypto.randomUUID(),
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
    this.writebacks.set(op.id, op);
    return op;
  }

  async updateStatus(
    id: string,
    status: import("@prisma/client").WritebackStatus,
    data: {
      attemptCount: number;
      externalRef?: Record<string, unknown> | null;
      lastErrorCode?: string | null;
    }
  ) {
    const op = this.writebacks.get(id)!;
    const updated = {
      ...op,
      status,
      attemptCount: data.attemptCount,
      externalRef: (data.externalRef ?? op.externalRef) as typeof op.externalRef,
      lastErrorCode: data.lastErrorCode !== undefined ? data.lastErrorCode : op.lastErrorCode,
      updatedAt: new Date(),
    };
    this.writebacks.set(id, updated);
    return updated;
  }

  async recordShipmentEvent(input: CreateShipmentEventInput) {
    this.events.push(input);
  }
}

describe("ConversationEngine", () => {
  const thursdayIst = new Date("2026-12-24T04:30:00.000Z");

  it("requires explicit confirmation before writeback and rejects ambiguous confirmation", async () => {
    const store = new InMemoryEngineStore();
    const shipment = store.seedShipment({ id: "s1", tenantId: "t1", awb: "DLV1" });
    const tmsPosts: string[] = [];

    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        tmsPosts.push(url);
        return new Response(
          JSON.stringify({ awb: "DLV1", status: "REATTEMPT_SCHEDULED" }),
          { status: 200 }
        );
      },
    });
    const wb = new WritebackService({ repository: store, tmsClient });
    const engine = new ConversationEngine({ repository: store, tmsClient, writebackService: wb });

    const started = await engine.startConversation({ tenantId: "t1", shipmentId: shipment.id });
    expect(started.conversation.state).toBe("WAITING_CUSTOMER");
    expect(started.outboundMessages).toHaveLength(1);

    // Second startConversation does NOT create a second active conversation.
    const dupStart = await engine.startConversation({ tenantId: "t1", shipmentId: shipment.id });
    expect(dupStart.suppressed).toBe(true);
    expect(dupStart.reason).toBe("active_conversation_exists");

    // Customer provides valid reattempt intent -> enters AWAITING_CONFIRMATION (no TMS write yet!).
    const step1 = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Parso subah bhej do",
      inboundMessageId: "msg_1",
      extractedIntent: { intent: "reattempt", language: "hinglish", dayOffset: 2, slot: "morning" },
      now: thursdayIst,
    });
    expect(step1.conversation.state).toBe("AWAITING_CONFIRMATION");
    expect(tmsPosts).toHaveLength(0);

    // Ambiguous confirmation must NOT trigger TMS writeback.
    const ambiguous = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Maybe, let me check?",
      inboundMessageId: "msg_2",
      now: thursdayIst,
    });
    expect(ambiguous.conversation.state).toBe("AWAITING_CONFIRMATION");
    expect(tmsPosts).toHaveLength(0);

    // Duplicate inboundMessageId is deduplicated.
    const dupMsg = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Maybe, let me check?",
      inboundMessageId: "msg_2",
      now: thursdayIst,
    });
    expect(dupMsg.deduplicated).toBe(true);

    // Explicit confirmation triggers writeback and resolves!
    const confirmed = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Haan sahi hai",
      inboundMessageId: "msg_3",
      now: thursdayIst,
    });
    expect(confirmed.conversation.state).toBe("RESOLVED");
    expect(tmsPosts).toHaveLength(1);
    expect(tmsPosts[0]).toContain("/v1/shipments/DLV1/reattempt");
  });

  it("handles prepaid conversion preserving payment_link and never claiming payment completed", async () => {
    const store = new InMemoryEngineStore();
    const shipment = store.seedShipment({
      id: "s_pay",
      tenantId: "t1",
      awb: "DLV_PAY",
      reasonCode: "COD_NOT_READY",
      paymentMode: "COD",
    });

    const tmsClient = new TmsClient({
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            awb: "DLV_PAY",
            status: "NDR",
            payment_mode: "PREPAID_PENDING",
            payment_link: "https://pay.dellivery.example/DLV_PAY",
          }),
          { status: 200 }
        ),
    });
    const wb = new WritebackService({ repository: store, tmsClient });
    const engine = new ConversationEngine({ repository: store, tmsClient, writebackService: wb });

    const started = await engine.startConversation({ tenantId: "t1", shipmentId: shipment.id });
    await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Can I pay online?",
      extractedIntent: { intent: "prepaid", language: "en" },
    });

    const done = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Yes, correct",
    });

    expect(done.conversation.state).toBe("RESOLVED");
    expect(done.outboundMessages[0]).toContain("https://pay.dellivery.example/DLV_PAY");
    expect(done.outboundMessages[0]?.toLowerCase()).toContain("pending");
  });

  it("suppresses future automated messages on STOP opt-out and human takeover, and never triggers RTO on silence", async () => {
    const store = new InMemoryEngineStore();
    const sOpt = store.seedShipment({ id: "s_opt", tenantId: "t1", awb: "DLV_OPT" });
    const sTakeover = store.seedShipment({ id: "s_tk", tenantId: "t1", awb: "DLV_TK" });
    const sSilent = store.seedShipment({ id: "s_sil", tenantId: "t1", awb: "DLV_SIL" });

    const tmsClient = new TmsClient({
      fetchImpl: async () => new Response(JSON.stringify({ opted_out: true }), { status: 200 }),
    });
    const wb = new WritebackService({ repository: store, tmsClient });
    const engine = new ConversationEngine({ repository: store, tmsClient, writebackService: wb });

    // 1. STOP opt-out suppresses future automated starts & replies
    const c1 = await engine.startConversation({ tenantId: "t1", shipmentId: sOpt.id });
    const optRes = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: c1.conversation.id,
      apiKey: "k1",
      customerText: "STOP",
    });
    expect(optRes.conversation.state).toBe("OPTED_OUT");

    const postOptStart = await engine.startConversation({ tenantId: "t1", shipmentId: sOpt.id });
    expect(postOptStart.suppressed).toBe(true);
    expect(postOptStart.outboundMessages).toEqual([]);

    // 2. Human takeover stops bot replies
    const c2 = await engine.startConversation({ tenantId: "t1", shipmentId: sTakeover.id });
    const taken = await engine.initiateHumanTakeover({
      tenantId: "t1",
      conversationId: c2.conversation.id,
      operatorId: "ops_fatima",
    });
    expect(taken.state).toBe("HUMAN_TAKEOVER");

    const afterTakeover = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: c2.conversation.id,
      apiKey: "k1",
      customerText: "Hello?",
    });
    expect(afterTakeover.suppressed).toBe(true);
    expect(afterTakeover.outboundMessages).toEqual([]);

    // 3. One reminder max, then handed to ops (never RTO)
    const c3 = await engine.startConversation({ tenantId: "t1", shipmentId: sSilent.id });
    const rem1 = await engine.sendNoReplyReminder({
      tenantId: "t1",
      conversationId: c3.conversation.id,
    });
    expect(rem1.conversation.state).toBe("REMINDER_SENT");
    expect(rem1.outboundMessages).toHaveLength(1);

    const rem2 = await engine.sendNoReplyReminder({
      tenantId: "t1",
      conversationId: c3.conversation.id,
    });
    expect(rem2.conversation.state).toBe("HANDED_TO_OPS");
    expect(rem2.outboundMessages).toEqual([]);
    expect(store.outcomes.find((o) => o.conversationId === c3.conversation.id)?.outcomeType).toBe(
      "no_reply"
    );
  });

  it("handles discount demands with no_promise without triggering RTO", async () => {
    const store = new InMemoryEngineStore();
    const s = store.seedShipment({
      id: "s_np",
      tenantId: "t1",
      awb: "DLV_NP",
      reasonCode: "COD_NOT_READY",
    });
    const tmsCalls: string[] = [];
    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        tmsCalls.push(String(input));
        return new Response("{}", { status: 200 });
      },
    });
    const wb = new WritebackService({ repository: store, tmsClient });
    const engine = new ConversationEngine({ repository: store, tmsClient, writebackService: wb });

    const c = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
    const turn = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: c.conversation.id,
      apiKey: "k1",
      customerText: "Discount do toh le lunga",
      extractedIntent: { intent: "no_promise", language: "hinglish" },
    });

    expect(turn.conversation.state).toBe("COLLECTING_DETAILS");
    expect(turn.outboundMessages[0]).toContain("promise nahi");
    expect(tmsCalls).toHaveLength(0);
  });

  it("prevents concurrent turn processing on the same conversation", async () => {
    const store = new InMemoryEngineStore();
    const s = store.seedShipment({
      id: "s_conc",
      tenantId: "t1",
      awb: "DLV_CONC",
      reasonCode: "ADDRESS_ISSUE",
    });
    const tmsClient = new TmsClient({
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return new Response(
          JSON.stringify({ pincode: "560038", valid: true, serviceable: true }),
          { status: 200 }
        );
      },
    });
    const wb = new WritebackService({ repository: store, tmsClient });
    const engine = new ConversationEngine({ repository: store, tmsClient, writebackService: wb });

    const c = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });

    const results = await Promise.allSettled([
      engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: c.conversation.id,
        apiKey: "k1",
        customerText: "Flat 302, near SBI ATM, 560038",
        extractedIntent: {
          intent: "address_update",
          language: "en",
          line1: "Flat 302",
          landmark: "SBI ATM",
          pincode: "560038",
        },
      }),
      engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: c.conversation.id,
        apiKey: "k1",
        customerText: "Actually tomorrow morning",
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
  });

  it("HIGH-3: prevents lease steal on delayed external call exceeding old 30s lease via budget-derived leaseMs", async () => {
    vi.useFakeTimers();
    try {
      const store = new InMemoryEngineStore();
      const s = store.seedShipment({
        id: "s_lease_35s",
        tenantId: "t1",
        awb: "DLV_LEASE35",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
      });
      const tmsClient = new TmsClient({
        fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      });
      const engine = new ConversationEngine({
        repository: store,
        tmsClient,
        writebackService: new WritebackService({ repository: store, tmsClient }),
        intentExtractor: {
          async extract() {
            await new Promise((r) => setTimeout(r, 35_000));
            return {
              extracted: { intent: "reattempt", language: "en", dayOffset: 1, slot: "evening" },
              confirmationSignal: "none",
              fallbackUsed: false,
            };
          },
        },
      });

      const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });

      const firstTurn = engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: started.conversation.id,
        apiKey: "k1",
        customerText: "Deliver tomorrow evening",
        now: new Date("2026-12-24T04:30:00.000Z"),
      });

      // Advance past the old 30s lease (32s) -> second worker MUST still be rejected!
      await vi.advanceTimersByTimeAsync(32_000);
      await expect(
        engine.processCustomerTurn({
          tenantId: "t1",
          conversationId: started.conversation.id,
          apiKey: "k1",
          customerText: "Cancel order",
          now: new Date("2026-12-24T04:30:32.000Z"),
        })
      ).rejects.toBeInstanceOf(ConflictError);

      await vi.advanceTimersByTimeAsync(5_000);
      const res = await firstTurn;
      expect(res.conversation.state).toBe("AWAITING_CONFIRMATION");
    } finally {
      vi.useRealTimers();
    }
  });
});
