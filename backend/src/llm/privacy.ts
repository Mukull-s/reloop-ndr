import type { ConversationState } from "@prisma/client";
import {
  extractAndRedactAddress,
  type AddressRedactionResult,
} from "../domain/address.js";
import type { SupportedLanguage } from "../domain/intents.js";

const PHONE_REGEX =
  /(?<!\d)(?:(?:\+?91|0)[-\s]?)?[6-9](?:\d{4}[-\s]?\d{5}|\d{2}[-\s]?\d{3}[-\s]?\d{4})(?!\d)/g;
const EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._-]+/gi;
const KEY_PREFIX_REGEX = /\b(?:tms|sk|AIza)[A-Za-z0-9_-]{12,}\b/g;

const PINCODE_REGEX = /(?<!\d)[1-9]\d{5}(?!\d)/g;

export function maskTextForLlm(text: string): string {
  const withoutSecretsAndPhones = text
    .replace(BEARER_REGEX, "Bearer [REDACTED]")
    .replace(KEY_PREFIX_REGEX, "[KEY_REDACTED]")
    .replace(PHONE_REGEX, "[PHONE]")
    .replace(EMAIL_REGEX, "[EMAIL]");
  return extractAndRedactAddress(withoutSecretsAndPhones).maskedText;
}

/**
 * Reference messages supplied to reply generation must never include an Indian
 * pincode or other address-like numeric identifier.
 */
export function maskReplyReferenceForLlm(text: string): string {
  return maskTextForLlm(text).replace(PINCODE_REGEX, "[PINCODE]");
}

export interface SanitizedLlmContext {
  brand: string;
  reasonCode: string;
  courierRemark: string | null;
  city: string;
  paymentMode: string;
  conversationState: ConversationState;
  conversationLanguage: SupportedLanguage | null;
  todayIst: string;
  customerMessage: string;
}

export function prepareSanitizedLlmExtractionContext(input: {
  brand: string;
  reasonCode: string;
  courierRemark?: string | null;
  city: string;
  paymentMode: string;
  conversationState: ConversationState;
  conversationLanguage?: SupportedLanguage | null;
  todayIst: string;
  customerText: string;
}): {
  context: SanitizedLlmContext;
  localAddress: AddressRedactionResult;
} {
  const localAddress = extractAndRedactAddress(input.customerText);
  return {
    context: {
      brand: input.brand,
      reasonCode: input.reasonCode,
      courierRemark: input.courierRemark ? maskTextForLlm(input.courierRemark) : null,
      city: "[CITY]",
      paymentMode: input.paymentMode,
      conversationState: input.conversationState,
      conversationLanguage: input.conversationLanguage ?? null,
      todayIst: input.todayIst,
      customerMessage: maskTextForLlm(input.customerText),
    },
    localAddress,
  };
}

export function buildSanitizedLlmContext(input: {
  brand: string;
  reasonCode: string;
  courierRemark?: string | null;
  city: string;
  paymentMode: string;
  conversationState: ConversationState;
  conversationLanguage?: SupportedLanguage | null;
  todayIst: string;
  customerText: string;
}): SanitizedLlmContext {
  return prepareSanitizedLlmExtractionContext(input).context;
}
