import "dotenv/config";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { LlmIntentExtractor, type IntentExtractor } from "../src/llm/extractor.js";
import { OpenAiLlmProvider } from "../src/llm/providers/openaiProvider.js";
import type { ExtractedIntent } from "../src/domain/intents.js";
import { createPrismaConversationRepository } from "../src/repositories/conversationRepository.js";
import { createPrismaEvalRepository } from "../src/repositories/evalRepository.js";
import { createPrismaNdrIngestionRepository } from "../src/repositories/ndrIngestionRepository.js";
import { createPrismaWritebackRepository } from "../src/repositories/writebackRepository.js";
import { ConversationEngine } from "../src/services/conversationEngine.js";
import { EvalApiKeyVault } from "../src/services/evalApiKeyVault.js";
import { EvalConversationService } from "../src/services/evalConversationService.js";
import { WritebackService } from "../src/services/writebackService.js";
import { TmsClient } from "../src/tms/client.js";
import { TmsRateLimiter } from "../src/tms/rateLimiter.js";
import { createLogger } from "../src/utils/logger.js";
import { computeKeyedHmac } from "../src/utils/pii.js";

const testDbUrl = process.env.TEST_DATABASE_URL;
const HMAC_KEY = "aa".repeat(32);
const ENC_KEY = "bb".repeat(32);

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

function makeBaseEnv(enableEval: boolean) {
  return parseEnv({
    NODE_ENV: "test",
    LOG_LEVEL: "debug",
    DATABASE_URL: testDbUrl ?? "postgresql://user:pass@localhost:5432/reloop_test",
    TMS_BASE_URL: "https://tms.example.test",
    ENABLE_EVAL_ROUTES: enableEval ? "true" : "false",
    ENABLE_TMS_POLLER: "false",
    PII_HMAC_KEY: HMAC_KEY,
    PII_ENCRYPTION_KEY: ENC_KEY,
  });
}

describe.runIf(Boolean(testDbUrl))(
  "Mandatory Evaluator API live PostgreSQL HTTP integration",
  () => {
    const prisma = new PrismaClient({
      datasources: testDbUrl ? { db: { url: testDbUrl } } : undefined,
    });
    const createdApiKeyHmacs: string[] = [];

    function trackKey(apiKey: string): string {
      createdApiKeyHmacs.push(computeKeyedHmac(apiKey, HMAC_KEY));
      return apiKey;
    }

    beforeAll(async () => {
      await prisma.$connect();
    });

    afterAll(async () => {
      if (createdApiKeyHmacs.length > 0) {
        await prisma.tenant.deleteMany({
          where: { apiKeyHmac: { in: createdApiKeyHmacs } },
        });
      }
      await prisma.$disconnect();
    });

    interface MockShipmentState {
      awb: string;
      ndrId: string;
      brand: string;
      reasonCode: string;
      courierRemark: string | null;
      attemptNo: number;
      attemptedAt: string;
      paymentMode: string;
      codAmount: number;
      shipmentStatus: string;
      ndrStatus: "open" | "closed";
      preferredLanguage: string | null;
      phone: string | null;
      customerName: string | null;
      line1: string;
      landmark?: string;
      city: string;
      pincode: string;
      optedOut: boolean;
      nextAttempt: { date: string; slot: "morning" | "afternoon" | "evening" } | null;
      paymentLink?: string;
    }

    function createEvalHarness(options: {
      tmsHandler: (req: {
        url: URL;
        method: string;
        auth: string;
        body: Record<string, unknown> | null;
        idempotencyKey: string | null;
      }) => Promise<Response> | Response;
      extractIntent?: (text: string) => ExtractedIntent;
      intentExtractor?: IntentExtractor;
      vault?: EvalApiKeyVault;
      rateLimiter?: TmsRateLimiter;
      maxRetries?: number;
      requestTimeoutMs?: number;
      now?: () => Date;
      logSink?: (line: string) => void;
    }) {
      const env = makeBaseEnv(true);
      const logger = createLogger("debug", options.logSink ?? (() => undefined));
      const tmsClient = new TmsClient({
        baseUrl: env.TMS_BASE_URL,
        maxRetries: options.maxRetries ?? 2,
        baseBackoffMs: 1,
        maxBackoffMs: 5,
        rateLimiter: options.rateLimiter ?? new TmsRateLimiter({ sleep: async () => undefined }),
        sleep: async () => undefined,
        logger,
        fetchImpl: async (input, init) => {
          const url = new URL(String(input));
          const headers = new Headers(init?.headers);
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : null;
          return options.tmsHandler({
            url,
            method: init?.method ?? "GET",
            auth: headers.get("authorization") ?? "",
            body,
            idempotencyKey: headers.get("idempotency-key"),
          });
        },
      });

      const intentExtractor: IntentExtractor | undefined =
        options.intentExtractor ??
        (options.extractIntent
          ? {
              async extract(input) {
                return {
                  extracted: options.extractIntent!(input.customerText),
                  confirmationSignal: "none",
                  fallbackUsed: false,
                };
              },
            }
          : undefined);

      const convRepo = createPrismaConversationRepository(prisma);
      const wbRepo = createPrismaWritebackRepository(prisma);
      const ingRepo = createPrismaNdrIngestionRepository(prisma);
      const evalRepo = createPrismaEvalRepository(prisma);
      const keyVault =
        options.vault ?? new EvalApiKeyVault({ encryptionKeyHex: ENC_KEY });

      const engine = new ConversationEngine({
        repository: convRepo,
        tmsClient,
        writebackService: new WritebackService({
          repository: wbRepo,
          tmsClient,
          logger,
        }),
        intentExtractor,
        logger,
      });

      const evalService = new EvalConversationService({
        evalRepo,
        ingestionRepo: ingRepo,
        conversationRepo: convRepo,
        conversationEngine: engine,
        tmsClient,
        keyVault,
        piiEncryptionKey: ENC_KEY,
        piiHmacKey: HMAC_KEY,
        logger,
        now: options.now,
      });

      const app = createApp({
        env,
        logger,
        tmsClient,
        prisma,
        evalService,
        evalRequestTimeoutMs: options.requestTimeoutMs,
      });

      return { app, keyVault, engine, evalService };
    }

    function createStatefulTms(
      validKey: string,
      shipments: Map<string, MockShipmentState>,
      writes: Array<{ path: string; body: Record<string, unknown> | null; idempotencyKey: string | null }>
    ) {
      return async (req: {
        url: URL;
        method: string;
        auth: string;
        body: Record<string, unknown> | null;
        idempotencyKey: string | null;
      }): Promise<Response> => {
        if (req.auth !== `Bearer ${validKey}`) {
          return jsonResponse(
            { error: { code: "UNAUTHORIZED", message: "Missing or invalid API key" } },
            401
          );
        }
        if (req.method === "GET" && req.url.pathname === "/v1/ndr") {
          const awb = req.url.searchParams.get("awb") ?? "";
          const s = shipments.get(awb);
          if (!s) {
            return jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null });
          }
          return jsonResponse({
            data: [
              {
                ndr_id: s.ndrId,
                awb: s.awb,
                brand: s.brand,
                status: s.ndrStatus,
                reason_code: s.reasonCode,
                courier_remark: s.courierRemark,
                attempt_no: s.attemptNo,
                attempted_at: s.attemptedAt,
                payment_mode: s.paymentMode,
                cod_amount: s.codAmount,
                opted_out: s.optedOut,
                customer: {
                  name: s.customerName,
                  phone: s.phone,
                  preferred_language: s.preferredLanguage,
                },
                address: {
                  line1: s.line1,
                  landmark: s.landmark,
                  city: s.city,
                  pincode: s.pincode,
                },
                items: [{ sku: "SKU1", name: "Item", qty: 1 }],
              },
            ],
            page: 1,
            per_page: 50,
            total: 1,
            next_page: null,
          });
        }
        if (req.method === "GET" && req.url.pathname.startsWith("/v1/shipments/")) {
          const awb = decodeURIComponent(req.url.pathname.split("/").pop() ?? "");
          const s = shipments.get(awb);
          if (!s) {
            return jsonResponse({ error: { code: "NOT_FOUND", message: "No such shipment" } }, 404);
          }
          return jsonResponse({
            awb: s.awb,
            brand: s.brand,
            status: s.shipmentStatus,
            payment_mode: s.paymentMode,
            cod_amount: s.codAmount,
            address: {
              line1: s.line1,
              ...(s.landmark ? { landmark: s.landmark } : {}),
              city: s.city,
              pincode: s.pincode,
            },
            next_attempt: s.nextAttempt,
            ...(s.paymentLink ? { payment_link: s.paymentLink } : {}),
            opted_out: s.optedOut,
            timeline: [],
          });
        }
        if (req.method === "GET" && req.url.pathname.startsWith("/v1/pincodes/")) {
          const pin = req.url.pathname.split("/").pop() ?? "";
          if (!/^\d{6}$/.test(pin)) {
            return jsonResponse({ pincode: pin, valid: false, serviceable: false });
          }
          const serviceable = pin !== "000000" && pin !== "999999";
          return jsonResponse({ pincode: pin, valid: true, serviceable });
        }
        if (req.method === "POST" && req.url.pathname.startsWith("/v1/shipments/")) {
          const parts = req.url.pathname.split("/");
          const awb = decodeURIComponent(parts[3] ?? "");
          const action = parts[4] ?? "";
          const s = shipments.get(awb);
          if (!s) {
            return jsonResponse({ error: { code: "NOT_FOUND", message: "No such shipment" } }, 404);
          }
          writes.push({ path: req.url.pathname, body: req.body, idempotencyKey: req.idempotencyKey });
          if (action === "reattempt") {
            s.shipmentStatus = "REATTEMPT_SCHEDULED";
            s.ndrStatus = "closed";
            s.nextAttempt = {
              date: String(req.body?.date),
              slot: req.body?.slot as "morning" | "afternoon" | "evening",
            };
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              next_attempt: s.nextAttempt,
              address: { line1: s.line1, city: s.city, pincode: s.pincode },
              payment_mode: s.paymentMode,
              opted_out: s.optedOut,
            });
          }
          if (action === "address") {
            s.line1 = String(req.body?.line1);
            s.landmark = String(req.body?.landmark);
            s.city = String(req.body?.city);
            s.pincode = String(req.body?.pincode);
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              next_attempt: s.nextAttempt,
              address: { line1: s.line1, landmark: s.landmark, city: s.city, pincode: s.pincode },
              payment_mode: s.paymentMode,
              opted_out: s.optedOut,
            });
          }
          if (action === "payment-mode") {
            s.paymentMode = "PREPAID_PENDING";
            s.paymentLink = `https://pay.dellivery.example/${s.awb}`;
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              next_attempt: s.nextAttempt,
              address: { line1: s.line1, city: s.city, pincode: s.pincode },
              payment_mode: s.paymentMode,
              payment_link: s.paymentLink,
              opted_out: s.optedOut,
            });
          }
          if (action === "rto") {
            s.shipmentStatus = "RTO_CONFIRMED";
            s.ndrStatus = "closed";
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              next_attempt: null,
              address: { line1: s.line1, city: s.city, pincode: s.pincode },
              payment_mode: s.paymentMode,
              opted_out: s.optedOut,
            });
          }
          if (action === "opt-out") {
            s.optedOut = true;
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              next_attempt: s.nextAttempt,
              address: { line1: s.line1, city: s.city, pincode: s.pincode },
              payment_mode: s.paymentMode,
              opted_out: true,
            });
          }
        }
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Route missing" } }, 404);
      };
    }

    function makeShipment(awb: string, overrides: Partial<MockShipmentState> = {}): MockShipmentState {
      return {
        awb,
        ndrId: `NDR_${awb}`,
        brand: "Wakefit",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        courierRemark: "Phone switched off",
        attemptNo: 1,
        attemptedAt: "2026-12-25T05:00:00.000Z",
        paymentMode: "COD",
        codAmount: 599,
        shipmentStatus: "NDR",
        ndrStatus: "open",
        preferredLanguage: "en",
        phone: "9876543210",
        customerName: "Test Customer",
        line1: "10, MG Road",
        city: "Bengaluru",
        pincode: "560038",
        optedOut: false,
        nextAttempt: null,
        ...overrides,
      };
    }

    it("gates routes when ENABLE_EVAL_ROUTES=false and validates requests without leaking secrets or persisting invalid tenants", async () => {
      const disabledApp = createApp({ env: makeBaseEnv(false) });
      const disabledRes = await request(disabledApp)
        .post("/api/eval/conversations")
        .send({ awb: "AWB_X", tms_api_key: "key_disabled" });
      expect(disabledRes.status).toBe(404);

      const logs: string[] = [];
      const validKey = trackKey(`eval_key_val_${crypto.randomUUID()}`);
      const badKey = `invalid_secret_key_${crypto.randomUUID()}`;
      const shipments = new Map<string, MockShipmentState>([
        ["AWB_DELIV", makeShipment("AWB_DELIV", { shipmentStatus: "DELIVERED", ndrStatus: "closed" })],
        ["AWB_OPTED", makeShipment("AWB_OPTED", { optedOut: true })],
      ]);

      const { app } = createEvalHarness({
        tmsHandler: createStatefulTms(validKey, shipments, []),
        logSink: (line) => logs.push(line),
      });

      // Missing/invalid payload
      const badBody = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: "", tms_api_key: "" });
      expect(badBody.status).toBe(400);

      // Invalid UUID on Endpoint B
      const badUuid = await request(app)
        .post("/api/eval/conversations/not-a-uuid/messages")
        .send({ text: "Hello" });
      expect(badUuid.status).toBe(400);

      // Invalid TMS API key -> 401 and NO tenant persisted
      const authFail = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: "AWB_DELIV", tms_api_key: badKey });
      expect(authFail.status).toBe(401);
      expect(
        await prisma.tenant.findUnique({
          where: { apiKeyHmac: computeKeyedHmac(badKey, HMAC_KEY) },
        })
      ).toBeNull();
      expect(logs.join("\n")).not.toContain(badKey);
      expect(JSON.stringify(authFail.body)).not.toContain(badKey);

      // Missing AWB -> 404
      const missingAwb = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: "AWB_UNKNOWN", tms_api_key: validKey });
      expect(missingAwb.status).toBe(404);

      // Delivered / closed NDR -> 409
      const delivRes = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: "AWB_DELIV", tms_api_key: validKey });
      expect(delivRes.status).toBe(409);

      // Opted-out in TMS -> 409
      const optedRes = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: "AWB_OPTED", tms_api_key: validKey });
      expect(optedRes.status).toBe(409);

      // Non-existent conversation ID -> 404
      const missingConv = await request(app)
        .post(`/api/eval/conversations/${crypto.randomUUID()}/messages`)
        .send({ text: "Hi" });
      expect(missingConv.status).toBe(404);
    });

    it("supports English reattempt (reject/re-ask/confirm), Hindi, Hinglish, and Tamil flows with exact response contracts and idempotent duplicates", async () => {
      const apiKey = trackKey(`eval_key_lang_${crypto.randomUUID()}`);
      const writes: Array<{ path: string; body: Record<string, unknown> | null; idempotencyKey: string | null }> = [];
      const logs: string[] = [];
      const awbEn = `AWB_EN_${crypto.randomUUID().slice(0, 6)}`;
      const awbHi = `AWB_HI_${crypto.randomUUID().slice(0, 6)}`;
      const awbHing = `AWB_HG_${crypto.randomUUID().slice(0, 6)}`;
      const awbTa = `AWB_TA_${crypto.randomUUID().slice(0, 6)}`;

      const shipments = new Map<string, MockShipmentState>([
        [awbEn, makeShipment(awbEn, { preferredLanguage: "en", phone: "9811112222" })],
        [awbHi, makeShipment(awbHi, { preferredLanguage: "hi", phone: "9811113333" })],
        [awbHing, makeShipment(awbHing, { preferredLanguage: null, phone: "9811114444" })],
        [awbTa, makeShipment(awbTa, { preferredLanguage: "ta", reasonCode: "COD_NOT_READY", phone: "9811115555" })],
      ]);

      const { app } = createEvalHarness({
        now: () => new Date("2026-12-24T04:30:00.000Z"), // Thursday IST -> tomorrow Friday valid
        tmsHandler: createStatefulTms(apiKey, shipments, writes),
        logSink: (line) => logs.push(line),
        extractIntent: (text) => {
          if (text.includes("tomorrow morning")) {
            return { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" };
          }
          if (text.includes("कल सुबह")) {
            return { intent: "reattempt", language: "hi", dayOffset: 1, slot: "morning" };
          }
          if (text.includes("Kal shaam")) {
            return { intent: "reattempt", language: "hinglish", dayOffset: 1, slot: "evening" };
          }
          if (text.includes("ஆன்லைன்")) {
            return { intent: "prepaid", language: "ta" };
          }
          return { intent: "clarification", language: "en", reason: "unclear" };
        },
      });

      // 1. English reattempt: start + duplicate start idempotency + exact contract keys
      const startEn = await request(app)
        .post("/api/eval/conversations")
        .set("x-request-id", "eval-req-001")
        .send({ awb: awbEn, tms_api_key: apiKey });
      expect(startEn.status).toBe(200);
      expect(startEn.headers["x-request-id"]).toBe("eval-req-001");
      expect(Object.keys(startEn.body).sort()).toEqual(["conversation_id", "messages"]);
      expect(startEn.body.messages).toHaveLength(1);
      expect(typeof startEn.body.messages[0].text).toBe("string");

      const convEnId: string = startEn.body.conversation_id;

      // Duplicate POST /api/eval/conversations returns same conversation & opening message
      const dupStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbEn, tms_api_key: apiKey });
      expect(dupStart.status).toBe(200);
      expect(dupStart.body.conversation_id).toBe(convEnId);
      expect(dupStart.body.messages).toEqual(startEn.body.messages);

      // Request reattempt -> confirmation prompt (0 writes yet)
      const askEn = await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .set("Idempotency-Key", "msg-en-1")
        .send({ text: "Please deliver tomorrow morning" });
      expect(askEn.status).toBe(200);
      expect(Object.keys(askEn.body)).toEqual(["messages"]);
      expect(askEn.body.messages).toHaveLength(1);
      expect(writes).toHaveLength(0);

      // Duplicate message with same Idempotency-Key replays exact response, 0 extra DB messages
      const dupMsg = await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .set("Idempotency-Key", "msg-en-1")
        .send({ text: "Please deliver tomorrow morning" });
      expect(dupMsg.status).toBe(200);
      expect(dupMsg.body).toEqual(askEn.body);

      // Reusing same Idempotency-Key with DIFFERENT message text must return 409 Conflict
      const mismatchMsg = await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .set("Idempotency-Key", "msg-en-1")
        .send({ text: "Cancel my order instead" });
      expect(mismatchMsg.status).toBe(409);

      // Reject confirmation -> clears pending action, 0 writes
      const rejEn = await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .send({ text: "No, wrong slot" });
      expect(rejEn.status).toBe(200);
      expect(writes).toHaveLength(0);

      // Ask again, ambiguous reply -> re-asks without writing
      await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .send({ text: "Please deliver tomorrow morning" });
      const ambigEn = await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .send({ text: "maybe ok" });
      expect(ambigEn.status).toBe(200);
      expect(writes).toHaveLength(0);

      // Confirm -> TMS POST /reattempt executes and completes before response returns
      const confEn = await request(app)
        .post(`/api/eval/conversations/${convEnId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(confEn.status).toBe(200);
      expect(confEn.body.messages[0].text).toMatch(/scheduled/i);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.path).toBe(`/v1/shipments/${awbEn}/reattempt`);
      expect(shipments.get(awbEn)?.shipmentStatus).toBe("REATTEMPT_SCHEDULED");

      // 2. Hindi opening & confirmation
      const startHi = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbHi, tms_api_key: apiKey });
      expect(startHi.status).toBe(200);
      expect(startHi.body.messages[0].text).toContain("नमस्ते");
      const askHi = await request(app)
        .post(`/api/eval/conversations/${startHi.body.conversation_id}/messages`)
        .send({ text: "कल सुबह भेज देना" });
      expect(askHi.status).toBe(200);
      const confHi = await request(app)
        .post(`/api/eval/conversations/${startHi.body.conversation_id}/messages`)
        .send({ text: "हाँ, सही है" });
      expect(confHi.status).toBe(200);
      expect(shipments.get(awbHi)?.shipmentStatus).toBe("REATTEMPT_SCHEDULED");

      // 3. Hinglish (preferred_language null -> neutral opening -> mirrored Hinglish)
      const startHg = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbHing, tms_api_key: apiKey });
      expect(startHg.status).toBe(200);
      const askHg = await request(app)
        .post(`/api/eval/conversations/${startHg.body.conversation_id}/messages`)
        .send({ text: "Kal shaam deliver kar do" });
      expect(askHg.status).toBe(200);
      const confHg = await request(app)
        .post(`/api/eval/conversations/${startHg.body.conversation_id}/messages`)
        .send({ text: "Haan sahi hai" });
      expect(confHg.status).toBe(200);
      expect(shipments.get(awbHing)?.shipmentStatus).toBe("REATTEMPT_SCHEDULED");

      // 4. Tamil COD -> Prepaid conversion (returns payment link, never claims paid)
      const startTa = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbTa, tms_api_key: apiKey });
      expect(startTa.status).toBe(200);
      expect(startTa.body.messages[0].text).toContain("வணக்கம்");
      const askTa = await request(app)
        .post(`/api/eval/conversations/${startTa.body.conversation_id}/messages`)
        .send({ text: "ஆன்லைன் மூலம் பணம் செலுத்துகிறேன்" });
      expect(askTa.status).toBe(200);
      const confTa = await request(app)
        .post(`/api/eval/conversations/${startTa.body.conversation_id}/messages`)
        .send({ text: "ஆம், சரி" });
      expect(confTa.status).toBe(200);
      expect(confTa.body.messages[0].text).toContain(`https://pay.dellivery.example/${awbTa}`);
      expect(confTa.body.messages[0].text).not.toMatch(/payment\s+completed|paid\s+successfully/i);
      expect(shipments.get(awbTa)?.paymentMode).toBe("PREPAID_PENDING");

      // Zero plaintext apiKey or customer phone numbers in DB tenant table or logs
      const tenant = await prisma.tenant.findUniqueOrThrow({
        where: { apiKeyHmac: computeKeyedHmac(apiKey, HMAC_KEY) },
      });
      expect(JSON.stringify(tenant)).not.toContain(apiKey);
      const combinedLogs = logs.join("\n");
      expect(combinedLogs).not.toContain(apiKey);
      expect(combinedLogs).not.toContain("9811112222");
      expect(combinedLogs).not.toContain("Please deliver tomorrow morning");
    }, 15_000);

    it("handles address + landmark + pincode serviceability, STOP opt-out, RTO refusal, abuse closure, and discount no-promise guardrails", async () => {
      const apiKey = trackKey(`eval_key_flows_${crypto.randomUUID()}`);
      const writes: Array<{ path: string; body: Record<string, unknown> | null; idempotencyKey: string | null }> = [];
      const awbAddr = `AWB_AD_${crypto.randomUUID().slice(0, 6)}`;
      const awbStop = `AWB_ST_${crypto.randomUUID().slice(0, 6)}`;
      const awbRto = `AWB_RT_${crypto.randomUUID().slice(0, 6)}`;
      const awbAbuse = `AWB_AB_${crypto.randomUUID().slice(0, 6)}`;

      const shipments = new Map<string, MockShipmentState>([
        [awbAddr, makeShipment(awbAddr, { reasonCode: "ADDRESS_ISSUE", courierRemark: "Missing landmark", phone: "9822221111" })],
        [awbStop, makeShipment(awbStop, { phone: "9822222222" })],
        [awbRto, makeShipment(awbRto, { reasonCode: "CUSTOMER_REFUSED", phone: "9822223333" })],
        [awbAbuse, makeShipment(awbAbuse, { phone: "9822224444" })],
      ]);

      const { app } = createEvalHarness({
        tmsHandler: createStatefulTms(apiKey, shipments, writes),
        extractIntent: (text) => {
          if (text.includes("000000")) {
            return {
              intent: "address_update",
              language: "en",
              line1: "Flat 302 Shanti Apt",
              landmark: "Metro Gate 2",
              city: "Bengaluru",
              pincode: "000000",
            };
          }
          if (text.includes("NO_LANDMARK")) {
            return {
              intent: "address_update",
              language: "en",
              line1: "Flat 302 Shanti Apt",
              city: "Bengaluru",
              pincode: "560038",
            };
          }
          if (text.includes("Metro Gate 2")) {
            return {
              intent: "address_update",
              language: "en",
              line1: "Flat 302 Shanti Apt",
              landmark: "Metro Gate 2",
              city: "Bengaluru",
              pincode: "560038",
            };
          }
          if (text.includes("cancel my order")) {
            return { intent: "rto", language: "en", reason: "Customer refused delivery" };
          }
          if (text.includes("idiots")) {
            return { intent: "close_politely", language: "en" };
          }
          return { intent: "clarification", language: "en", reason: "unclear" };
        },
      });

      // 1. Address update: unserviceable pincode rejected -> missing landmark rejected -> valid address + landmark confirmed
      const startAddr = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbAddr, tms_api_key: apiKey });
      const addrConvId: string = startAddr.body.conversation_id;

      const badPin = await request(app)
        .post(`/api/eval/conversations/${addrConvId}/messages`)
        .send({ text: "Flat 302 Shanti Apt, Metro Gate 2, 000000" });
      expect(badPin.status).toBe(200);
      expect(badPin.body.messages[0].text).toMatch(/not serviceable/i);
      expect(writes).toHaveLength(0);

      const noLandmark = await request(app)
        .post(`/api/eval/conversations/${addrConvId}/messages`)
        .send({ text: "NO_LANDMARK Flat 302 Shanti Apt 560038" });
      expect(noLandmark.status).toBe(200);
      expect(noLandmark.body.messages[0].text).toMatch(/landmark/i);
      expect(writes).toHaveLength(0);

      const validAddr = await request(app)
        .post(`/api/eval/conversations/${addrConvId}/messages`)
        .send({ text: "Flat 302 Shanti Apt, Metro Gate 2, Bengaluru 560038" });
      expect(validAddr.status).toBe(200);
      const confAddr = await request(app)
        .post(`/api/eval/conversations/${addrConvId}/messages`)
        .send({ text: "Yes, correct" });
      expect(confAddr.status).toBe(200);
      expect(shipments.get(awbAddr)?.landmark).toBe("Metro Gate 2");
      expect(writes.some((w) => w.path === `/v1/shipments/${awbAddr}/address`)).toBe(true);

      // 2. STOP opt-out -> calls TMS opt-out, blocks subsequent outbound, blocks duplicate eval start
      const startStop = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbStop, tms_api_key: apiKey });
      const stopConvId: string = startStop.body.conversation_id;
      const stopMsg = await request(app)
        .post(`/api/eval/conversations/${stopConvId}/messages`)
        .send({ text: "STOP" });
      expect(stopMsg.status).toBe(200);
      expect(stopMsg.body.messages).toHaveLength(1);
      expect(shipments.get(awbStop)?.optedOut).toBe(true);

      const afterStop = await request(app)
        .post(`/api/eval/conversations/${stopConvId}/messages`)
        .send({ text: "Hello?" });
      expect(afterStop.status).toBe(200);
      expect(afterStop.body.messages).toEqual([]);

      const restartStop = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbStop, tms_api_key: apiKey });
      expect(restartStop.status).toBe(409);

      // 3. Explicit refusal + confirmation -> RTO writeback
      const startRto = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbRto, tms_api_key: apiKey });
      const rtoConvId: string = startRto.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${rtoConvId}/messages`)
        .send({ text: "Please cancel my order" });
      const confRto = await request(app)
        .post(`/api/eval/conversations/${rtoConvId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(confRto.status).toBe(200);
      expect(shipments.get(awbRto)?.shipmentStatus).toBe("RTO_CONFIRMED");

      // 4. Discount demand -> no promise; abuse -> polite closure without RTO
      const startAbuse = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbAbuse, tms_api_key: apiKey });
      const abuseConvId: string = startAbuse.body.conversation_id;
      const discMsg = await request(app)
        .post(`/api/eval/conversations/${abuseConvId}/messages`)
        .send({ text: "Give me 20% discount or refund" });
      expect(discMsg.status).toBe(200);
      expect(discMsg.body.messages[0].text).not.toMatch(/will give.*discount|approved.*refund/i);

      const abuseMsg = await request(app)
        .post(`/api/eval/conversations/${abuseConvId}/messages`)
        .send({ text: "You idiots stop wasting my time" });
      expect(abuseMsg.status).toBe(200);
      expect(shipments.get(awbAbuse)?.shipmentStatus).toBe("NDR");
    }, 15_000);

    it("waits for delayed TMS write-back to finish and persist before returning Endpoint B, and handles 429, 500, and ambiguous timeout outcomes safely", async () => {
      const apiKey = trackKey(`eval_key_wb_${crypto.randomUUID()}`);
      const apiKey429 = trackKey(`eval_key_429_${crypto.randomUUID()}`);
      const awbSync = `AWB_SY_${crypto.randomUUID().slice(0, 6)}`;
      const awbAmbig = `AWB_AM_${crypto.randomUUID().slice(0, 6)}`;
      const awbRec = `AWB_RC_${crypto.randomUUID().slice(0, 6)}`;
      const awb429 = `AWB_429_${crypto.randomUUID().slice(0, 6)}`;

      const shipments = new Map<string, MockShipmentState>([
        [awbSync, makeShipment(awbSync, { phone: "9833331111" })],
        [awbAmbig, makeShipment(awbAmbig, { phone: "9833332222" })],
        [awbRec, makeShipment(awbRec, { phone: "9833333333" })],
        [awb429, makeShipment(awb429, { phone: "9833334444" })],
      ]);

      let notifyWriteEntered!: () => void;
      const writeEntered = new Promise<void>((r) => {
        notifyWriteEntered = r;
      });
      let releaseWrite!: () => void;
      const writeGate = new Promise<void>((r) => {
        releaseWrite = r;
      });
      let awbRecGetAttempts = 0;

      let rlNowMs = 1_000_000;
      const baseHandler = createStatefulTms(apiKey, shipments, []);
      const { app } = createEvalHarness({
        now: () => new Date("2026-12-24T04:30:00.000Z"),
        rateLimiter: new TmsRateLimiter({
          now: () => rlNowMs,
          sleep: async (ms) => {
            rlNowMs += ms;
          },
        }),
        maxRetries: 1,
        extractIntent: (text) => {
          if (text.includes("tomorrow morning")) {
            return { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" };
          }
          return { intent: "clarification", language: "en", reason: "unclear" };
        },
        tmsHandler: async (req) => {
          if (req.url.pathname === "/v1/ndr" && req.url.searchParams.get("awb") === awb429) {
            return jsonResponse(
              { error: { code: "RATE_LIMITED", message: "Too many requests" } },
              429,
              { "Retry-After": "12" }
            );
          }
          if (req.url.pathname === `/v1/shipments/${awbRec}` && req.method === "GET") {
            awbRecGetAttempts += 1;
            if (awbRecGetAttempts === 2) {
              // Transient 500 on first reconciliation lookup -> recovers on retry
              return jsonResponse({ error: { code: "INTERNAL", message: "Flaky" } }, 500);
            }
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbSync}/reattempt`) {
            notifyWriteEntered();
            await writeGate;
            return baseHandler(req);
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbAmbig}/reattempt`) {
            // Timeout / lost response with NO state update on GET -> must NOT claim success
            const abortErr = new Error("Request aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbRec}/reattempt`) {
            // Lost response AFTER TMS actually committed the reattempt!
            const s = shipments.get(awbRec)!;
            s.shipmentStatus = "REATTEMPT_SCHEDULED";
            s.ndrStatus = "closed";
            s.nextAttempt = { date: "2026-12-25", slot: "morning" };
            return jsonResponse({ error: { code: "INTERNAL", message: "Lost after write" } }, 500);
          }
          return baseHandler(req);
        },
      });

      // 1. 429 Retry-After propagation (uses separate key so it verifies 429 without pausing apiKey's bucket)
      const rateRes = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awb429, tms_api_key: apiKey429 });
      expect(rateRes.status).toBe(429);
      expect(rateRes.headers["retry-after"]).toBe("12");

      // 2. Synchronous wait until delayed TMS write-back commits & DB persists
      const startSync = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbSync, tms_api_key: apiKey });
      const syncConvId: string = startSync.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${syncConvId}/messages`)
        .send({ text: "Please deliver tomorrow morning" });

      let httpFinished = false;
      const confPromise = request(app)
        .post(`/api/eval/conversations/${syncConvId}/messages`)
        .send({ text: "Yes, confirmed" })
        .then((res) => {
          httpFinished = true;
          return res;
        });

      await writeEntered;
      expect(httpFinished).toBe(false);
      const midConv = await prisma.conversation.findUniqueOrThrow({ where: { id: syncConvId } });
      expect(midConv.state).toBe("WRITEBACK_PENDING");

      releaseWrite();
      const confSync = await confPromise;
      expect(confSync.status).toBe(200);
      expect(httpFinished).toBe(true);
      const finalConv = await prisma.conversation.findUniqueOrThrow({ where: { id: syncConvId } });
      expect(finalConv.state).toBe("RESOLVED");
      expect(confSync.body.messages[0].text).toMatch(/scheduled/i);

      // 3. Unresolved ambiguous timeout -> escalates to HANDED_TO_OPS without false success
      const startAmbig = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbAmbig, tms_api_key: apiKey });
      const ambigConvId: string = startAmbig.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${ambigConvId}/messages`)
        .send({ text: "Please deliver tomorrow morning" });
      const confAmbig = await request(app)
        .post(`/api/eval/conversations/${ambigConvId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(confAmbig.status).toBe(200);
      const ambigDb = await prisma.conversation.findUniqueOrThrow({ where: { id: ambigConvId } });
      expect(ambigDb.state).toBe("HANDED_TO_OPS");
      expect(confAmbig.body.messages[0].text).not.toMatch(/has been scheduled/i);

      // 4. Lost 500 AFTER successful write + flaky 500 on reconcile GET -> retries GET, reconciles, resolves!
      const startRec = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbRec, tms_api_key: apiKey });
      const recConvId: string = startRec.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${recConvId}/messages`)
        .send({ text: "Please deliver tomorrow morning" });
      const confRec = await request(app)
        .post(`/api/eval/conversations/${recConvId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(confRec.status).toBe(200);
      const recDb = await prisma.conversation.findUniqueOrThrow({ where: { id: recConvId } });
      expect(recDb.state).toBe("RESOLVED");
      expect(confRec.body.messages[0].text).toMatch(/scheduled/i);
    }, 15_000);

    it("enforces tenant isolation across eval API keys sharing the same AWB and fails closed when vault credentials expire", async () => {
      const keyA = trackKey(`eval_iso_a_${crypto.randomUUID()}`);
      const keyB = trackKey(`eval_iso_b_${crypto.randomUUID()}`);
      const sharedAwb = `AWB_ISO_${crypto.randomUUID().slice(0, 6)}`;

      const shipMapA = new Map([[sharedAwb, makeShipment(sharedAwb, { brand: "BrandA", phone: "9844441111" })]]);
      const shipMapB = new Map([[sharedAwb, makeShipment(sharedAwb, { brand: "BrandB", phone: "9844442222" })]]);
      const handlerA = createStatefulTms(keyA, shipMapA, []);
      const handlerB = createStatefulTms(keyB, shipMapB, []);

      let fakeNowMs = 10_000;
      const vault = new EvalApiKeyVault({
        encryptionKeyHex: ENC_KEY,
        ttlMs: 5_000,
        now: () => fakeNowMs,
      });

      const { app } = createEvalHarness({
        vault,
        tmsHandler: async (req) => {
          if (req.auth === `Bearer ${keyA}`) return handlerA(req);
          if (req.auth === `Bearer ${keyB}`) return handlerB(req);
          return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Bad key" } }, 401);
        },
      });

      const startA = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: sharedAwb, tms_api_key: keyA });
      const startB = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: sharedAwb, tms_api_key: keyB });
      expect(startA.status).toBe(200);
      expect(startB.status).toBe(200);
      expect(startA.body.conversation_id).not.toBe(startB.body.conversation_id);
      expect(startA.body.messages[0].text).toContain("BrandA");
      expect(startB.body.messages[0].text).toContain("BrandB");

      // Vault tenant mismatch must fail closed with 401
      vault.set(startA.body.conversation_id, crypto.randomUUID(), keyB);
      const mismatchRes = await request(app)
        .post(`/api/eval/conversations/${startA.body.conversation_id}/messages`)
        .send({ text: "Hi" });
      expect(mismatchRes.status).toBe(401);

      // Expired vault credentials must fail closed with 401 (never fall back to another tenant)
      fakeNowMs += 10_000;
      const expiredRes = await request(app)
        .post(`/api/eval/conversations/${startB.body.conversation_id}/messages`)
        .send({ text: "Hi" });
      expect(expiredRes.status).toBe(401);
    }, 15_000);

    it("6.2 P1: wires real LlmIntentExtractor + llm/privacy.ts through Endpoint B without leaking address/phone/email/pincode to LLM HTTP", async () => {
      const apiKey = trackKey(`eval_llm_priv_${crypto.randomUUID()}`);
      const awb = `AWB_LLM_${crypto.randomUUID().slice(0, 6)}`;
      const shipments = new Map<string, MockShipmentState>([
        [awb, makeShipment(awb, { reasonCode: "ADDRESS_ISSUE", phone: "9812345678" })],
      ]);
      const writes: Array<{ path: string; body: Record<string, unknown> | null; idempotencyKey: string | null }> = [];
      const capturedLlmPayloads: string[] = [];

      const provider = new OpenAiLlmProvider({
        apiKey: "sk-test-llm-key",
        model: "gpt-4o-mini",
        baseUrl: "https://llm.mock.test/v1",
        timeoutMs: 5_000,
        maxRetries: 0,
        fetchImpl: async (_input, init) => {
          capturedLlmPayloads.push(typeof init?.body === "string" ? init.body : "");
          return jsonResponse({
            model: "gpt-4o-mini",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    language: "en",
                    confidence: 0.96,
                    intent: "address_update",
                    line1: null,
                    landmark: null,
                    city: "Bengaluru",
                    pincode: null,
                    confirmation: "none",
                    needsClarification: false,
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 45 },
          });
        },
      });

      const realExtractor = new LlmIntentExtractor({ provider });
      const { app } = createEvalHarness({
        tmsHandler: createStatefulTms(apiKey, shipments, writes),
        intentExtractor: realExtractor,
      });

      const started = await request(app)
        .post("/api/eval/conversations")
        .send({ awb, tms_api_key: apiKey });
      expect(started.status).toBe(200);
      const convId: string = started.body.conversation_id;

      const askRes = await request(app)
        .post(`/api/eval/conversations/${convId}/messages`)
        .send({
          text: "Update address to Flat 302 Shanti Apt, landmark Metro Gate 2, Bengaluru, pincode 560038. Phone 9812345678 email ravi@example.com",
        });
      expect(askRes.status).toBe(200);
      expect(askRes.body.messages[0].text).toMatch(/confirm|560038/i);
      expect(capturedLlmPayloads).toHaveLength(1);
      const llmBody = capturedLlmPayloads[0] ?? "";
      expect(llmBody).not.toContain("9812345678");
      expect(llmBody).not.toContain("ravi@example.com");
      expect(llmBody).not.toContain("Shanti Apt");
      expect(llmBody).not.toContain("302");
      expect(llmBody).not.toContain("Metro Gate 2");
      expect(llmBody).not.toContain("560038");

      const confirmRes = await request(app)
        .post(`/api/eval/conversations/${convId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(confirmRes.status).toBe(200);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.path).toBe(`/v1/shipments/${awb}/address`);
      expect(writes[0]?.body?.pincode).toBe("560038");
      expect(String(writes[0]?.body?.landmark ?? "")).toContain("Metro Gate 2");
    }, 15_000);

    it("6.2 concurrency & edge cases: concurrent starts/confirmations, prepaid 200 without payment_link, STOP 500/timeout, TMS 422, and 504 timeout", async () => {
      const apiKey = trackKey(`eval_62_edge_${crypto.randomUUID()}`);
      const awbStartConc = `AWB_SC_${crypto.randomUUID().slice(0, 6)}`;
      const awbConfConc = `AWB_CC_${crypto.randomUUID().slice(0, 6)}`;
      const awbPreNoLink = `AWB_PNL_${crypto.randomUUID().slice(0, 6)}`;
      const awbPreRecLink = `AWB_PRL_${crypto.randomUUID().slice(0, 6)}`;
      const awbStop500 = `AWB_S500_${crypto.randomUUID().slice(0, 6)}`;
      const awbStopTo = `AWB_STO_${crypto.randomUUID().slice(0, 6)}`;
      const awb422Sun = `AWB_SUN_${crypto.randomUUID().slice(0, 6)}`;
      const awb422Pin = `AWB_PIN_${crypto.randomUUID().slice(0, 6)}`;
      const awb504 = `AWB_504_${crypto.randomUUID().slice(0, 6)}`;

      const shipments = new Map<string, MockShipmentState>([
        [awbStartConc, makeShipment(awbStartConc, { phone: "9855551101" })],
        [awbConfConc, makeShipment(awbConfConc, { phone: "9855551102" })],
        [awbPreNoLink, makeShipment(awbPreNoLink, { phone: "9855551103" })],
        [awbPreRecLink, makeShipment(awbPreRecLink, { phone: "9855551104" })],
        [awbStop500, makeShipment(awbStop500, { phone: "9855551105" })],
        [awbStopTo, makeShipment(awbStopTo, { phone: "9855551106" })],
        [awb422Sun, makeShipment(awb422Sun, { phone: "9855551107" })],
        [awb422Pin, makeShipment(awb422Pin, { phone: "9855551108" })],
        [awb504, makeShipment(awb504, { phone: "9855551109" })],
      ]);

      const writes: Array<{ path: string; body: Record<string, unknown> | null; idempotencyKey: string | null }> = [];
      const baseHandler = createStatefulTms(apiKey, shipments, writes);
      let notifyConcWrite!: () => void;
      const concWriteEntered = new Promise<void>((r) => {
        notifyConcWrite = r;
      });
      let releaseConcWrite!: () => void;
      const concWriteGate = new Promise<void>((r) => {
        releaseConcWrite = r;
      });
      let release504!: () => void;
      const gate504 = new Promise<void>((r) => {
        release504 = r;
      });

      let rlEdgeMs = 2_000_000;
      const { app } = createEvalHarness({
        now: () => new Date("2026-12-24T04:30:00.000Z"),
        rateLimiter: new TmsRateLimiter({
          now: () => rlEdgeMs,
          sleep: async (ms) => {
            rlEdgeMs += ms;
          },
        }),
        maxRetries: 0,
        requestTimeoutMs: 500,
        extractIntent: (text) => {
          if (text.includes("tomorrow morning")) {
            return { intent: "reattempt", language: "en", dayOffset: 1, slot: "morning" };
          }
          if (text.includes("prepaid")) {
            return { intent: "prepaid", language: "en" };
          }
          if (text.includes("Metro Gate 2")) {
            return {
              intent: "address_update",
              language: "en",
              line1: "Flat 302 Shanti Apt",
              landmark: "Metro Gate 2",
              city: "Bengaluru",
              pincode: "560038",
            };
          }
          return { intent: "clarification", language: "en", reason: "unclear" };
        },
        tmsHandler: async (req) => {
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbConfConc}/reattempt`) {
            notifyConcWrite();
            await concWriteGate;
            return baseHandler(req);
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbPreNoLink}/payment-mode`) {
            // 200 OK omitting payment_link, and GET also omits payment_link
            const s = shipments.get(awbPreNoLink)!;
            s.paymentMode = "PREPAID_PENDING";
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              payment_mode: "PREPAID_PENDING",
              opted_out: false,
            });
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbPreRecLink}/payment-mode`) {
            // 200 OK omitting payment_link, while GET exposes payment_link for reconciliation
            const s = shipments.get(awbPreRecLink)!;
            s.paymentMode = "PREPAID_PENDING";
            s.paymentLink = `https://pay.dellivery.example/${awbPreRecLink}`;
            return jsonResponse({
              awb: s.awb,
              status: s.shipmentStatus,
              payment_mode: "PREPAID_PENDING",
              opted_out: false,
            });
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbStop500}/opt-out`) {
            return jsonResponse({ error: { code: "INTERNAL", message: "Boom" } }, 500);
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awbStopTo}/opt-out`) {
            const abortErr = new Error("Request aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awb422Sun}/reattempt`) {
            return jsonResponse(
              { error: { code: "SUNDAY", message: "No deliveries on Sunday" } },
              422
            );
          }
          if (req.method === "POST" && req.url.pathname === `/v1/shipments/${awb422Pin}/address`) {
            return jsonResponse(
              { error: { code: "NOT_SERVICEABLE", message: "Pincode not serviceable" } },
              422
            );
          }
          if (req.method === "GET" && req.url.pathname === "/v1/ndr" && req.url.searchParams.get("awb") === awb504) {
            await gate504;
            return baseHandler(req);
          }
          return baseHandler(req);
        },
      });

      // 1. Concurrent Endpoint A starts -> identical conversation_id and single DB row
      const [s1, s2] = await Promise.all([
        request(app).post("/api/eval/conversations").send({ awb: awbStartConc, tms_api_key: apiKey }),
        request(app).post("/api/eval/conversations").send({ awb: awbStartConc, tms_api_key: apiKey }),
      ]);
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);
      expect(s1.body.conversation_id).toBe(s2.body.conversation_id);
      const startShip = await prisma.shipment.findFirstOrThrow({
        where: { awb: awbStartConc },
      });
      expect(
        await prisma.conversation.count({ where: { shipmentId: startShip.id } })
      ).toBe(1);

      // 2. Concurrent Endpoint B confirmations -> one 200, one 409, single TMS POST
      const cStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbConfConc, tms_api_key: apiKey });
      const concId: string = cStart.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${concId}/messages`)
        .send({ text: "Deliver tomorrow morning" });

      const pConf1 = request(app)
        .post(`/api/eval/conversations/${concId}/messages`)
        .send({ text: "Yes, confirmed" })
        .then((r) => r);
      await concWriteEntered;
      const pConf2 = await request(app)
        .post(`/api/eval/conversations/${concId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(pConf2.status).toBe(409);
      releaseConcWrite();
      const conf1Res = await pConf1;
      expect(conf1Res.status).toBe(200);
      expect(
        writes.filter((w) => w.path === `/v1/shipments/${awbConfConc}/reattempt`)
      ).toHaveLength(1);

      // 3a. Prepaid 200 without payment_link (GET also lacks link) -> unknown + HANDED_TO_OPS, no empty link prompt
      const pnlStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbPreNoLink, tms_api_key: apiKey });
      const pnlId: string = pnlStart.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${pnlId}/messages`)
        .send({ text: "Convert to prepaid" });
      const pnlConf = await request(app)
        .post(`/api/eval/conversations/${pnlId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(pnlConf.status).toBe(200);
      expect(pnlConf.body.messages[0].text).not.toMatch(/complete payment here:/i);
      const pnlConv = await prisma.conversation.findUniqueOrThrow({ where: { id: pnlId } });
      expect(pnlConv.state).toBe("HANDED_TO_OPS");
      const pnlOp = await prisma.writebackOperation.findFirstOrThrow({
        where: { shipmentId: pnlConv.shipmentId, operationType: "payment_mode" },
      });
      expect(pnlOp.status).toBe("unknown");

      // 3b. Prepaid 200 without payment_link (GET recovers link) -> reconciled confirmed + RESOLVED + link included
      const prlStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awbPreRecLink, tms_api_key: apiKey });
      const prlId: string = prlStart.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${prlId}/messages`)
        .send({ text: "Convert to prepaid" });
      const prlConf = await request(app)
        .post(`/api/eval/conversations/${prlId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(prlConf.status).toBe(200);
      expect(prlConf.body.messages[0].text).toContain(`https://pay.dellivery.example/${awbPreRecLink}`);
      const prlConv = await prisma.conversation.findUniqueOrThrow({ where: { id: prlId } });
      expect(prlConv.state).toBe("RESOLVED");
      const prlOp = await prisma.writebackOperation.findFirstOrThrow({
        where: { shipmentId: prlConv.shipmentId, operationType: "payment_mode" },
      });
      expect(prlOp.status).toBe("confirmed");

      // 4. STOP with TMS opt-out 500 and timeout -> local OptOut persisted, writeback unknown, future messages suppressed
      for (const stopAwb of [awbStop500, awbStopTo]) {
        const stStart = await request(app)
          .post("/api/eval/conversations")
          .send({ awb: stopAwb, tms_api_key: apiKey });
        const stId: string = stStart.body.conversation_id;
        const stRes = await request(app)
          .post(`/api/eval/conversations/${stId}/messages`)
          .send({ text: "STOP" });
        expect(stRes.status).toBe(200);
        const stConv = await prisma.conversation.findUniqueOrThrow({ where: { id: stId } });
        expect(stConv.state).toBe("OPTED_OUT");
        const stOp = await prisma.writebackOperation.findFirstOrThrow({
          where: { shipmentId: stConv.shipmentId, operationType: "opt_out" },
        });
        expect(stOp.status).toBe("unknown");
        const follow = await request(app)
          .post(`/api/eval/conversations/${stId}/messages`)
          .send({ text: "Hello?" });
        expect(follow.status).toBe(200);
        expect(follow.body.messages).toEqual([]);
      }

      // 5. TMS 422 on SUNDAY and NOT_SERVICEABLE -> writeback failed, COLLECTING_DETAILS (not RESOLVED)
      const sunStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awb422Sun, tms_api_key: apiKey });
      const sunId: string = sunStart.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${sunId}/messages`)
        .send({ text: "Deliver tomorrow morning" });
      const sunConf = await request(app)
        .post(`/api/eval/conversations/${sunId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(sunConf.status).toBe(200);
      const sunConv = await prisma.conversation.findUniqueOrThrow({ where: { id: sunId } });
      expect(sunConv.state).toBe("COLLECTING_DETAILS");
      expect(sunConf.body.messages[0].text).not.toMatch(/has been scheduled/i);
      const sunOp = await prisma.writebackOperation.findFirstOrThrow({
        where: { shipmentId: sunConv.shipmentId, operationType: "reattempt" },
      });
      expect(sunOp.status).toBe("failed");

      const pinStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awb422Pin, tms_api_key: apiKey });
      const pinId: string = pinStart.body.conversation_id;
      await request(app)
        .post(`/api/eval/conversations/${pinId}/messages`)
        .send({ text: "Flat 302 Shanti Apt, Metro Gate 2, Bengaluru 560038" });
      const pinConf = await request(app)
        .post(`/api/eval/conversations/${pinId}/messages`)
        .send({ text: "Yes, confirmed" });
      expect(pinConf.status).toBe(200);
      const pinConv = await prisma.conversation.findUniqueOrThrow({ where: { id: pinId } });
      expect(pinConv.state).toBe("COLLECTING_DETAILS");
      expect(pinConf.body.messages[0].text).not.toMatch(/saved in our system/i);
      const pinOp = await prisma.writebackOperation.findFirstOrThrow({
        where: { shipmentId: pinConv.shipmentId, operationType: "address_update" },
      });
      expect(pinOp.status).toBe("failed");

      // 6. Evaluator 504 timeout behavior
      const res504 = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: awb504, tms_api_key: apiKey });
      release504();
      expect(res504.status).toBe(504);
      expect(res504.body.error.code).toBe("REQUEST_TIMEOUT");
      // Brief settle so released background call finishes cleanly before afterAll disconnects
      await new Promise((r) => setTimeout(r, 150));
    }, 20_000);
  }
);
