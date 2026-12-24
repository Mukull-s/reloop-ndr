import { hasMeaningfulHouseOrPlotInfo, normalizePincode } from "./address.js";
import type {
  PendingAction,
  ReattemptSlot,
} from "./intents.js";
import type { TmsPincodeResult } from "../tms/schemas.js";

export type ValidationResult =
  | { valid: true; action: PendingAction }
  | { valid: false; code: string; message: string };

const MS_PER_DAY = 86_400_000;

function parseIsoDateUtcMs(dateStr: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return null;
  }
  const parts = dateStr.split("-").map((p) => Number.parseInt(p, 10));
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (year === undefined || month === undefined || day === undefined) {
    return null;
  }
  const utcMs = Date.UTC(year, month - 1, day);
  const roundTrip = new Date(utcMs);
  if (
    roundTrip.getUTCFullYear() !== year ||
    roundTrip.getUTCMonth() !== month - 1 ||
    roundTrip.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

export function getIstTodayIsoDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function addDaysIsoDate(baseIsoDate: string, days: number): string {
  const baseMs = parseIsoDateUtcMs(baseIsoDate);
  if (baseMs === null) {
    throw new Error(`Invalid base ISO date: ${baseIsoDate}`);
  }
  return new Date(baseMs + days * MS_PER_DAY).toISOString().slice(0, 10);
}

export function isSundayIsoDate(dateStr: string): boolean {
  const utcMs = parseIsoDateUtcMs(dateStr);
  if (utcMs === null) {
    return false;
  }
  return new Date(utcMs).getUTCDay() === 0;
}

export function validateReattempt(
  input: {
    date?: string;
    dayOffset?: number;
    slot?: ReattemptSlot;
    note?: string;
  },
  now: Date = new Date()
): ValidationResult {
  const todayIst = getIstTodayIsoDate(now);
  const todayMs = parseIsoDateUtcMs(todayIst);
  if (todayMs === null) {
    return { valid: false, code: "INTERNAL_DATE_ERROR", message: "Unable to resolve IST date." };
  }

  let targetDate: string | undefined;
  let dayOffset: number | undefined;

  if (input.date !== undefined) {
    const targetMs = parseIsoDateUtcMs(input.date);
    if (targetMs === null) {
      return {
        valid: false,
        code: "INVALID_DATE_FORMAT",
        message: "Please provide a valid calendar date in YYYY-MM-DD format.",
      };
    }
    targetDate = input.date;
    dayOffset = Math.round((targetMs - todayMs) / MS_PER_DAY);
  } else if (input.dayOffset !== undefined) {
    dayOffset = input.dayOffset;
    targetDate = addDaysIsoDate(todayIst, dayOffset);
  }

  if (targetDate === undefined || dayOffset === undefined) {
    return {
      valid: false,
      code: "MISSING_DATE",
      message: "Please specify a delivery date between today and 3 days ahead (excluding Sunday).",
    };
  }

  if (dayOffset < 0 || dayOffset > 3) {
    return {
      valid: false,
      code: "DATE_OUT_OF_RANGE",
      message: "Reattempt date must be between today and 3 days ahead (IST).",
    };
  }

  if (isSundayIsoDate(targetDate)) {
    return {
      valid: false,
      code: "SUNDAY_NOT_ALLOWED",
      message: "Deliveries cannot be scheduled on Sunday. Please choose another day.",
    };
  }

  if (!input.slot) {
    return {
      valid: false,
      code: "MISSING_SLOT",
      message: "Please choose a delivery slot: morning, afternoon, or evening.",
    };
  }

  return {
    valid: true,
    action: {
      action: "reattempt",
      date: targetDate,
      slot: input.slot,
      note: input.note?.trim() || "Customer confirmed reattempt",
    },
  };
}

export async function validateAddressUpdate(
  input: {
    line1?: string;
    landmark?: string;
    city?: string;
    pincode?: string;
  },
  fallbackCity: string,
  checkPincode: (pincode: string) => Promise<TmsPincodeResult>
): Promise<ValidationResult> {
  const line1 = input.line1?.trim() ?? "";
  if (line1.length < 3) {
    return {
      valid: false,
      code: "MISSING_ADDRESS_LINE",
      message: "Please share your complete house/flat number and street address.",
    };
  }
  if (!hasMeaningfulHouseOrPlotInfo(line1)) {
    return {
      valid: false,
      code: "MISSING_HOUSE_NUMBER",
      message: "Please share a valid house, flat, or plot number along with the street address.",
    };
  }

  const landmark = input.landmark?.trim() ?? "";
  if (landmark.length < 2 || /^\d{6}$/.test(normalizePincode(landmark) ?? landmark)) {
    return {
      valid: false,
      code: "MISSING_LANDMARK",
      message: "Please share a nearby landmark for delivery.",
    };
  }

  const city = (input.city?.trim() || fallbackCity.trim());
  if (city.length < 2 || /^\d+$/.test(city.replace(/[\s-]+/g, ""))) {
    return {
      valid: false,
      code: "MISSING_CITY",
      message: "Please confirm your city name.",
    };
  }

  const pincode = normalizePincode(input.pincode);
  if (!pincode) {
    return {
      valid: false,
      code: "INVALID_PINCODE_FORMAT",
      message: "Please provide a valid 6-digit pincode.",
    };
  }

  const pincodeCheck = await checkPincode(pincode);
  if (pincodeCheck.valid !== true || pincodeCheck.serviceable !== true) {
    return {
      valid: false,
      code: "UNSERVICEABLE_PINCODE",
      message: `Pincode ${pincode} is not serviceable. Please share a serviceable 6-digit pincode.`,
    };
  }

  return {
    valid: true,
    action: {
      action: "address_update",
      line1,
      landmark,
      city,
      pincode,
    },
  };
}

export function validatePrepaidEligibility(paymentMode: string): ValidationResult {
  if (paymentMode.trim().toUpperCase() !== "COD") {
    return {
      valid: false,
      code: "PREPAID_NOT_ELIGIBLE",
      message: "Prepaid conversion is only available for Cash on Delivery shipments.",
    };
  }
  return {
    valid: true,
    action: {
      action: "prepaid",
      mode: "prepaid",
    },
  };
}

export function validateRtoEligibility(input: {
  intent: string;
  reason?: string;
}): ValidationResult {
  if (input.intent !== "rto") {
    return {
      valid: false,
      code: "RTO_REQUIRES_EXPLICIT_INTENT",
      message: "Return-to-origin requires explicit refusal or cancellation intent.",
    };
  }
  return {
    valid: true,
    action: {
      action: "rto",
      reason: input.reason?.trim() || "Customer refused delivery",
    },
  };
}

const OPT_OUT_PATTERNS: readonly RegExp[] = [
  /^\s*stop(?:\s+please)?\s*[.!]*\s*$/i,
  /\bstop\b.*\b(?:band|bhej\w*|messag\w*|text\w*|contact\w*|sms|whatsapp)\b/i,
  /\b(?:unsubscribe|opt[\s-]?out|do not message|dont message|don't message|stop messaging|stop contacting)\b/i,
  /\b(?:message|messages|msg|sms|whatsapp)\b.*\b(?:mat|na|nahi|nahin|band)\b.*\b(?:bhej\w*|karo|kar\w*|bhejo)\b/i,
  /\b(?:mujhe|muje|mujhko|meri|mera)\b.*\b(?:message|messages|msg|sms|whatsapp)\b.*\b(?:mat|na|nahi|nahin|band)\b/i,
  /\b(?:message|messages|msg|sms|whatsapp)\s+(?:mat|na|nahi|nahin)\s+(?:bhej\w*|karo|kar\w*)/i,
  /\b(?:message|sms)\s+band\s+karo\b/i,
  /(?:मुझे\s*)?(?:मैसेज|मेसेज|संदेश).{0,15}(?:मत\s*करो|मत\s*भेजो|मत\s*भेजें|बंद\s*करो|भेजना\s*बंद|न\s*भेजें|रोको|रोकें)/,
  /(?:मैसेज\s*बंद|मैसेज\s*मत|संदेश\s*मत|रोकें|रोको)/,
  /(?:मुझे\s*)?(?:मैसेज|मेसेज|संदेश)\s*मत\s*करो/,
  /(?:நிறுத்து|மெசேஜ்\s*வேண்டாம்)/,
  /(?:எனக்கு\s*)?(?:மெசேஜ்|மெஸேஜ்|செய்தி).{0,18}(?:அனுப்பாதீர்கள்|அனுப்பாதே|அனுப்ப\s*வேண்டாம்|வேண்டாம்|நிறுத்துங்கள்)/,
  /அனுப்பாதீர்கள்/,
];

export function isOptOutUtterance(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return OPT_OUT_PATTERNS.some((pattern) => pattern.test(trimmed));
}
