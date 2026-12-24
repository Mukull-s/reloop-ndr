import { describe, expect, it, vi } from "vitest";
import { TmsClient } from "../src/tms/client.js";
import { TmsError } from "../src/tms/errors.js";
import { TmsRateLimiter } from "../src/tms/rateLimiter.js";
import { createLogger } from "../src/utils/logger.js";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeNdrItem(index: number, includeStatus = false) {
  return {
    ndr_id: `NDRTEST${String(index).padStart(5, "0")}`,
    awb: `DLVTEST${String(index).padStart(6, "0")}`,
    brand: "TestBrand",
    reason_code: "CUSTOMER_NOT_REACHABLE",
    courier_remark: "Phone switched off",
    attempt_no: 1,
    attempted_at: "2026-12-24T05:00:00.000Z",
    payment_mode: "COD",
    cod_amount: 499,
    customer: {
      name: "Test User",
      phone: "9000000001",
      preferred_language: null,
    },
    address: {
      line1: "10, Test Road",
      city: "Bengaluru",
      pincode: "560038",
    },
    items: [{ sku: "SKU1", name: "Item", qty: 1 }],
    ...(includeStatus ? { status: "open" } : {}),
  };
}

function makeShipment(awb: string) {
  return {
    awb,
    brand: "TestBrand",
    status: "NDR",
    payment_mode: "COD",
    cod_amount: 499,
    address: { line1: "10, Test Road", city: "Bengaluru", pincode: "560038" },
    next_attempt: null,
    opted_out: false,
    timeline: [
      { at: "2026-12-24T05:00:00.000Z", event: "DELIVERY_FAILED", detail: "CUSTOMER_NOT_REACHABLE" },
    ],
  };
}

describe("TmsClient", () => {
  it("sends Bearer auth header, calls exact read paths, and validates pincode deliverability", async () => {
    const calls: { url: string; auth: string | null; method: string }[] = [];
    const logs: string[] = [];

    const client = new TmsClient({
      baseUrl: "https://tms.example.test",
      logger: createLogger("debug", (l) => logs.push(l)),
      sleep: async () => undefined,
      fetchImpl: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({ url, auth: headers.get("authorization"), method: init?.method ?? "GET" });

        if (url.endsWith("/v1/ndr?awb=DLVTEST000001")) {
          return jsonResponse({ data: [makeNdrItem(1, true)], page: 1, per_page: 1, total: 1, next_page: null });
        }
        if (url.endsWith("/v1/shipments/DLVTEST000001")) {
          return jsonResponse(makeShipment("DLVTEST000001"));
        }
        if (url.endsWith("/v1/pincodes/000000")) {
          return jsonResponse({ pincode: "000000", valid: true, serviceable: false });
        }
        if (url.endsWith("/v1/pincodes/560038")) {
          return jsonResponse({ pincode: "560038", valid: true, serviceable: true });
        }
        return jsonResponse({ error: { code: "NOT_FOUND", message: "No such route" } }, 404);
      },
    });

    const ndr = await client.getNdrByAwb({ apiKey: "tms_secret_abc", awb: "DLVTEST000001" });
    expect(ndr?.status).toBe("open");

    const shipment = await client.getShipment({ apiKey: "tms_secret_abc", awb: "DLVTEST000001" });
    expect(shipment.awb).toBe("DLVTEST000001");

    const unserviceable = await client.checkPincode({ apiKey: "tms_secret_abc", pincode: "000000" });
    expect(unserviceable.valid).toBe(true);
    expect(unserviceable.serviceable).toBe(false);
    expect(unserviceable.isDeliverable).toBe(false);

    const serviceable = await client.checkPincode({ apiKey: "tms_secret_abc", pincode: "560038" });
    expect(serviceable.isDeliverable).toBe(true);

    expect(calls.every((c) => c.auth === "Bearer tms_secret_abc")).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      "https://tms.example.test/v1/ndr?awb=DLVTEST000001",
      "https://tms.example.test/v1/shipments/DLVTEST000001",
      "https://tms.example.test/v1/pincodes/000000",
      "https://tms.example.test/v1/pincodes/560038",
    ]);
    expect(logs.join("\n")).not.toContain("tms_secret_abc");
  });

  it("paginates NDR events starting at page 1, handles empty pages, and prevents pagination loops", async () => {
    const client = new TmsClient({
      sleep: async () => undefined,
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        const page = Number(url.searchParams.get("page"));
        expect(url.searchParams.get("per_page")).toBe("50");

        if (page === 1) {
          return jsonResponse({ data: [makeNdrItem(1)], page: 1, per_page: 50, total: 2, next_page: 2 });
        }
        return jsonResponse({ data: [makeNdrItem(2)], page: 2, per_page: 50, total: 2, next_page: null });
      },
    });

    const all = await client.listAllNdrs({ apiKey: "key_1", status: "open" });
    expect(all).toHaveLength(2);
    expect(all[0]?.status).toBeUndefined();

    const emptyClient = new TmsClient({
      sleep: async () => undefined,
      fetchImpl: async () =>
        jsonResponse({ data: [], page: 1, per_page: 50, total: 0, next_page: null }),
    });
    expect(await emptyClient.listAllNdrs({ apiKey: "key_1", status: "closed" })).toEqual([]);

    const loopingClient = new TmsClient({
      sleep: async () => undefined,
      fetchImpl: async () =>
        jsonResponse({ data: [makeNdrItem(1)], page: 1, per_page: 50, total: 2, next_page: 1 }),
    });
    await expect(loopingClient.listAllNdrs({ apiKey: "key_1" })).rejects.toMatchObject({
      kind: "invalid_response",
    });
  });

  it("rejects invalid response schemas cleanly", async () => {
    const client = new TmsClient({
      sleep: async () => undefined,
      fetchImpl: async () => jsonResponse({ invalid: "shape" }, 200),
    });

    await expect(client.getShipment({ apiKey: "key_1", awb: "DLV1" })).rejects.toMatchObject({
      kind: "invalid_response",
    });
  });

  it("does not retry 401 or 404 responses", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("AUTH")) {
        return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Bad key" } }, 401);
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "No such shipment" } }, 404);
    });

    const client = new TmsClient({ fetchImpl: fetchMock, sleep: async () => undefined });

    await expect(client.getShipment({ apiKey: "bad", awb: "AUTH" })).rejects.toMatchObject({
      kind: "auth",
      statusCode: 401,
    });
    await expect(client.getShipment({ apiKey: "good", awb: "MISS" })).rejects.toMatchObject({
      kind: "not_found",
      statusCode: 404,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries 500 responses on GET up to 3 retries with backoff and jitter", async () => {
    const sleeps: number[] = [];
    let attempt = 0;

    const client = new TmsClient({
      baseBackoffMs: 100,
      maxBackoffMs: 1000,
      random: () => 0.5,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt <= 3) {
          return jsonResponse({ error: { code: "INTERNAL", message: "Upstream timeout" } }, 500);
        }
        return jsonResponse(makeShipment("DLVTEST000001"), 200);
      },
    });

    const shipment = await client.getShipment({ apiKey: "key_1", awb: "DLVTEST000001" });
    expect(shipment.awb).toBe("DLVTEST000001");
    expect(attempt).toBe(4);
    expect(sleeps).toHaveLength(3);
  });

  it("honors Retry-After on HTTP 429 via the shared per-key rate limiter", async () => {
    let nowMs = 5_000_000;
    const limiterSleeps: number[] = [];
    const rateLimiter = new TmsRateLimiter({
      now: () => nowMs,
      sleep: async (ms) => {
        limiterSleeps.push(ms);
        nowMs += ms;
      },
    });

    let calls = 0;
    const client = new TmsClient({
      rateLimiter,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return jsonResponse(
            { error: { code: "RATE_LIMITED", message: "Too many requests" } },
            429,
            { "retry-after": "7" }
          );
        }
        return jsonResponse({ pincode: "560038", valid: true, serviceable: true }, 200);
      },
    });

    const pin = await client.checkPincode({ apiKey: "key_429", pincode: "560038" });
    expect(pin.isDeliverable).toBe(true);
    expect(calls).toBe(2);
    expect(limiterSleeps).toContain(7_000);
  });

  it("retries timeouts on GET but never blindly retries POST writes on timeout or 500", async () => {
    let getCalls = 0;
    const getClient = new TmsClient({
      timeoutMs: 15,
      sleep: async () => undefined,
      fetchImpl: async (_input, init) => {
        getCalls += 1;
        if (getCalls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return jsonResponse({ pincode: "560038", valid: true, serviceable: true });
      },
    });

    const pin = await getClient.checkPincode({ apiKey: "k1", pincode: "560038" });
    expect(pin.isDeliverable).toBe(true);
    expect(getCalls).toBe(2);

    const postTimeoutMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const writeTimeoutClient = new TmsClient({ timeoutMs: 15, fetchImpl: postTimeoutMock });
    let caught: unknown;
    try {
      await writeTimeoutClient.postReattempt({
        apiKey: "k1",
        awb: "DLV1",
        idempotencyKey: "11111111-1111-4111-8111-111111111111",
        payload: { date: "2026-12-26", slot: "morning", note: "Customer confirmed" },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TmsError);
    expect((caught as TmsError).ambiguousOutcome).toBe(true);
    expect((caught as TmsError).kind).toBe("timeout");
    expect(postTimeoutMock).toHaveBeenCalledTimes(1);

    const post500Mock = vi.fn(async () =>
      jsonResponse({ error: { code: "INTERNAL", message: "Upstream timeout" } }, 500)
    );
    const write500Client = new TmsClient({ fetchImpl: post500Mock });
    await expect(
      write500Client.postOptOut({
        apiKey: "k1",
        awb: "DLV1",
        idempotencyKey: "22222222-2222-4222-8222-222222222222",
        payload: {},
      })
    ).rejects.toMatchObject({ kind: "server", ambiguousOutcome: true });
    expect(post500Mock).toHaveBeenCalledTimes(1);
  });

  it("sends Idempotency-Key and documented paths on all 5 POST write endpoints", async () => {
    const sent: { path: string; key: string | null; body: unknown }[] = [];

    const client = new TmsClient({
      baseUrl: "https://tms.example.test",
      fetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        sent.push({
          path: new URL(String(input)).pathname,
          key: headers.get("idempotency-key"),
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return jsonResponse({ accepted: true, payment_link: "https://pay.test/123" }, 200);
      },
    });

    const key = "33333333-3333-4333-8333-333333333333";
    await client.postReattempt({
      apiKey: "k1",
      awb: "DLV1",
      idempotencyKey: key,
      payload: { date: "2026-12-26", slot: "evening", note: "note" },
    });
    await client.postAddress({
      apiKey: "k1",
      awb: "DLV1",
      idempotencyKey: key,
      payload: { line1: "Flat 302", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    });
    const payRes = await client.postPaymentMode({
      apiKey: "k1",
      awb: "DLV1",
      idempotencyKey: key,
      payload: { mode: "prepaid" },
    });
    await client.postRto({
      apiKey: "k1",
      awb: "DLV1",
      idempotencyKey: key,
      payload: { reason: "Customer refused" },
    });
    await client.postOptOut({
      apiKey: "k1",
      awb: "DLV1",
      idempotencyKey: key,
      payload: {},
    });

    expect(payRes.statusCode).toBe(200);
    expect(payRes.externalRef).toMatchObject({ payment_link: "https://pay.test/123" });
    expect(sent.map((s) => s.path)).toEqual([
      "/v1/shipments/DLV1/reattempt",
      "/v1/shipments/DLV1/address",
      "/v1/shipments/DLV1/payment-mode",
      "/v1/shipments/DLV1/rto",
      "/v1/shipments/DLV1/opt-out",
    ]);
    expect(sent.every((s) => s.key === key)).toBe(true);
  });
});
