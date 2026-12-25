import { describe, expect, it } from "vitest";
import {
  deriveConversationState,
  extractSafeHttpsUrl,
  isMessagePendingPayment,
  sanitizeDisplayMessage,
} from "./conversationState";
import type { ChatMessage, ShipmentSummary } from "../types/reloop";

function makeShipment(overrides: Partial<ShipmentSummary> = {}): ShipmentSummary {
  return {
    awb: "DLVT1",
    brand: "Snitch",
    reasonCode: "CUSTOMER_NOT_REACHABLE",
    ndrStatus: "open",
    status: "NDR",
    paymentMode: "COD",
    codAmount: 499,
    city: "Bengaluru",
    pincode: "560038",
    preferredLanguage: "en",
    attemptNo: 1,
    optedOut: false,
    nextAttempt: null,
    paymentLink: null,
    timeline: [],
    ...overrides,
  };
}

function makeBot(text: string): ChatMessage {
  return {
    id: "m1",
    sender: "assistant",
    text,
    timestamp: "2026-12-25T10:00:00.000Z",
  };
}

describe("conversationState domain logic", () => {
  it("extracts only real https URLs and ignores non-https or missing links", () => {
    expect(
      extractSafeHttpsUrl(
        "Complete payment here: https://pay.dellivery.example/DLV1."
      )
    ).toBe("https://pay.dellivery.example/DLV1");
    expect(extractSafeHttpsUrl("Visit http://insecure.example/pay")).toBeNull();
    expect(extractSafeHttpsUrl("No link provided yet.")).toBeNull();
  });

  it("derives all seven required UI states accurately without inventing success", () => {
    expect(
      deriveConversationState({
        isSending: true,
        messages: [],
        shipment: makeShipment(),
        lastError: null,
      })
    ).toBe("processing");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [
          makeBot(
            'Please confirm: should we schedule reattempt for 2026-12-26 (morning)? Reply "Yes, correct" to confirm.'
          ),
        ],
        shipment: makeShipment(),
        lastError: null,
      })
    ).toBe("awaiting_confirmation");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [
          makeBot(
            "Please confirm karein: kya hum 2026-12-26 (evening) ko reattempt schedule karein? (\"Haan sahi hai\" likhein)"
          ),
        ],
        shipment: makeShipment(),
        lastError: null,
      })
    ).toBe("awaiting_confirmation");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [makeBot("You have been opted out.")],
        shipment: makeShipment({ optedOut: false }),
        lastError: null,
      })
    ).toBe("opted_out");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [makeBot("Share your slot.")],
        shipment: makeShipment({ optedOut: true }),
        lastError: null,
      })
    ).toBe("opted_out");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [
          makeBot("I am escalating your request to our operations team."),
        ],
        shipment: makeShipment(),
        lastError: null,
      })
    ).toBe("human_takeover");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [makeBot("Please confirm.")],
        shipment: makeShipment(),
        lastError: { code: "REQUEST_TIMEOUT", unknownOutcome: true },
      })
    ).toBe("error_unknown");

    expect(
      deriveConversationState({
        isSending: false,
        messages: [],
        shipment: makeShipment({
          status: "REATTEMPT_SCHEDULED",
          nextAttempt: { date: "2026-12-26", slot: "morning" },
        }),
        lastError: null,
      })
    ).toBe("resolved");
  });

  it("marks PREPAID_PENDING links as pending payment and redacts UUIDs/tokens from errors", () => {
    expect(
      isMessagePendingPayment(
        "Link: https://pay.dellivery.example/DLV1",
        makeShipment({ paymentMode: "PREPAID_PENDING" })
      )
    ).toBe(true);
    expect(
      sanitizeDisplayMessage(
        "Error Bearer secret_token_123 on 11111111-2222-3333-4444-555555555555"
      )
    ).toBe("Error [redacted] on [ref]");
  });
});
