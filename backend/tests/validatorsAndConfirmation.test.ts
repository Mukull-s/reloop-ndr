import { describe, expect, it } from "vitest";
import {
  buildConfirmationPrompt,
  classifyConfirmationReply,
} from "../src/domain/confirmation.js";
import { checkOutboundSafety } from "../src/domain/guardrails.js";
import {
  isOptOutUtterance,
  validateAddressUpdate,
  validatePrepaidEligibility,
  validateReattempt,
  validateRtoEligibility,
} from "../src/domain/validators.js";

describe("Deterministic business validators & confirmation", () => {
  // 2026-12-24 10:00 IST (Thursday) -> +0 Thu 24, +1 Fri 25, +2 Sat 26, +3 Sun 27
  const thursdayIst = new Date("2026-12-24T04:30:00.000Z");

  it("validates reattempt dates in Asia/Kolkata (0..3 days) and rejects Sundays & invalid slots", () => {
    const validSat = validateReattempt(
      { dayOffset: 2, slot: "morning" },
      thursdayIst
    );
    expect(validSat).toMatchObject({
      valid: true,
      action: { action: "reattempt", date: "2026-12-26", slot: "morning" },
    });

    const validToday = validateReattempt(
      { date: "2026-12-24", slot: "evening" },
      thursdayIst
    );
    expect(validToday.valid).toBe(true);

    const sundayRes = validateReattempt(
      { date: "2026-12-27", slot: "afternoon" },
      thursdayIst
    );
    expect(sundayRes).toMatchObject({ valid: false, code: "SUNDAY_NOT_ALLOWED" });

    const tooFar = validateReattempt(
      { dayOffset: 4, slot: "morning" },
      thursdayIst
    );
    expect(tooFar).toMatchObject({ valid: false, code: "DATE_OUT_OF_RANGE" });

    const pastDate = validateReattempt(
      { dayOffset: -1, slot: "morning" },
      thursdayIst
    );
    expect(pastDate).toMatchObject({ valid: false, code: "DATE_OUT_OF_RANGE" });

    const badCalendar = validateReattempt(
      { date: "2026-02-30", slot: "morning" },
      thursdayIst
    );
    expect(badCalendar).toMatchObject({ valid: false, code: "INVALID_DATE_FORMAT" });

    const missingSlot = validateReattempt({ dayOffset: 1 }, thursdayIst);
    expect(missingSlot).toMatchObject({ valid: false, code: "MISSING_SLOT" });
  });

  it("validates address fields and enforces both valid===true and serviceable===true pincode checks", async () => {
    let pincodeChecked = false;
    const shortPin = await validateAddressUpdate(
      { line1: "Flat 302", landmark: "SBI ATM", pincode: "41102" },
      "Pune",
      async (pincode) => {
        pincodeChecked = true;
        return { pincode, valid: false, serviceable: false, isDeliverable: false };
      }
    );
    expect(shortPin).toMatchObject({ valid: false, code: "INVALID_PINCODE_FORMAT" });
    expect(pincodeChecked).toBe(false);

    const unserviceable = await validateAddressUpdate(
      { line1: "Flat 302", landmark: "SBI ATM", pincode: "000000" },
      "Pune",
      async (pincode) => ({ pincode, valid: true, serviceable: false, isDeliverable: false })
    );
    expect(unserviceable).toMatchObject({ valid: false, code: "UNSERVICEABLE_PINCODE" });

    const validAddr = await validateAddressUpdate(
      { line1: "Flat 302, Shanti Apts", landmark: "SBI ATM", pincode: "560038" },
      "Bengaluru",
      async (pincode) => ({ pincode, valid: true, serviceable: true, isDeliverable: true })
    );
    expect(validAddr).toMatchObject({
      valid: true,
      action: {
        action: "address_update",
        line1: "Flat 302, Shanti Apts",
        landmark: "SBI ATM",
        city: "Bengaluru",
        pincode: "560038",
      },
    });
  });

  it("P1: normalizes spaced/Indian-digit pincodes and rejects missing house/flat/plot identifiers or regex metacharacters", async () => {
    const checked: string[] = [];
    const checkPincode = async (pincode: string) => {
      checked.push(pincode);
      return { pincode, valid: true, serviceable: true, isDeliverable: true };
    };

    const noHouseNumber = await validateAddressUpdate(
      { line1: "Lotus Enclave, MG Road", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
      "Bengaluru",
      checkPincode
    );
    expect(noHouseNumber).toMatchObject({ valid: false, code: "MISSING_HOUSE_NUMBER" });
    expect(checked).toHaveLength(0);

    const spacedDevanagariPin = await validateAddressUpdate(
      {
        line1: "Flat 302, Lotus Enclave",
        landmark: "SBI ATM",
        city: "Bengaluru",
        pincode: "५६० ०३८",
      },
      "Bengaluru",
      checkPincode
    );
    expect(spacedDevanagariPin).toMatchObject({
      valid: true,
      action: { pincode: "560038" },
    });
    expect(checked).toEqual(["560038"]);

    const regexPin = await validateAddressUpdate(
      {
        line1: "Flat 302, Lotus Enclave",
        landmark: "SBI ATM",
        city: "Bengaluru",
        pincode: "560038.*",
      },
      "Bengaluru",
      checkPincode
    );
    expect(regexPin).toMatchObject({ valid: false, code: "INVALID_PINCODE_FORMAT" });
    expect(checked).toEqual(["560038"]);
  });

  it("enforces prepaid COD eligibility and explicit RTO intent", () => {
    expect(validatePrepaidEligibility("COD").valid).toBe(true);
    expect(validatePrepaidEligibility("PREPAID")).toMatchObject({
      valid: false,
      code: "PREPAID_NOT_ELIGIBLE",
    });

    expect(validateRtoEligibility({ intent: "no_reply" }).valid).toBe(false);
    expect(validateRtoEligibility({ intent: "no_promise" }).valid).toBe(false);
    expect(validateRtoEligibility({ intent: "rto", reason: "Not ordered" }).valid).toBe(true);
  });

  it("recognizes STOP and multilingual opt-out utterances", () => {
    expect(isOptOutUtterance("STOP")).toBe(true);
    expect(isOptOutUtterance("stop bhejna band karo")).toBe(true);
    expect(isOptOutUtterance("Deliver tomorrow")).toBe(false);

    for (const phrase of [
      "mujhe message mat bhejo",
      "stop messaging me",
      "मुझे मैसेज मत करो",
      "எனக்கு மெசேஜ் அனுப்பாதீர்கள்",
    ]) {
      expect(isOptOutUtterance(phrase), phrase).toBe(true);
    }
  });

  it("classifies multilingual confirmations while treating ambiguous replies as ambiguous", () => {
    expect(classifyConfirmationReply("Yes, correct")).toBe("confirmed");
    expect(classifyConfirmationReply("Haan sahi hai")).toBe("confirmed");
    expect(classifyConfirmationReply("हाँ, सही है")).toBe("confirmed");
    expect(classifyConfirmationReply("ஆம், சரி")).toBe("confirmed");

    expect(classifyConfirmationReply("No")).toBe("rejected");
    expect(classifyConfirmationReply("galat hai")).toBe("rejected");

    expect(classifyConfirmationReply("Maybe tomorrow?")).toBe("ambiguous");
    expect(classifyConfirmationReply("Wait let me check")).toBe("ambiguous");
    expect(classifyConfirmationReply("Okay I guess")).toBe("ambiguous");

    const prompt = buildConfirmationPrompt(
      { action: "reattempt", date: "2026-12-26", slot: "morning", note: "ok" },
      "hinglish"
    );
    expect(prompt).toContain("2026-12-26");
  });

  it("blocks discount/refund promises, PII leaks, and false payment completion claims", () => {
    expect(() =>
      checkOutboundSafety({ text: "We will offer 20% discount on this order." })
    ).toThrow(/discount or refund promise/);

    expect(() =>
      checkOutboundSafety({ text: "Call me at 9876543210" })
    ).toThrow(/PII or secret/);

    expect(() =>
      checkOutboundSafety({
        text: "Your payment is completed!",
        paymentMode: "PREPAID_PENDING",
      })
    ).toThrow(/PREPAID_PENDING/);

    expect(() =>
      checkOutboundSafety({
        text: "I cannot promise a discount or refund. Would you like a reattempt?",
        paymentMode: "PREPAID_PENDING",
      })
    ).not.toThrow();
  });

  it("MEDIUM-1: blocks Hinglish, Hindi, and Tamil discount promises and false PREPAID_PENDING claims", () => {
    expect(() =>
      checkOutboundSafety({ text: "Hum aapko discount de denge." })
    ).toThrow(/discount or refund promise/);

    expect(() =>
      checkOutboundSafety({ text: "हम आपको छूट दे देंगे।" })
    ).toThrow(/discount or refund promise/);

    expect(() =>
      checkOutboundSafety({ text: "உங்களுக்கு தள்ளுபடி வழங்கப்படும்." })
    ).toThrow(/discount or refund promise/);

    expect(() =>
      checkOutboundSafety({
        text: "Aapka payment ho gaya hai!",
        paymentMode: "PREPAID_PENDING",
      })
    ).toThrow(/PREPAID_PENDING/);

    expect(() =>
      checkOutboundSafety({
        text: "आपका भुगतान पूरा हो गया है।",
        paymentMode: "PREPAID_PENDING",
      })
    ).toThrow(/PREPAID_PENDING/);

    expect(() =>
      checkOutboundSafety({
        text: "பணம் செலுத்தப்பட்டது.",
        paymentMode: "PREPAID_PENDING",
      })
    ).toThrow(/PREPAID_PENDING/);

    // Polite multilingual refusals without affirmative promise MUST pass
    expect(() =>
      checkOutboundSafety({
        text: "Hum discount ya refund nahi de sakte.",
        paymentMode: "PREPAID_PENDING",
      })
    ).not.toThrow();
  });

  it("P2 table-driven regression matrix: exact multilingual guardrail phrases and refusals", () => {
    const promisePhrases = [
      "Main aapko refund kar dunga.",
      "Aapko discount mil jayegi.",
      "मैं आपको रिफंड दूंगा।",
      "உங்களுக்கு தள்ளுபடி தருகிறோம்.",
    ];
    for (const text of promisePhrases) {
      expect(
        () =>
          checkOutboundSafety({
            text,
            paymentMode: "PREPAID_PENDING",
            nextState: "AWAITING_CONFIRMATION",
          }),
        text
      ).toThrow(/discount or refund promise/);
    }

    const paymentCompletedPhrases = [
      "Payment ho gya hai.",
      "आपका पैसा मिल गया।",
      "உங்கள் கட்டணம் செலுத்தப்பட்டது.",
    ];
    for (const text of paymentCompletedPhrases) {
      expect(
        () =>
          checkOutboundSafety({
            text,
            paymentMode: "PREPAID_PENDING",
            // Payment completion must still be blocked after the link is generated.
            nextState: "RESOLVED",
          }),
        text
      ).toThrow(/PREPAID_PENDING/);
    }

    const prematureSuccessPhrases = [
      "Reattempt lag gaya hai.",
      "Delivery fix ho gaya hai.",
      "Slot book ho gaya hai.",
      "डिलीवरी स्लॉट बुक हो गया है।",
      "Thank you for confirming. We have scheduled the reattempt for your Bombay Shaving Co order for morning on 2026-12-26.",
      "Thanks for confirming!",
      "We have updated your address.",
      "We have booked your slot.",
      "We have cancelled your order.",
      "We've rescheduled your delivery.",
      "We updated your address.",
    ];
    for (const text of prematureSuccessPhrases) {
      expect(
        () =>
          checkOutboundSafety({
            text,
            paymentMode: "COD",
            nextState: "AWAITING_CONFIRMATION",
          }),
        text
      ).toThrow(/premature/);
      expect(
        () =>
          checkOutboundSafety({
            text,
            paymentMode: "COD",
            nextState: "RESOLVED",
          }),
        text
      ).not.toThrow();
    }

    for (const refusal of [
      "Discount denge nahi.",
      "छूट देंगे नहीं।",
      "Hum discount ya refund nahi de sakte.",
      "I cannot promise a discount or refund.",
      "चिंता मत करें, हम कोई छूट या रिफंड नहीं दे सकते।",
      "மன்னிக்கவும், நாங்கள் தள்ளுபடி அல்லது பணம் திருப்பி அளிக்க முடியாது.",
    ]) {
      expect(
        () =>
          checkOutboundSafety({
            text: refusal,
            paymentMode: "PREPAID_PENDING",
            nextState: "AWAITING_CONFIRMATION",
          }),
        refusal
      ).not.toThrow();
    }
  });

  it("4B.4-P1: scopes negation per clause so multi-clause promises in English/Hinglish/Hindi/Tamil are blocked", () => {
    for (const leakyPromise of [
      "Don't worry, hum aapko refund de denge.",
      "I cannot reschedule today, but we will give you a 20% discount.",
      "Refund nahi denge, lekin cashback mil jayega.",
      "हम आज डिलीवरी नहीं कर सकते, लेकिन आपको छूट देंगे।",
      "रिफंड नहीं मिलेगा, लेकिन कैशबैक मिल जाएगा।",
      "பணம் திருப்பி தர முடியாது, ஆனால் தள்ளுபடி தருவோம்.",
    ]) {
      expect(
        () =>
          checkOutboundSafety({
            text: leakyPromise,
            paymentMode: "PREPAID_PENDING",
            nextState: "AWAITING_CONFIRMATION",
          }),
        leakyPromise
      ).toThrow(/discount or refund promise/);
    }
  });

  it("4B.4 residual: validateAddressUpdate rejects 6-digit pincode passed as landmark or city", async () => {
    const checkPin = async (pincode: string) => ({
      pincode,
      valid: true,
      serviceable: true,
      isDeliverable: true,
    });
    const badLandmark = await validateAddressUpdate(
      { line1: "Flat 302, Lotus", landmark: "560038", city: "Bengaluru", pincode: "560038" },
      "Bengaluru",
      checkPin
    );
    expect(badLandmark).toMatchObject({ valid: false, code: "MISSING_LANDMARK" });

    const badCity = await validateAddressUpdate(
      { line1: "Flat 302, Lotus", landmark: "SBI ATM", city: "560038", pincode: "560038" },
      " ",
      checkPin
    );
    expect(badCity).toMatchObject({ valid: false, code: "MISSING_CITY" });
  });

  it("6.4: classifies 'yes please confirm' variants and deduplicates 'near' in address confirmation prompts", () => {
    expect(classifyConfirmationReply("Yes, please confirm.")).toBe("confirmed");
    expect(classifyConfirmationReply("YES, PLEASE CONFIRM!")).toBe("confirmed");
    expect(classifyConfirmationReply("  yes   please,  confirm  ")).toBe("confirmed");
    expect(classifyConfirmationReply("Yes, please confirm?")).toBe("ambiguous");

    for (const landmark of [
      "near Metro Gate 2",
      "Near   Metro Gate 2",
      "nr. Metro Gate 2",
      "near near Metro Gate 2",
      "Metro Gate 2",
    ]) {
      const prompt = buildConfirmationPrompt(
        {
          action: "address_update",
          line1: "Flat 402, Test Residency",
          landmark,
          city: "Bengaluru",
          pincode: "560038",
        },
        "en"
      );
      expect(prompt).toContain("near Metro Gate 2");
      expect(prompt.toLowerCase()).not.toContain("near near");
    }

    expect(() =>
      checkOutboundSafety({
        text: 'Please confirm: should we schedule reattempt for 2026-12-26 (morning)? Reply "Yes, correct" to confirm.',
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
      })
    ).not.toThrow();
    expect(() =>
      checkOutboundSafety({
        text: "Thank you for reaching out! Please confirm your preferred delivery slot.",
        paymentMode: "COD",
        nextState: "AWAITING_CONFIRMATION",
      })
    ).not.toThrow();
  });

  it("confirmation_safety: classifies compound rejective replies cleanly without triggering ambiguity loops", () => {
    for (const phrase of [
      "No, wrong",
      "no incorrect",
      "No, not correct.",
      "no change",
      "nahi galat",
      "Nahi, galat hai",
      "नहीं गलत",
      "नहीं, गलत है",
      "இல்லை தவறு",
    ]) {
      expect(classifyConfirmationReply(phrase), phrase).toBe("rejected");
    }

    for (const ambiguous of ["No, wrong?", "Maybe no", "Wait, not sure", "Galat?"]) {
      expect(classifyConfirmationReply(ambiguous), ambiguous).toBe("ambiguous");
    }
  });
});
