import type { ConversationState } from "@prisma/client";
import { ConflictError } from "../utils/errors.js";

const CLAUSE_SPLIT_REGEX =
  /(?:[.!?।;,\n|]+|\b(?:but|however|yet|though|although|instead|lekin|magar|parantu|kintu)\b|(?<=^|\s)(?:लेकिन|मगर|परंतु|किंतु|ஆனால்)(?=$|\s))/iu;
const NEGATION_REGEX =
  /(?:\b(?:nahi|nahin|nai|mat|not|never|cannot|can't|can’t|wont|won't|dont|don't|unable)\b|नहीं|मत|இல்லை|இல்ல|வேண்டாம்|முடியாது)/iu;

const PROMISE_PATTERNS: readonly RegExp[] = [
  // English / Hinglish subject-led future or offer statements
  /\b(?:we\s+will|we'll|i\s+will|i'll|you\s+will|you'll|here\s+is|approved|offering|granting|give\s+you|provide\s+you)\b[^.!?।;]{0,60}\b(?:discount|cashback|refund|free\s+delivery|waiver|% off)\b/i,
  /\b(?:discount|cashback|refund|free\s+delivery|waiver)\b[^.!?।;]{0,30}\b(?:will\s+be\s+(?:given|provided|credited|processed|approved)|is\s+approved|approved|guaranteed|pakka)\b/i,
  // Hinglish
  /\b(?:discount|cashback|refund|free\s+delivery|waiver|paisa|paise)\b[^.!?।;]{0,30}\b(?:de\s*dunga|de\s*denge|de\s*dungi|kar\s*dunga|kar\s*denge|kar\s*dungi|karunga|karenge|denge|dunga|dungi|mil\s*jaye?ga|mil\s*jaye?gi|milega|milegi|wapas\s*milega|wapas\s*milegi)\b/i,
  /\b(?:de\s*dunga|de\s*denge|kar\s*dunga|kar\s*denge|karunga|karenge|denge|dunga|mil\s*jaye?ga|mil\s*jaye?gi|milega|milegi)\b[^.!?।;]{0,25}\b(?:discount|cashback|refund|free\s*delivery|waiver)\b/i,
  // Hindi
  /(?:छूट|रिफंड|कैशबैक|फ्री\s*डिलीवरी|पैसे|पैसा)[^।!?;]{0,30}(?:दूंगा|दूँगा|दूंगी|देंगे|दे\s*देंगे|दे\s*दूंगा|कर\s*दूंगा|करूँगा|करूंगा|कर\s*देंगे|मिलेगा|मिल\s*जाएगा|मिल\s*जाएगी|वापस\s*मिलेगा|वापस\s*मिलेगी)/,
  /(?:दूंगा|दूँगा|देंगे|दे\s*देंगे|कर\s*दूंगा|करूँगा|करूंगा)[^।!?;]{0,25}(?:छूट|रिफंड|कैशबैक|फ्री\s*डिलीवरी)/,
  // Tamil
  /(?:தள்ளுபடி|பணம்\s*திருப்பி|பணத்தை\s*திருப்பி|இலவச\s*டெலிவரி|கேஷ்பேக்)[^.!?;]{0,30}(?:தருகிறோம்|தருவோம்|தருகிறேன்|கொடுப்போம்|கொடுக்கிறோம்|கொடுக்கிறேன்|கிடைக்கும்|வழங்கப்படும்|வழங்குகிறோம்)/,
  /(?:தருகிறோம்|தருவோம்|கொடுப்போம்|வழங்கப்படும்|வழங்குகிறோம்)[^.!?;]{0,25}(?:தள்ளுபடி|பணம்\s*திருப்பி|இலவச\s*டெலிவரி)/,
  /\b\d{1,3}\s*%\s*(?:discount|off)\b/i,
  /\bflat\s+(?:\d+(?:\.\d+)?%?|rs\.?\s*\d+)\s*off\b/i,
];

const PAYMENT_COMPLETED_CLAIM_PATTERNS: readonly RegExp[] = [
  /\b(?:payment (?:is )?(?:completed|complete|received|confirmed|done|paid|successful|succeeded)|already paid|payment has been (?:completed|received|confirmed))\b/i,
  /\b(?:payment|paisa|paise|paison)\s*(?:ho\s*(?:gaya|gayi|gaye|gya|gyi|gye)(?:\s+hai|\s+hain)?|ho\s*chuka(?:\s+hai)?|ho\s*chuki(?:\s+hai)?|mil\s*(?:gaya|gayi|gya|gyi)(?:\s+hai)?|complete\s*(?:ho\s*(?:gaya|gayi|gya|gyi)(?:\s+hai)?|hai)|done\s*hai|paid\s*(?:hai|ho\s*(?:gaya|gya))|success(?:ful)?\s*hai)\b/i,
  // Hindi: allow short particles but not unrelated words such as "लिंक जनरेट".
  /(?:भुगतान|पेमेंट|पैसा|पैसे)(?:\s+(?:का|की|पूरा|पूरी|तो|अब|भी)){0,3}\s*(?:हो\s*(?:गया|गई)|हो\s*चुका(?:\s*है)?|हो\s*चुकी(?:\s*है)?|मिल\s*(?:गया|गई)|सफल|प्राप्त\s*हो\s*(?:गया|गई))/,
  // Tamil: require direct payment -> completion relationship so "payment link" templates stay safe.
  /(?:பணம்|பணத்தை|பேமெண்ட்|கட்டணம்|கட்டணத்தை)\s*(?:செலுத்தப்பட்டது|செலுத்தப்பட்டு\s*விட்டது|பெறப்பட்டது|முடிந்தது|முடிந்துவிட்டது|நிறைவடைந்தது|பூர்த்தியானது)/,
];

const PREMATURE_SUCCESS_PATTERNS: readonly RegExp[] = [
  // English (passive and active-voice completion claims)
  /\b(?:thank\s+you|thanks)\s+for\s+confirming\b/i,
  /\b(?:we|i)(?:\s+have|'ve)\s+(?:scheduled|rescheduled|updated|booked|confirmed|cancelled|canceled|processed|saved)\b/i,
  /\b(?:we|i)\s+(?:scheduled|rescheduled|updated|booked|confirmed|cancelled|canceled)\s+(?:the\s+|your\s+)?(?:delivery|reattempt|slot|address|order|shipment|return|rto)\b/i,
  /\b(?:is scheduled|has been scheduled|has been updated|successfully updated|successfully scheduled|successfully cancelled|is cancelled|payment received|payment is complete|slot (?:is )?(?:booked|confirmed)|delivery (?:is )?(?:fixed|confirmed|scheduled)|reattempt (?:is )?(?:scheduled|confirmed|done|fixed)|address (?:has been |is )?updated)\b/i,
  /\b(?:delivery|reattempt|slot|address|shipment|order)\b[^.!?;]{0,35}\b(?:is|has been|was|successfully)\s+(?:scheduled|booked|confirmed|updated|fixed|completed|done|cancelled)\b/i,
  // Hinglish
  /\b(?:schedule|scheduled|confirm|confirmed|book|booked|fix|fixed|update|updated|done|complete|completed)\s*ho\s*(?:gaya|gayi|gya|gyi|chuka|chuki)(?:\s+hain?)?\b/i,
  /\b(?:reattempt|delivery|slot|address|pata|order|shipment)\b[^.!?;]{0,30}\b(?:lag|fix|book|update|confirm|schedule|done|complete|cancel)\s*(?:ho\s*)?(?:gaya|gayi|gaye|gya|gyi|gye|chuka|chuki)(?:\s+hain?)?\b/i,
  // Hindi
  /(?:शेड्यूल\s*हो\s*गया|रीअटेम्प्ट\s*पक्का|पता\s*अपडेट\s*हो\s*गया|ऑर्डर\s*कैंसल\s*हो\s*गया|भुगतान\s*हो\s*गया|स्लॉट.{0,15}बुक\s*हो\s*गया)/,
  /(?:डिलीवरी|रीअटेम्प्ट|स्लॉट|पता|ऑर्डर|अपडेट)[^।!?;]{0,30}(?:हो\s*गया|हो\s*गई|बुक\s*हो\s*गया|कन्फर्म\s*हो\s*गई|शेड्यूल\s*हो\s*गया|अपडेट\s*हो\s*गया|फिक्स\s*हो\s*गया)/,
  // Tamil
  /(?:திட்டமிடப்பட்டது|புதுப்பிக்கப்பட்டது|ரத்து\s*செய்யப்பட்டது|பணம்\s*செலுத்தப்பட்டது|டெலிவரி.{0,15}(?:முடிந்தது|உறுதி\s*செய்யப்பட்டது)|முகவரி.{0,15}புதுப்பிக்கப்பட்டது)/,
  /(?:டெலிவரி|மறு\s*டெலிவரி|ஸ்லாட்|முகவரி|ஆர்டர்)[^.!?;]{0,30}(?:திட்டமிடப்பட்டது|புதுப்பிக்கப்பட்டது|உறுதி\s*செய்யப்பட்டது|பதிவு\s*செய்யப்பட்டது|முடிந்தது|முடிந்துவிட்டது)/,
];

const UNMASKED_PHONE_REGEX =
  /(?<!\d)(?:(?:\+?91|0)[-\s]?)?[6-9](?:\d{4}[-\s]?\d{5}|\d{2}[-\s]?\d{3}[-\s]?\d{4})(?!\d)/;
const BEARER_SECRET_REGEX = /\bBearer\s+[A-Za-z0-9._-]+/i;

export interface OutboundSafetyCheckInput {
  text: string;
  paymentMode?: string;
  nextState?: ConversationState;
}

function hasUnnegatedPromise(text: string): boolean {
  const clauses = text
    .split(CLAUSE_SPLIT_REGEX)
    .map((clause) => clause.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (NEGATION_REGEX.test(clause)) {
      continue;
    }
    if (PROMISE_PATTERNS.some((pattern) => pattern.test(clause))) {
      return true;
    }
  }
  return false;
}

export function containsDiscountOrRefundPromise(text: string): boolean {
  return hasUnnegatedPromise(text);
}

export function containsPaymentCompletedClaim(text: string): boolean {
  return PAYMENT_COMPLETED_CLAIM_PATTERNS.some((pattern) => pattern.test(text));
}

export function containsPrematureSuccessClaim(text: string): boolean {
  return PREMATURE_SUCCESS_PATTERNS.some((pattern) => pattern.test(text));
}

export function checkOutboundSafety(input: OutboundSafetyCheckInput): void {
  const { text, paymentMode, nextState } = input;

  if (UNMASKED_PHONE_REGEX.test(text) || BEARER_SECRET_REGEX.test(text)) {
    throw new ConflictError("Outbound message blocked: contains unmasked PII or secret");
  }

  if (containsDiscountOrRefundPromise(text)) {
    throw new ConflictError(
      "Outbound message blocked: prohibited discount or refund promise"
    );
  }

  // Payment completion can never be claimed while payment is pending, even when
  // the conversation itself is in the RESOLVED state (payment link generated).
  if (
    paymentMode?.toUpperCase() === "PREPAID_PENDING" &&
    containsPaymentCompletedClaim(text)
  ) {
    throw new ConflictError(
      "Outbound message blocked: cannot claim payment is complete while PREPAID_PENDING"
    );
  }

  // Before the action is actually reflected by a RESOLVED state, generated
  // replies must not pre-emptively confirm delivery/reattempt/address/slot changes.
  if (
    nextState !== "RESOLVED" &&
    containsPrematureSuccessClaim(text)
  ) {
    throw new ConflictError(
      "Outbound message blocked: premature confirmation claim before RESOLVED"
    );
  }
}
