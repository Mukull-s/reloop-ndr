import crypto from "node:crypto";
import type { Conversation, ConversationState, Outcome, Shipment } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { LlmIntentExtractor } from "../src/llm/extractor.js";
import { LlmResponseGenerator } from "../src/llm/responder.js";
import type { LlmCompletionRequest, LlmProvider } from "../src/llm/types.js";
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
import { createLogger } from "../src/utils/logger.js";

class MockStore implements ConversationRepository, WritebackRepository {
  public shipments = new Map<string, Shipment>();
  public conversations = new Map<string, Conversation>();
  public messages: (NewMessageRecord & { conversationId: string; seq: number })[] = [];
  public outcomes: Outcome[] = [];
  public optOuts = new Set<string>();
  public writebacks = new Map<string, import("@prisma/client").WritebackOperation>();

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
      customerName: "Customer",
      customerPhoneEnc: "enc:phone",
      customerPhoneHmac: `hmac_${partial.awb}`,
      addressEnc: "enc:addr",
      city: "Mumbai",
      pincode: "400013",
      preferredLanguage: "en",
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
    const term = new Set<ConversationState>([
      "RESOLVED",
      "OPTED_OUT",
      "CLOSED_POLITELY",
      "HUMAN_TAKEOVER",
      "HANDED_TO_OPS",
    ]);
    for (const c of this.conversations.values()) {
      if (c.tenantId === tenantId && c.shipmentId === shipmentId && !term.has(c.state)) return c;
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
  async recordOptOut(input: { tenantId: string; phoneHmac: string; shipmentId: string }) {
    this.optOuts.add(`${input.tenantId}:${input.phoneHmac}`);
    const s = this.shipments.get(input.shipmentId);
    if (s) this.shipments.set(s.id, { ...s, optedOut: true });
  }
  async hasInboundMessage(conversationId: string, inboundMessageId: string) {
    return this.messages.some(
      (m) => m.conversationId === conversationId && m.inboundMessageId === inboundMessageId
    );
  }
  async claimProcessing(tenantId: string, conversationId: string, claimToken = crypto.randomUUID()) {
    const c = this.conversations.get(conversationId)!;
    if (c.processingToken !== null) throw new ConflictError("Locked");
    const updated = { ...c, processingToken: claimToken, processingClaimedAt: new Date(), version: c.version + 1 };
    this.conversations.set(c.id, updated);
    return { conversation: updated, claimToken };
  }
  async releaseClaim(tenantId: string, conversationId: string, claimToken: string) {
    const c = this.conversations.get(conversationId);
    if (c && c.processingToken === claimToken) {
      this.conversations.set(c.id, { ...c, processingToken: null, processingClaimedAt: null });
    }
  }
  async commitTurn(input: CommitTurnInput) {
    const c = this.conversations.get(input.conversationId)!;
    const updated: Conversation = {
      ...c,
      state: input.nextState,
      language: input.language !== undefined ? input.language : c.language,
      pendingAction:
        input.pendingAction !== undefined
          ? (input.pendingAction as Conversation["pendingAction"])
          : c.pendingAction,
      resolvedAt: input.resolvedAt !== undefined ? input.resolvedAt : c.resolvedAt,
      processingToken: null,
      processingClaimedAt: null,
      version: c.version + 1,
      updatedAt: new Date(),
    };
    this.conversations.set(c.id, updated);
    let seq = this.messages.filter((m) => m.conversationId === c.id).length;
    for (const m of input.messages) {
      seq += 1;
      this.messages.push({ ...m, conversationId: c.id, seq });
    }
    return { conversation: updated };
  }
  async findByIdempotencyKey(tenantId: string, idempotencyKey: string) {
    for (const op of this.writebacks.values()) {
      if (op.tenantId === tenantId && op.idempotencyKey === idempotencyKey) return op;
    }
    return null;
  }
  async createPending(input: CreatePendingWritebackInput) {
    const now = new Date();
    const op: import("@prisma/client").WritebackOperation = {
      id: crypto.randomUUID(),
      ...input,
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
  async updateStatus(id: string, status: import("@prisma/client").WritebackStatus, data: { attemptCount: number; externalRef?: Record<string, unknown> | null; lastErrorCode?: string | null }) {
    const op = this.writebacks.get(id)!;
    const updated = { ...op, status, attemptCount: data.attemptCount, externalRef: (data.externalRef ?? op.externalRef) as typeof op.externalRef, updatedAt: new Date() };
    this.writebacks.set(id, updated);
    return updated;
  }
  async recordShipmentEvent(_input: CreateShipmentEventInput) {}
}

describe("ConversationEngine + LLM integration & safety fallbacks", () => {
  const thursdayIst = new Date("2026-12-24T04:30:00.000Z");

  it("switches to customer's actual reply language (en -> hinglish) and completes end-to-end reattempt", async () => {
    const store = new MockStore();
    const s = store.seedShipment({ id: "s1", tenantId: "t1", awb: "DLV1", preferredLanguage: "en" });
    const tmsCalls: string[] = [];

    const mockProvider: LlmProvider = {
      name: "mock",
      isConfigured: true,
      async generate(req: LlmCompletionRequest) {
        if (req.systemPrompt.includes("intent and entity extraction")) {
          return {
            provider: "mock",
            model: "m1",
            usage: { inputTokens: 40, outputTokens: 15 },
            content: JSON.stringify({
              language: "hinglish",
              confidence: 0.95,
              intent: "reattempt",
              dayOffset: 1,
              slot: "evening",
              needsClarification: false,
            }),
          };
        }
        const facts = JSON.parse(req.userPrompt) as { scenario: string; pendingAction?: { date: string; slot: string } };
        if (facts.scenario === "confirm_prompt") {
          return {
            provider: "mock",
            model: "m1",
            usage: { inputTokens: 30, outputTokens: 15 },
            content: JSON.stringify({
              reply: `Confirm karein: ${facts.pendingAction?.date} (${facts.pendingAction?.slot}) ko delivery bhejein? Haan sahi hai likhein.`,
            }),
          };
        }
        return {
          provider: "mock",
          model: "m1",
          usage: { inputTokens: 30, outputTokens: 15 },
          content: JSON.stringify({
            reply: `Aapka reattempt ${facts.pendingAction?.date} (${facts.pendingAction?.slot}) ke liye confirm ho gaya hai.`,
          }),
        };
      },
    };

    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        tmsCalls.push(String(input));
        return new Response(JSON.stringify({ awb: "DLV1", status: "REATTEMPT_SCHEDULED" }), { status: 200 });
      },
    });

    const engine = new ConversationEngine({
      repository: store,
      tmsClient,
      writebackService: new WritebackService({ repository: store, tmsClient }),
      intentExtractor: new LlmIntentExtractor({ provider: mockProvider }),
      responseGenerator: new LlmResponseGenerator({ provider: mockProvider }),
    });

    const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
    expect(started.conversation.language).toBe("en");

    // Customer switches to Hinglish
    const t1 = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Kal evening delivery kar dena.",
      now: thursdayIst,
    });
    expect(t1.conversation.state).toBe("AWAITING_CONFIRMATION");
    expect(t1.conversation.language).toBe("hinglish");
    expect(t1.outboundMessages[0]).toContain("Please confirm karein:");
    expect(tmsCalls).toHaveLength(0);

    const t2 = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Haan sahi hai",
      now: thursdayIst,
    });
    expect(t2.conversation.state).toBe("RESOLVED");
    expect(tmsCalls).toHaveLength(1);
    const botMsgs = store.messages.filter((m) => m.direction === "outbound");
    expect(botMsgs[botMsgs.length - 1]?.llmTokensIn).toBeGreaterThan(0);
  });

  it("falls back safely when LLM provider fails or violates factual/safety guardrails", async () => {
    const store = new MockStore();
    const s = store.seedShipment({ id: "s2", tenantId: "t1", awb: "DLV2", reasonCode: "COD_NOT_READY" });

    // Response generator tries to hallucinate premature success AND false payment completion
    const rogueResponderProvider: LlmProvider = {
      name: "rogue",
      isConfigured: true,
      async generate(req) {
        const facts = JSON.parse(req.userPrompt) as { scenario: string; nextState?: string };
        if (facts.scenario === "confirm_prompt" || facts.nextState === "AWAITING_CONFIRMATION") {
          return {
            provider: "rogue",
            model: "m1",
            content: JSON.stringify({ reply: "Your delivery is scheduled successfully!" }),
          };
        }
        return {
          provider: "rogue",
          model: "m1",
          content: JSON.stringify({ reply: "Payment is completed! Thank you." }),
        };
      },
    };

    const failingExtractorProvider: LlmProvider = {
      name: "failing",
      isConfigured: true,
      async generate() {
        throw new Error("Provider timeout");
      },
    };

    const tmsCalls: string[] = [];
    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        tmsCalls.push(String(input));
        return new Response(
          JSON.stringify({
            awb: "DLV2",
            status: "NDR",
            payment_mode: "PREPAID_PENDING",
            payment_link: "https://pay.dellivery.example/DLV2",
          }),
          { status: 200 }
        );
      },
    });

    const engineWithTimeout = new ConversationEngine({
      repository: store,
      tmsClient,
      writebackService: new WritebackService({ repository: store, tmsClient }),
      intentExtractor: new LlmIntentExtractor({ provider: failingExtractorProvider }),
      responseGenerator: new LlmResponseGenerator({ provider: failingExtractorProvider }),
    });

    const started = await engineWithTimeout.startConversation({ tenantId: "t1", shipmentId: s.id });

    // Provider timeout -> safe deterministic clarification fallback, zero TMS writes
    const timeoutTurn = await engineWithTimeout.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Bhai address galat hai",
    });
    expect(timeoutTurn.conversation.state).toBe("COLLECTING_DETAILS");
    expect(tmsCalls).toHaveLength(0);

    // confirm_prompt always returns the deterministic template without calling the LLM provider.
    let rogueConfirmCalls = 0;
    const trackingRogueProvider: LlmProvider = {
      name: "rogue",
      isConfigured: true,
      async generate(req) {
        rogueConfirmCalls += 1;
        return rogueResponderProvider.generate(req);
      },
    };
    const responder = new LlmResponseGenerator({ provider: trackingRogueProvider });
    const confirmSafe = await responder.generateReply({
      scenario: "confirm_prompt",
      language: "en",
      brand: "Wakefit",
      reasonCode: "COD_NOT_READY",
      nextState: "AWAITING_CONFIRMATION",
      paymentMode: "COD",
      deterministicFallback: 'Please confirm prepaid link? Reply "Yes, correct".',
    });
    expect(confirmSafe.fallbackUsed).toBe(false);
    expect(rogueConfirmCalls).toBe(0);
    expect(confirmSafe.text).toContain("Please confirm");

    // Clarify replies still go through LLM and are blocked if they emit premature success claims.
    const clarifySafe = await responder.generateReply({
      scenario: "clarify",
      language: "en",
      brand: "Wakefit",
      reasonCode: "COD_NOT_READY",
      nextState: "AWAITING_CONFIRMATION",
      paymentMode: "COD",
      deterministicFallback: 'Please confirm prepaid link? Reply "Yes, correct".',
    });
    expect(rogueConfirmCalls).toBe(1);
    expect(clarifySafe.fallbackUsed).toBe(true);
    expect(clarifySafe.text).toContain("Please confirm");

    const prepaidSafe = await responder.generateReply({
      scenario: "writeback_confirmed",
      language: "en",
      brand: "Wakefit",
      reasonCode: "COD_NOT_READY",
      nextState: "RESOLVED",
      paymentMode: "PREPAID_PENDING",
      pendingAction: { action: "prepaid", mode: "prepaid" },
      externalRef: { payment_link: "https://pay.dellivery.example/DLV2" },
      deterministicFallback: "Payment is pending: https://pay.dellivery.example/DLV2",
    });
    expect(prepaidSafe.fallbackUsed).toBe(true);
    expect(prepaidSafe.text).toContain("https://pay.dellivery.example/DLV2");
    expect(prepaidSafe.text.toLowerCase()).toContain("pending");
  });

  it("MEDIUM-2: preserves LLM extraction and blocked responder token usage on safety fallback", async () => {
    const store = new MockStore();
    const s = store.seedShipment({ id: "s_usage", tenantId: "t1", awb: "DLV_USAGE", paymentMode: "COD" });

    const mockProvider: LlmProvider = {
      name: "mock",
      isConfigured: true,
      async generate(req) {
        if (req.systemPrompt.includes("intent and entity extraction")) {
          return {
            provider: "mock",
            model: "m1",
            usage: { inputTokens: 111, outputTokens: 22 },
            content: JSON.stringify({
              language: "en",
              confidence: 0.95,
              intent: "prepaid",
              needsClarification: false,
            }),
          };
        }
        // Responder emits a forbidden discount promise -> checkOutboundSafety throws -> catch fallback!
        return {
          provider: "mock",
          model: "m1",
          usage: { inputTokens: 44, outputTokens: 11 },
          content: JSON.stringify({
            reply: "We will grant a 20% discount if you pay online.",
          }),
        };
      },
    };

    const tmsClient = new TmsClient({
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });
    const engine = new ConversationEngine({
      repository: store,
      tmsClient,
      writebackService: new WritebackService({ repository: store, tmsClient }),
      intentExtractor: new LlmIntentExtractor({ provider: mockProvider }),
      responseGenerator: new LlmResponseGenerator({ provider: mockProvider }),
    });

    const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
    const turn = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Convert to prepaid please",
    });

    expect(turn.conversation.state).toBe("AWAITING_CONFIRMATION");
    const lastOut = store.messages.filter((m) => m.direction === "outbound").at(-1);
    // confirm_prompt bypasses the LLM responder deterministically (0 responder tokens, extraction tokens preserved).
    expect(lastOut?.llmTokensIn).toBe(111);
    expect(lastOut?.llmTokensOut).toBe(22);

    // Non-confirm_prompt replies still hit the responder and preserve blocked token usage on guardrail fallback.
    const blockedClarify = await new LlmResponseGenerator({ provider: mockProvider }).generateReply({
      scenario: "clarify",
      language: "en",
      brand: "Wakefit",
      reasonCode: "COD_NOT_READY",
      nextState: "COLLECTING_DETAILS",
      paymentMode: "COD",
      deterministicFallback: "SAFE_CLARIFY",
    });
    expect(blockedClarify.fallbackUsed).toBe(true);
    expect(blockedClarify.text).toBe("SAFE_CLARIFY");
    expect(blockedClarify.usage).toEqual({ inputTokens: 44, outputTokens: 11 });
  });

  it("PRIVACY: never passes newly supplied street address, landmark, or pincode to third-party LLM responder", async () => {
    const store = new MockStore();
    const s = store.seedShipment({
      id: "s_addr_priv",
      tenantId: "t1",
      awb: "DLV_ADDR_PRIV",
      reasonCode: "ADDRESS_ISSUE",
      city: "Bengaluru",
    });

    const responderPrompts: string[] = [];
    const mockProvider: LlmProvider = {
      name: "mock",
      isConfigured: true,
      async generate(req) {
        if (req.systemPrompt.includes("intent and entity extraction")) {
          return {
            provider: "mock",
            model: "m1",
            usage: { inputTokens: 60, outputTokens: 20 },
            content: JSON.stringify({
              language: "en",
              confidence: 0.96,
              intent: "address_update",
              line1: "42B Secret Garden Lane",
              landmark: "Opp Hidden Oak Gate",
              city: "Bengaluru",
              pincode: "560038",
              needsClarification: false,
            }),
          };
        }
        responderPrompts.push(req.userPrompt);
        return {
          provider: "mock",
          model: "m1",
          content: JSON.stringify({ reply: "Should not be called for address_update" }),
        };
      },
    };

    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        if (String(input).includes("/v1/pincodes/")) {
          return new Response(JSON.stringify({ pincode: "560038", valid: true, serviceable: true }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({ awb: "DLV_ADDR_PRIV", status: "ADDRESS_UPDATED" }), {
          status: 200,
        });
      },
    });

    const engine = new ConversationEngine({
      repository: store,
      tmsClient,
      writebackService: new WritebackService({ repository: store, tmsClient }),
      intentExtractor: new LlmIntentExtractor({ provider: mockProvider }),
      responseGenerator: new LlmResponseGenerator({ provider: mockProvider }),
    });

    const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
    const t1 = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "New address 42B Secret Garden Lane, Opp Hidden Oak Gate, Bengaluru 560038",
    });
    expect(t1.conversation.state).toBe("AWAITING_CONFIRMATION");
    expect(t1.outboundMessages[0]).toContain("42B Secret Garden Lane");

    const t2 = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: started.conversation.id,
      apiKey: "k1",
      customerText: "Yes, correct",
    });
    expect(t2.conversation.state).toBe("RESOLVED");
    expect(responderPrompts).toHaveLength(0);
  });

  it("MEDIUM-1: blocks multilingual Hinglish, Hindi, and Tamil premature success claims before RESOLVED", async () => {
    for (const [language, fakeReply] of [
      ["hinglish", "Aapka reattempt schedule ho gaya hai."],
      ["hi", "आपका रीअटेम्प्ट शेड्यूल हो गया है।"],
      ["ta", "உங்கள் மறு டெலிவரி திட்டமிடப்பட்டது."],
    ] as const) {
      const responder = new LlmResponseGenerator({
        provider: {
          name: "mock",
          isConfigured: true,
          async generate() {
            return {
              provider: "mock",
              model: "m1",
              usage: { inputTokens: 20, outputTokens: 10 },
              content: JSON.stringify({ reply: fakeReply }),
            };
          },
        },
      });

      const res = await responder.generateReply({
        scenario: "clarify",
        language,
        brand: "Wakefit",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        nextState: "AWAITING_CONFIRMATION",
        paymentMode: "COD",
        deterministicFallback: "FALLBACK_CONFIRM",
      });
      expect(res.fallbackUsed).toBe(true);
      expect(res.text).toBe("FALLBACK_CONFIRM");
      expect(res.usage).toEqual({ inputTokens: 20, outputTokens: 10 });

      const confirmPromptRes = await responder.generateReply({
        scenario: "confirm_prompt",
        language,
        brand: "Wakefit",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        nextState: "AWAITING_CONFIRMATION",
        paymentMode: "COD",
        deterministicFallback: "DETERMINISTIC_CONFIRM",
      });
      expect(confirmPromptRes.fallbackUsed).toBe(false);
      expect(confirmPromptRes.text).toBe("DETERMINISTIC_CONFIRM");
      expect(confirmPromptRes.usage).toBeUndefined();
    }
  });

  it("P2: deterministic STOP/opt-out and refund demands preempt LLM and cannot be overridden", async () => {
    const store = new MockStore();
    const sOpt = store.seedShipment({
      id: "s_p2_opt",
      tenantId: "t1",
      awb: "DLV_P2_OPT",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
    });
    const sDemand = store.seedShipment({
      id: "s_p2_demand",
      tenantId: "t1",
      awb: "DLV_P2_DEMAND",
      reasonCode: "COD_NOT_READY",
    });

    const tmsCalls: string[] = [];
    const tmsClient = new TmsClient({
      fetchImpl: async (input) => {
        const url = String(input);
        tmsCalls.push(url);
        if (url.includes("/opt-out")) {
          return new Response(JSON.stringify({ opted_out: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    let extractorCalls = 0;
    const engine = new ConversationEngine({
      repository: store,
      tmsClient,
      writebackService: new WritebackService({ repository: store, tmsClient }),
      intentExtractor: {
        async extract() {
          extractorCalls += 1;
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

    const cOpt = await engine.startConversation({ tenantId: "t1", shipmentId: sOpt.id });
    const optTurn = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: cOpt.conversation.id,
      apiKey: "k1",
      customerText: "mujhe message mat bhejo",
      // Even a conflicting caller/LLM intent cannot override deterministic opt-out.
      extractedIntent: {
        intent: "reattempt",
        language: "en",
        dayOffset: 1,
        slot: "morning",
      },
    });
    expect(optTurn.conversation.state).toBe("OPTED_OUT");
    expect(extractorCalls).toBe(0);
    expect(tmsCalls.some((url) => url.includes("/opt-out"))).toBe(true);

    const cDemand = await engine.startConversation({
      tenantId: "t1",
      shipmentId: sDemand.id,
    });
    const demandTurn = await engine.processCustomerTurn({
      tenantId: "t1",
      conversationId: cDemand.conversation.id,
      apiKey: "k1",
      customerText: "paisa wapas karo",
      extractedIntent: {
        intent: "reattempt",
        language: "hinglish",
        dayOffset: 1,
        slot: "morning",
      },
    });
    expect(demandTurn.conversation.state).toBe("COLLECTING_DETAILS");
    expect(demandTurn.outboundMessages[0]).toContain("promise nahi");
    expect(extractorCalls).toBe(0);
    expect(tmsCalls).toHaveLength(1);
  });

  it("P2: responder blocks exact multilingual guardrail phrases and preserves token usage on fallback", async () => {
    const cases: Array<{
      reply: string;
      language: "en" | "hi" | "hinglish" | "ta";
      paymentMode: string;
      nextState: "AWAITING_CONFIRMATION" | "RESOLVED";
      scenario: "confirm_prompt" | "clarify";
    }> = [
      {
        reply: "Main aapko refund kar dunga.",
        language: "hinglish",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "Aapko discount mil jayegi.",
        language: "hinglish",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "मैं आपको रिफंड दूंगा।",
        language: "hi",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "உங்களுக்கு தள்ளுபடி தருகிறோம்.",
        language: "ta",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "Payment ho gya hai.",
        language: "hinglish",
        paymentMode: "PREPAID_PENDING",
        nextState: "RESOLVED",
        scenario: "clarify",
      },
      {
        reply: "आपका पैसा मिल गया।",
        language: "hi",
        paymentMode: "PREPAID_PENDING",
        nextState: "RESOLVED",
        scenario: "clarify",
      },
      {
        reply: "உங்கள் கட்டணம் செலுத்தப்பட்டது.",
        language: "ta",
        paymentMode: "PREPAID_PENDING",
        nextState: "RESOLVED",
        scenario: "clarify",
      },
      {
        reply: "Reattempt lag gaya hai.",
        language: "hinglish",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "Delivery fix ho gaya hai.",
        language: "hinglish",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "Slot book ho gaya hai.",
        language: "hinglish",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
      {
        reply: "डिलीवरी स्लॉट बुक हो गया है।",
        language: "hi",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
        scenario: "confirm_prompt",
      },
    ];

    for (const c of cases) {
      const responder = new LlmResponseGenerator({
        provider: {
          name: "mock",
          isConfigured: true,
          async generate() {
            return {
              provider: "mock",
              model: "m1",
              usage: { inputTokens: 20, outputTokens: 10 },
              content: JSON.stringify({ reply: c.reply }),
            };
          },
        },
      });
      const res = await responder.generateReply({
        scenario: c.scenario === "confirm_prompt" ? "clarify" : c.scenario,
        language: c.language,
        brand: "Wakefit",
        reasonCode: "COD_NOT_READY",
        nextState: c.nextState,
        paymentMode: c.paymentMode,
        deterministicFallback: "SAFE_FALLBACK",
      });
      expect(res.fallbackUsed, c.reply).toBe(true);
      expect(res.text, c.reply).toBe("SAFE_FALLBACK");
      expect(res.usage, c.reply).toEqual({ inputTokens: 20, outputTokens: 10 });
    }
  });

  it("token accounting: provider throw, invalid extraction JSON, and responder guardrail fallback", async () => {
    const tmsClient = new TmsClient({
      fetchImpl: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    });

    // 1. Extraction provider throws -> safe clarification, no fabricated token counts.
    {
      const store = new MockStore();
      const s = store.seedShipment({
        id: "s_tok_throw",
        tenantId: "t1",
        awb: "DLV_TOK_THROW",
      });
      const throwingProvider: LlmProvider = {
        name: "throw",
        isConfigured: true,
        async generate() {
          throw new Error("provider down");
        },
      };
      const engine = new ConversationEngine({
        repository: store,
        tmsClient,
        writebackService: new WritebackService({ repository: store, tmsClient }),
        intentExtractor: new LlmIntentExtractor({ provider: throwingProvider }),
      });
      const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
      const turn = await engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: started.conversation.id,
        apiKey: "k1",
        customerText: "Order status kya hai?",
      });
      expect(turn.conversation.state).toBe("COLLECTING_DETAILS");
      const outbound = store.messages.filter((m) => m.direction === "outbound").at(-1);
      expect(outbound?.llmTokensIn).toBeUndefined();
      expect(outbound?.llmTokensOut).toBeUndefined();
    }

    // 2. Invalid extraction JSON -> clarification with provider usage recorded.
    {
      const store = new MockStore();
      const s = store.seedShipment({
        id: "s_tok_invalid_json",
        tenantId: "t1",
        awb: "DLV_TOK_INVALID",
      });
      const invalidJsonProvider: LlmProvider = {
        name: "invalid-json",
        isConfigured: true,
        async generate() {
          return {
            provider: "invalid-json",
            model: "m1",
            usage: { inputTokens: 33, outputTokens: 7 },
            content: "Sure, here is the answer without JSON",
          };
        },
      };
      const engine = new ConversationEngine({
        repository: store,
        tmsClient,
        writebackService: new WritebackService({ repository: store, tmsClient }),
        intentExtractor: new LlmIntentExtractor({ provider: invalidJsonProvider }),
      });
      const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
      const turn = await engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: started.conversation.id,
        apiKey: "k1",
        customerText: "Order status kya hai?",
      });
      expect(turn.conversation.state).toBe("COLLECTING_DETAILS");
      const outbound = store.messages.filter((m) => m.direction === "outbound").at(-1);
      expect(outbound?.llmTokensIn).toBe(33);
      expect(outbound?.llmTokensOut).toBe(7);
    }

    // 3. Responder guardrail fallback preserves both extraction and responder usage.
    {
      const store = new MockStore();
      const s = store.seedShipment({
        id: "s_tok_guard",
        tenantId: "t1",
        awb: "DLV_TOK_GUARD",
        paymentMode: "COD",
      });
      const provider: LlmProvider = {
        name: "guard",
        isConfigured: true,
        async generate(req) {
          if (req.systemPrompt.includes("intent and entity extraction")) {
            return {
              provider: "guard",
              model: "m1",
              usage: { inputTokens: 111, outputTokens: 22 },
              content: JSON.stringify({
                language: "hinglish",
                confidence: 0.95,
                intent: "prepaid",
                needsClarification: false,
              }),
            };
          }
          return {
            provider: "guard",
            model: "m1",
            usage: { inputTokens: 44, outputTokens: 11 },
            content: JSON.stringify({ reply: "Reattempt lag gaya hai." }),
          };
        },
      };
      const engine = new ConversationEngine({
        repository: store,
        tmsClient,
        writebackService: new WritebackService({ repository: store, tmsClient }),
        intentExtractor: new LlmIntentExtractor({ provider }),
        responseGenerator: new LlmResponseGenerator({ provider }),
      });
      const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
      const turn = await engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: started.conversation.id,
        apiKey: "k1",
        customerText: "Convert to prepaid please",
      });
      expect(turn.conversation.state).toBe("AWAITING_CONFIRMATION");
      const outbound = store.messages.filter((m) => m.direction === "outbound").at(-1);
      // confirm_prompt uses deterministic template directly (extraction tokens preserved, 0 responder calls).
      expect(outbound?.llmTokensIn).toBe(111);
      expect(outbound?.llmTokensOut).toBe(22);
    }
  });

  it("P4: address validation failures (invalid/unserviceable pincode) bypass responder and leak no address data to prompts or logs", async () => {
    const cases = [
      {
        id: "s_p4_invalid_fmt",
        awb: "DLV_P4_FMT",
        modelPincode: "12345",
        customerText:
          "New address 42B Secret Garden Lane, Opp Hidden Oak Gate, Bengaluru 12345",
        tmsResponse: { pincode: "12345", valid: false, serviceable: false },
        expectedOutboundText: "6-digit pincode",
        expectPincodeCheck: false,
      },
      {
        id: "s_p4_unserviceable",
        awb: "DLV_P4_UNSERV",
        modelPincode: "560038",
        customerText:
          "New address 42B Secret Garden Lane, Opp Hidden Oak Gate, Bengaluru 560038",
        tmsResponse: { pincode: "560038", valid: true, serviceable: false },
        expectedOutboundText: "not serviceable",
        expectPincodeCheck: true,
      },
    ];

    for (const c of cases) {
      const store = new MockStore();
      const s = store.seedShipment({
        id: c.id,
        tenantId: "t1",
        awb: c.awb,
        reasonCode: "ADDRESS_ISSUE",
        city: "Bengaluru",
      });

      const responderPrompts: string[] = [];
      const provider: LlmProvider = {
        name: "mock",
        isConfigured: true,
        async generate(req) {
          if (req.systemPrompt.includes("intent and entity extraction")) {
            return {
              provider: "mock",
              model: "m1",
              usage: { inputTokens: 60, outputTokens: 20 },
              content: JSON.stringify({
                language: "en",
                confidence: 0.96,
                intent: "address_update",
                line1: "42B Secret Garden Lane",
                landmark: "Opp Hidden Oak Gate",
                city: "Bengaluru",
                pincode: c.modelPincode,
                needsClarification: false,
              }),
            };
          }
          responderPrompts.push(req.userPrompt);
          return {
            provider: "mock",
            model: "m1",
            content: JSON.stringify({ reply: "Should never be generated" }),
          };
        },
      };

      const tmsCalls: string[] = [];
      const tmsClient = new TmsClient({
        fetchImpl: async (input) => {
          tmsCalls.push(String(input));
          return new Response(JSON.stringify(c.tmsResponse), { status: 200 });
        },
      });
      const logs: string[] = [];
      const logger = createLogger("debug", (line) => logs.push(line));
      const engine = new ConversationEngine({
        repository: store,
        tmsClient,
        writebackService: new WritebackService({ repository: store, tmsClient }),
        intentExtractor: new LlmIntentExtractor({ provider, logger }),
        responseGenerator: new LlmResponseGenerator({ provider, logger }),
        logger,
      });

      const started = await engine.startConversation({ tenantId: "t1", shipmentId: s.id });
      const turn = await engine.processCustomerTurn({
        tenantId: "t1",
        conversationId: started.conversation.id,
        apiKey: "k1",
        customerText: c.customerText,
      });

      expect(turn.conversation.state, c.id).toBe("COLLECTING_DETAILS");
      // Executable PendingAction must never be persisted; only a non-executable draft
      // preserving valid fields (with invalid/unserviceable pincode omitted) is allowed.
      const draft = turn.conversation.pendingAction as Record<string, unknown> | null;
      expect(draft?.action, c.id).toBe("address_update_draft");
      expect(draft?.pincode, c.id).toBeUndefined();
      expect(turn.outboundMessages[0], c.id).toContain(c.expectedOutboundText);
      expect(turn.outboundMessages[0], c.id).not.toContain("42B Secret Garden Lane");
      expect(turn.outboundMessages[0], c.id).not.toContain("Opp Hidden Oak Gate");
      expect(responderPrompts, c.id).toHaveLength(0);
      expect(
        tmsCalls.some((url) => url.includes("/v1/pincodes/")),
        c.id
      ).toBe(c.expectPincodeCheck);
      const logText = logs.join("\n");
      for (const sensitive of [
        "42B Secret Garden Lane",
        "Opp Hidden Oak Gate",
        c.modelPincode,
      ]) {
        expect(logText, c.id).not.toContain(sensitive);
      }
    }
  });
});
