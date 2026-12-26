import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { parseEnv } from "../src/config/env.js";
import { OPS_SESSION_COOKIE_NAME } from "../src/middleware/opsAuth.js";
import type { EvalConversationService } from "../src/services/evalConversationService.js";
import type { OpsService } from "../src/services/opsService.js";
import { TmsClient } from "../src/tms/client.js";

const TENANT_ID = "11111111-1111-4111-8111-111111111111";
const CONV_ID = "22222222-2222-4222-8222-222222222222";
const OPS_TOKEN = "ops_server_bearer_token_abcdef123456";
const DEMO_PASSCODE = "ops-console-pass-9876";
const SESSION_SECRET = crypto.randomBytes(32).toString("hex");
const PII_ENC_KEY = crypto.randomBytes(32).toString("hex");
const PII_HMAC_KEY = crypto.randomBytes(32).toString("hex");
const TMS_KEY = "tms_server_secret_key_for_bff_test";

function makeProdEnv(overrides: Record<string, string | undefined> = {}) {
  return parseEnv({
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://reloop:reloop@localhost:5432/reloop_test",
    TMS_API_KEY: TMS_KEY,
    ENABLE_EVAL_ROUTES: "true",
    ENABLE_DEMO_BFF: "true",
    ENABLE_OPS_ROUTES: "true",
    OPS_API_TOKEN: OPS_TOKEN,
    DEMO_OPS_PASSCODE: DEMO_PASSCODE,
    OPS_SESSION_SECRET: SESSION_SECRET,
    PII_ENCRYPTION_KEY: PII_ENC_KEY,
    PII_HMAC_KEY: PII_HMAC_KEY,
    OPS_TENANT_ID: TENANT_ID,
    OPS_OPERATOR_ID: "ops-prod-lead",
    APP_ORIGIN: "https://reloop.example.com",
    LLM_PROVIDER: "none",
    ...overrides,
  });
}

function makeStubServices() {
  const startEvalConversation = vi.fn(async () => ({
    conversationId: CONV_ID,
    messages: [{ text: "Hi! Please pick a slot." }],
    reusedExisting: false,
  }));
  const sendEvalMessage = vi.fn(async () => ({
    messages: [{ text: "Confirmed reply." }],
    deduplicated: false,
  }));
  const evalService = {
    startEvalConversation,
    sendEvalMessage,
  } as unknown as EvalConversationService;

  const opsService = {
    getMetrics: vi.fn(async () => ({
      totalNdrShipments: 1,
      contactedConversations: 1,
      contactedShipments: 1,
      resolvedConversations: 0,
      confirmedRescuedShipments: 0,
      rescueRatePct: 0,
      avgResolutionMinutes: null,
      medianResolutionMinutes: null,
      pendingCases: 1,
      escalatedCases: 0,
      breakdown: {
        humanTakeover: 0,
        handedToOps: 0,
        optedOut: 0,
        closedPolitely: 0,
        awaitingConfirmation: 0,
        writebacksConfirmed: 0,
        writebacksUnknown: 0,
        writebacksFailed: 0,
        writebacksPending: 0,
      },
      definitions: {
        contacted: "c",
        rescued: "r",
        rescueRate: "rr",
        resolutionTime: "rt",
        pending: "p",
        escalated: "e",
      },
    })),
    listShipments: vi.fn(async () => ({
      items: [],
      pagination: { page: 1, perPage: 25, total: 0, totalPages: 1 },
    })),
    getConversationDetail: vi.fn(async () => ({})),
    takeoverConversation: vi.fn(async (params: { tenantId: string; conversationId: string; operatorId: string }) => ({
      conversation: {
        id: params.conversationId,
        shipmentId: "s1",
        state: "HUMAN_TAKEOVER",
        takenOverBy: params.operatorId,
        humanTakeoverAt: new Date().toISOString(),
        resolvedAt: new Date().toISOString(),
        version: 2,
        updatedAt: new Date().toISOString(),
      },
    })),
  } as unknown as OpsService;

  const tmsClient = new TmsClient({
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes("/v1/ndr?status=open")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                ndr_id: "NDR1",
                awb: "DLV_BFF_1",
                brand: "Snitch",
                reason_code: "CUSTOMER_NOT_REACHABLE",
                attempt_no: 1,
                attempted_at: "2026-12-25T10:00:00.000Z",
                payment_mode: "COD",
                cod_amount: 599,
                customer: { name: "SECRET_NAME", phone: "9876543210", preferred_language: "en" },
                address: { line1: "SECRET_STREET", landmark: "SECRET_LANDMARK", city: "Bengaluru", pincode: "560038" },
              },
            ],
            page: 1,
            per_page: 20,
            total: 1,
            next_page: null,
          }),
          { status: 200 }
        );
      }
      if (url.includes("/v1/shipments/DLV_BFF_1")) {
        return new Response(
          JSON.stringify({
            awb: "DLV_BFF_1",
            brand: "Snitch",
            status: "NDR",
            payment_mode: "COD",
            cod_amount: 599,
            address: { line1: "SECRET_STREET", landmark: "SECRET_LANDMARK", city: "Bengaluru", pincode: "560038" },
            next_attempt: null,
            opted_out: false,
            timeline: [
              { at: "2026-12-25T10:00:00.000Z", event: "ADDRESS_UPDATED", detail: "SECRET_STREET_IN_TIMELINE" },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ data: [], page: 1, per_page: 50, total: 0, next_page: null }),
        { status: 200 }
      );
    },
  });

  return { evalService, opsService, tmsClient, startEvalConversation, sendEvalMessage };
}

describe("Production Express BFF, Cookie Auth, Origin Guard, and Rate Limits", () => {
  it("requires OPS_SESSION_SECRET in production when ENABLE_OPS_ROUTES=true", () => {
    expect(() => makeProdEnv({ OPS_SESSION_SECRET: undefined })).toThrow(
      /OPS_SESSION_SECRET/
    );
  });

  it("authenticates ops console with separate DEMO_OPS_PASSCODE, sets HttpOnly Secure cookie, preserves Bearer auth, and enforces Origin validation", async () => {
    const stubs = makeStubServices();
    const app = createApp({
      env: makeProdEnv(),
      evalService: stubs.evalService,
      opsService: stubs.opsService,
      tmsClient: stubs.tmsClient,
    });

    // Security headers present
    const health = await request(app).get("/health");
    expect(health.headers["x-content-type-options"]).toBe("nosniff");
    expect(health.headers["x-frame-options"]).toBe("DENY");
    expect(health.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");

    // Cross-origin login rejected even with spoofed X-Forwarded-Host header
    const badOriginLogin = await request(app)
      .post("/api/ops/auth/login")
      .set("Origin", "https://evil.example")
      .set("X-Forwarded-Host", "evil.example")
      .set("X-Forwarded-Proto", "https")
      .send({ passcode: DEMO_PASSCODE });
    expect(badOriginLogin.status).toBe(403);
    expect(badOriginLogin.body.error.code).toBe("FORBIDDEN_ORIGIN");

    // OPS_API_TOKEN is NOT accepted as browser login passcode when DEMO_OPS_PASSCODE is set
    const tokenAsPass = await request(app)
      .post("/api/ops/auth/login")
      .set("Origin", "https://reloop.example.com")
      .send({ passcode: OPS_TOKEN });
    expect(tokenAsPass.status).toBe(401);

    // Valid passcode sets HttpOnly, SameSite=Lax, Secure cookie
    const loginRes = await request(app)
      .post("/api/ops/auth/login")
      .set("Origin", "https://reloop.example.com")
      .send({ passcode: DEMO_PASSCODE });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body).toEqual({ authenticated: true, operatorId: "ops-prod-lead" });
    const rawCookie = loginRes.headers["set-cookie"]?.[0] ?? "";
    expect(rawCookie).toContain(`${OPS_SESSION_COOKIE_NAME}=`);
    expect(rawCookie).toContain("HttpOnly");
    expect(rawCookie).toContain("SameSite=Lax");
    expect(rawCookie).toContain("Secure");
    const cookiePair = rawCookie.split(";")[0]!;

    // Cookie unlocks /auth/me, /metrics, and same-origin takeover
    const meRes = await request(app).get("/api/ops/auth/me").set("Cookie", cookiePair);
    expect(meRes.body).toEqual({ authenticated: true, operatorId: "ops-prod-lead" });

    const metricsCookie = await request(app).get("/api/ops/metrics").set("Cookie", cookiePair);
    expect(metricsCookie.status).toBe(200);

    // Cross-origin cookie takeover rejected with 403
    const csrfTakeover = await request(app)
      .post(`/api/ops/conversations/${CONV_ID}/takeover`)
      .set("Cookie", cookiePair)
      .set("Origin", "https://evil.example")
      .send({});
    expect(csrfTakeover.status).toBe(403);

    // Same-origin cookie takeover succeeds with server-derived operatorId
    const okTakeover = await request(app)
      .post(`/api/ops/conversations/${CONV_ID}/takeover`)
      .set("Cookie", cookiePair)
      .set("Origin", "https://reloop.example.com")
      .send({ operatorId: "spoofed" });
    expect(okTakeover.status).toBe(200);
    expect(okTakeover.body.conversation.takenOverBy).toBe("ops-prod-lead");

    // Tampered cookie rejected
    const tampered = await request(app)
      .get("/api/ops/metrics")
      .set("Cookie", `${cookiePair}tampered`);
    expect(tampered.status).toBe(401);

    // Bearer OPS_API_TOKEN still works for internal scripts
    const bearerMetrics = await request(app)
      .get("/api/ops/metrics")
      .set("Authorization", `Bearer ${OPS_TOKEN}`);
    expect(bearerMetrics.status).toBe(200);

    // Logout clears cookie
    const logoutRes = await request(app)
      .post("/api/ops/auth/logout")
      .set("Origin", "https://reloop.example.com")
      .send({});
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers["set-cookie"]?.[0]).toContain("Max-Age=0");
  });

  it("serves sanitized demo BFF endpoints, keeps TMS_API_KEY server-side, rate-limits starts/login, and preserves /api/eval/*", async () => {
    const tmpStatic = fs.mkdtempSync(path.join(os.tmpdir(), "reloop-spa-"));
    fs.writeFileSync(path.join(tmpStatic, "index.html"), "<!doctype html><title>Reloop SPA</title>");

    try {
      const stubs = makeStubServices();
      const app = createApp({
        env: makeProdEnv({ STATIC_DIR: tmpStatic }),
        evalService: stubs.evalService,
        opsService: stubs.opsService,
        tmsClient: stubs.tmsClient,
      });

      // Sanitized shipment list omits PII and street address
      const listRes = await request(app).get("/api/demo/shipments");
      expect(listRes.status).toBe(200);
      const listText = JSON.stringify(listRes.body);
      expect(listText).not.toContain("SECRET_NAME");
      expect(listText).not.toContain("9876543210");
      expect(listText).not.toContain("SECRET_STREET");
      expect(listText).not.toContain("SECRET_LANDMARK");
      expect(listText).not.toContain(TMS_KEY);

      // Sanitized shipment detail redacts ADDRESS_UPDATED street detail
      const shipRes = await request(app).get("/api/demo/shipments/DLV_BFF_1");
      expect(shipRes.status).toBe(200);
      expect(JSON.stringify(shipRes.body)).not.toContain("SECRET_STREET_IN_TIMELINE");

      // Cross-origin demo POST rejected
      const badDemoOrigin = await request(app)
        .post("/api/demo/conversations")
        .set("Origin", "https://evil.example")
        .send({ awb: "DLV_BFF_1" });
      expect(badDemoOrigin.status).toBe(403);

      // Demo start injects server-side TMS_API_KEY without exposing it
      const demoStart = await request(app)
        .post("/api/demo/conversations")
        .set("Origin", "https://reloop.example.com")
        .send({ awb: "DLV_BFF_1" });
      expect(demoStart.status).toBe(200);
      expect(demoStart.body).toEqual({
        conversation_id: CONV_ID,
        messages: [{ text: "Hi! Please pick a slot." }],
      });
      expect(stubs.startEvalConversation).toHaveBeenCalledWith(
        expect.objectContaining({ awb: "DLV_BFF_1", tmsApiKey: TMS_KEY })
      );

      // Demo message endpoint forwards Idempotency-Key
      const demoMsg = await request(app)
        .post(`/api/demo/conversations/${CONV_ID}/messages`)
        .set("Origin", "https://reloop.example.com")
        .set("Idempotency-Key", "demo-key-1")
        .send({ text: "Tomorrow morning" });
      expect(demoMsg.status).toBe(200);
      expect(stubs.sendEvalMessage).toHaveBeenCalledWith(
        expect.objectContaining({ conversationId: CONV_ID, inboundMessageId: "demo-key-1" })
      );

      // Evaluator endpoint stays exact and untouched
      const evalStart = await request(app)
        .post("/api/eval/conversations")
        .send({ awb: "DLV_EVAL_1", tms_api_key: "eval_caller_key" });
      expect(evalStart.status).toBe(200);
      expect(stubs.startEvalConversation).toHaveBeenLastCalledWith(
        expect.objectContaining({ awb: "DLV_EVAL_1", tmsApiKey: "eval_caller_key" })
      );

      // Rate limit triggers on demo starts (>10/min/IP)
      let hit429 = false;
      for (let i = 0; i < 12; i += 1) {
        const r = await request(app)
          .post("/api/demo/conversations")
          .set("Origin", "https://reloop.example.com")
          .send({ awb: "DLV_BFF_1" });
        if (r.status === 429) {
          hit429 = true;
          expect(r.headers["retry-after"]).toBeTruthy();
          break;
        }
      }
      expect(hit429).toBe(true);

      // Rate limit triggers on ops login (>10 / 15m / IP)
      let login429 = false;
      for (let i = 0; i < 12; i += 1) {
        const r = await request(app)
          .post("/api/ops/auth/login")
          .set("Origin", "https://reloop.example.com")
          .send({ passcode: "wrong" });
        if (r.status === 429) {
          login429 = true;
          expect(r.headers["retry-after"]).toBeTruthy();
          break;
        }
      }
      expect(login429).toBe(true);

      // SPA fallback serves index.html, unknown /api/* returns JSON 404
      const spaRes = await request(app).get("/ops");
      expect(spaRes.status).toBe(200);
      expect(spaRes.text).toContain("Reloop SPA");

      const api404 = await request(app).get("/api/does-not-exist");
      expect(api404.status).toBe(404);
      expect(api404.body.error.code).toBe("NOT_FOUND");
      expect(api404.headers["content-security-policy"]).toContain("script-src 'self'");
      expect(api404.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(api404.headers["strict-transport-security"]).toBeUndefined();

      const httpsRes = await request(app)
        .get("/api/does-not-exist")
        .set("X-Forwarded-Proto", "https");
      expect(httpsRes.headers["strict-transport-security"]).toBe(
        "max-age=31536000; includeSubDomains"
      );
    } finally {
      fs.rmSync(tmpStatic, { recursive: true, force: true });
    }
  });
});
