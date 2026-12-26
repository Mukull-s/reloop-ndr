import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Reloop Customer Chat UI", () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.setItem("reloop.guide.v1.customer", "done");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts a conversation without sending tms_api_key from the browser and renders multilingual replies verbatim", async () => {
    const startBodies: unknown[] = [];
    const msgHeaders: Array<string | null> = [];
    let callIdx = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/health") return jsonResponse({ ok: true });
      if (url === "/ready") return jsonResponse({ ok: true, status: "ready" });
      if (url.startsWith("/api/demo/shipments?")) {
        return jsonResponse({ items: [] });
      }
      if (url === "/api/demo/shipments") {
        return jsonResponse({
          items: [
            {
              awb: "DLVED01100050",
              brand: "Wakefit",
              reasonCode: "CUSTOMER_NOT_REACHABLE",
              ndrStatus: "open",
              status: "NDR",
              paymentMode: "COD",
              codAmount: 799,
              city: "Bengaluru",
              pincode: "560038",
              preferredLanguage: "hi",
              attemptNo: 1,
              optedOut: false,
              nextAttempt: null,
              paymentLink: null,
              timeline: [],
            },
          ],
        });
      }
      if (url === "/api/demo/conversations" && init?.method === "POST") {
        startBodies.push(JSON.parse(String(init.body)));
        return jsonResponse({
          conversation_id: "11111111-1111-4111-8111-111111111111",
          messages: [
            {
              text: "नमस्ते! आपका Wakefit ऑर्डर डिलीवरी के लिए संपर्क न हो पाने के कारण रुका है।",
            },
          ],
        });
      }
      if (url.endsWith("/messages") && init?.method === "POST") {
        callIdx += 1;
        const headers = new Headers(init.headers);
        msgHeaders.push(headers.get("Idempotency-Key"));
        if (callIdx === 1) {
          return jsonResponse({
            messages: [
              {
                text: 'Please confirm: would you like us to switch this COD order to prepaid? Reply "Yes, correct" to confirm.',
              },
            ],
          });
        }
        return jsonResponse({
          messages: [
            {
              text: "Your prepaid payment link has been generated (payment is pending until completed). Please complete payment here: https://pay.dellivery.example/DLVED01100050",
            },
          ],
        });
      }
      if (url.includes("/api/demo/shipments/DLVED01100050")) {
        return jsonResponse({
          awb: "DLVED01100050",
          brand: "Wakefit",
          reasonCode: "CUSTOMER_NOT_REACHABLE",
          ndrStatus: "open",
          status: "NDR",
          paymentMode: callIdx >= 2 ? "PREPAID_PENDING" : "COD",
          codAmount: 799,
          city: "Bengaluru",
          pincode: "560038",
          preferredLanguage: "hi",
          attemptNo: 1,
          optedOut: false,
          nextAttempt: null,
          paymentLink:
            callIdx >= 2
              ? "https://pay.dellivery.example/DLVED01100050"
              : null,
          timeline: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const user = userEvent.setup();
    render(<App />);

    const row = await screen.findByRole("button", { name: /Wakefit/i });
    await user.click(row);

    expect(
      await screen.findByText(/नमस्ते! आपका Wakefit ऑर्डर/)
    ).toBeInTheDocument();
    expect(startBodies[0]).toEqual({ awb: "DLVED01100050" });
    expect(startBodies[0]).not.toHaveProperty("tms_api_key");

    const input = screen.getByLabelText("Type your message");
    await user.type(input, "I want to pay online{Enter}");

    const awaitingNodes = await screen.findAllByText(/Awaiting confirmation/i);
    expect(awaitingNodes.length).toBeGreaterThanOrEqual(1);
    await user.click(screen.getByRole("button", { name: /Yes, confirm/i }));

    expect(
      await screen.findByText(/Payment pending until completed/i)
    ).toBeInTheDocument();
    const link = screen.getByRole("link", {
      name: /pay\.dellivery\.example\/DLVED01100050/i,
    });
    expect(link).toHaveAttribute(
      "href",
      "https://pay.dellivery.example/DLVED01100050"
    );
    expect(msgHeaders[0]).toBeTruthy();
    expect(msgHeaders[1]).toBeTruthy();
    expect(msgHeaders[0]).not.toBe(msgHeaders[1]);
  });

  it("reuses the exact Idempotency-Key when retrying an uncertain 504 send and locks composer on STOP", async () => {
    const keys: Array<string | null> = [];
    let attempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/health" || url === "/ready") return jsonResponse({ ok: true });
      if (url === "/api/demo/shipments") return jsonResponse({ items: [] });
      if (url === "/api/demo/conversations" && init?.method === "POST") {
        return jsonResponse({
          conversation_id: "22222222-2222-4222-8222-222222222222",
          messages: [{ text: "Hi! How can we help with your shipment?" }],
        });
      }
      if (url.endsWith("/messages") && init?.method === "POST") {
        attempt += 1;
        keys.push(new Headers(init.headers).get("Idempotency-Key"));
        if (attempt === 1) {
          return jsonResponse(
            { error: { code: "REQUEST_TIMEOUT", message: "Evaluation request timed out" } },
            504
          );
        }
        return jsonResponse({
          messages: [
            {
              text: "You have been opted out. We will not send any further automated messages.",
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByLabelText("Shipment AWB number"), "DLVT99");
    await user.click(screen.getByRole("button", { name: /Start chat/i }));

    await screen.findByText(/Hi! How can we help/i);
    await user.click(screen.getByRole("button", { name: /^STOP$/i }));

    expect(
      await screen.findByText(/Evaluation request timed out/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/Unconfirmed outcome/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Retry safely/i }));

    await waitFor(() => {
      expect(screen.getByLabelText("Type your message")).toBeDisabled();
    });
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).toBe(keys[1]);
  });

  it("degrades honestly when dev bridge is unavailable and never fabricates shipment metadata", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/health" || url === "/ready") return jsonResponse({ ok: true });
      if (url.startsWith("/api/demo/shipments")) {
        return jsonResponse({}, 404);
      }
      if (url === "/api/demo/conversations" && init?.method === "POST") {
        return jsonResponse({
          conversation_id: "33333333-3333-4333-8333-333333333333",
          messages: [{ text: "Hi! Please share your preferred delivery slot." }],
        });
      }
      return jsonResponse({}, 404);
    });

    const user = userEvent.setup();
    render(<App />);

    expect(
      await screen.findByText(/Demo shipment list is unavailable/i)
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText("Shipment AWB number"), "DLVREAL1");
    await user.click(screen.getByRole("button", { name: /Start chat/i }));

    expect(
      await screen.findByText(/Shipment metadata is unavailable/i)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Hi! Please share your preferred delivery slot\./i)
    ).toBeInTheDocument();

    // Fold and unfold the Customer Chat shipment dossier sidebar
    const workspace = document.querySelector(".workspace");
    expect(workspace?.getAttribute("data-sidebar-open")).toBe("true");
    await user.click(screen.getByRole("button", { name: /Hide shipment details/i }));
    expect(workspace?.getAttribute("data-sidebar-open")).toBe("false");
    await user.click(screen.getByRole("button", { name: /Open shipment details/i }));
    expect(workspace?.getAttribute("data-sidebar-open")).toBe("true");
  });

  it("recovers interrupted sending messages on browser reload while preserving idempotency key", async () => {
    const sentKeys: Array<string | null> = [];
    sessionStorage.setItem(
      "reloop.customerChat.v1",
      JSON.stringify({
        conversationId: "44444444-4444-4444-8444-444444444444",
        awb: "DLVRELOAD1",
        shipment: null,
        messages: [
          {
            id: "bot-0",
            sender: "assistant",
            text: "Hi! Please share a delivery slot.",
            timestamp: new Date().toISOString(),
          },
          {
            id: "cust-1",
            sender: "customer",
            text: "Tomorrow morning",
            timestamp: new Date().toISOString(),
            deliveryStatus: "sending",
            idempotencyKey: "reload-idem-key-1",
          },
        ],
        lastError: null,
        startedAt: new Date().toISOString(),
      })
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/health" || url === "/ready") return jsonResponse({ ok: true });
      if (url.endsWith("/messages") && init?.method === "POST") {
        sentKeys.push(new Headers(init.headers).get("Idempotency-Key"));
        return jsonResponse({
          messages: [{ text: 'Please confirm: tomorrow morning? Reply "Yes, correct" to confirm.' }],
        });
      }
      return jsonResponse({}, 404);
    });

    const user = userEvent.setup();
    render(<App />);

    expect(
      await screen.findByText(/Interrupted by reload — retry safely/i)
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Retry safely/i }));
    await waitFor(() => {
      expect(sentKeys).toEqual(["reload-idem-key-1"]);
    });
  });
});
