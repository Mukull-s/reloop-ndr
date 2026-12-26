import type { PendingAction, SupportedLanguage } from "./intents.js";

export type ConfirmationClassification = "confirmed" | "rejected" | "ambiguous";

const AFFIRMATIVE_EXACT = new Set<string>([
  // English
  "yes",
  "yes correct",
  "yes confirm",
  "yes confirmed",
  "yes please confirm",
  "yes go ahead",
  "go ahead",
  "confirm please",
  "correct",
  "confirm",
  "confirmed",
  "ok confirm",
  "yes please",
  "please proceed",
  "yep",
  "yeah",
  // Hinglish
  "haan sahi hai",
  "ha sahi hai",
  "sahi hai",
  "haan",
  "ha",
  "hanji",
  "haan ji",
  "theek hai",
  "thik hai",
  "kar do",
  "confirm hai",
  "ok sahi hai",
  // Hindi (Devanagari)
  "हाँ सही है",
  "हां सही है",
  "हाँ",
  "हां",
  "सही है",
  "जी हाँ",
  "जी हां",
  "ठीक है",
  "कर दीजिए",
  // Tamil
  "ஆம் சரி",
  "ஆம்",
  "சரி",
]);

const REJECTIVE_EXACT = new Set<string>([
  // English
  "no",
  "nope",
  "cancel",
  "wrong",
  "change",
  "not correct",
  "incorrect",
  "no wrong",
  "no incorrect",
  "no not correct",
  "no change",
  // Hinglish
  "nahi",
  "nahin",
  "galat",
  "galat hai",
  "nahi galat",
  "nahi galat hai",
  "mat karo",
  // Hindi
  "नहीं",
  "गलत",
  "गलत है",
  "नहीं गलत",
  "नहीं गलत है",
  "मत करो",
  // Tamil
  "இல்லை",
  "தவறு",
  "இல்லை தவறு",
  "வேண்டாம்",
]);

const UNCERTAINTY_MARKERS: readonly RegExp[] = [
  /\?/,
  /\b(maybe|perhaps|not sure|let me|wait|hold on|think|later|shayad|pata nahi|baad mein)\b/i,
  /(शायद|पता नहीं|सोचकर|बाद में)/,
  /(தெரியவில்லை|பிறகு|சந்தேகம்)/,
];

function normalizeForConfirmation(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[.,!?;:"'()\[\]{}।]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyConfirmationReply(text: string): ConfirmationClassification {
  if (!text || text.trim().length === 0) {
    return "ambiguous";
  }
  if (UNCERTAINTY_MARKERS.some((p) => p.test(text))) {
    return "ambiguous";
  }

  const normalized = normalizeForConfirmation(text);
  if (!normalized) {
    return "ambiguous";
  }

  if (AFFIRMATIVE_EXACT.has(normalized)) {
    return "confirmed";
  }
  if (REJECTIVE_EXACT.has(normalized)) {
    return "rejected";
  }
  return "ambiguous";
}

export function buildConfirmationPrompt(
  action: PendingAction,
  language: SupportedLanguage
): string {
  switch (action.action) {
    case "reattempt": {
      if (language === "hi") {
        return `कृपया पुष्टि करें: हम ${action.date} (${action.slot}) को पुनः डिलीवरी शेड्यूल करें? ("हाँ, सही है" लिखें)`;
      }
      if (language === "hinglish") {
        return `Please confirm karein: kya hum ${action.date} (${action.slot}) ko reattempt schedule karein? ("Haan sahi hai" likhein)`;
      }
      if (language === "ta") {
        return `தயவுசெய்து உறுதிப்படுத்தவும்: ${action.date} (${action.slot}) அன்று மறு முயற்சி திட்டமிடலாமா? ("ஆம், சரி" என பதிலளிக்கவும்)`;
      }
      return `Please confirm: should we schedule reattempt for ${action.date} (${action.slot})? Reply "Yes, correct" to confirm.`;
    }
    case "address_update": {
      const normalizedLandmark = action.landmark
        .trim()
        .replace(/^(?:(?:near|nr\.?)\s+)+/i, "");
      const landmarkPhrase = normalizedLandmark
        ? `near ${normalizedLandmark}`
        : action.landmark.trim();
      const summary = `${action.line1}, ${landmarkPhrase}, ${action.city} - ${action.pincode}`;
      if (language === "hi") {
        return `कृपया पता पुष्टि करें: ${summary}। क्या यह सही है? ("हाँ, सही है" लिखें)`;
      }
      if (language === "hinglish") {
        return `Please address confirm karein: ${summary}. Kya yeh sahi hai? ("Haan sahi hai" likhein)`;
      }
      if (language === "ta") {
        return `முகவரியை உறுதிப்படுத்தவும்: ${summary}. இது சரியானதா? ("ஆம், சரி" என பதிலளிக்கவும்)`;
      }
      return `Please confirm the updated address: ${summary}. Reply "Yes, correct" to confirm.`;
    }
    case "prepaid": {
      if (language === "hi") {
        return `कृपया पुष्टि करें: क्या हम इस COD ऑर्डर के लिए ऑनलाइन भुगतान लिंक भेजें? ("हाँ, सही है" लिखें)`;
      }
      if (language === "hinglish") {
        return `Please confirm karein: kya hum is COD order ke liye online payment link bhejein? ("Haan sahi hai" likhein)`;
      }
      if (language === "ta") {
        return `தயவுசெய்து உறுதிப்படுத்தவும்: இந்த COD ஆர்டருக்கு ஆன்லைன் கட்டண இணைப்பை அனுப்பலாமா? ("ஆம், சரி" என பதிலளிக்கவும்)`;
      }
      return `Please confirm: would you like us to switch this COD order to prepaid and send you the payment link? Reply "Yes, correct" to confirm.`;
    }
    case "rto": {
      if (language === "hi") {
        return `कृपया पुष्टि करें: क्या आप इस ऑर्डर को रद्द करके वापस भेजना (RTO) चाहते हैं? ("हाँ, सही है" लिखें)`;
      }
      if (language === "hinglish") {
        return `Please confirm karein: kya aap yeh order cancel karke return (RTO) karna chahte hain? ("Haan sahi hai" likhein)`;
      }
      if (language === "ta") {
        return `தயவுசெய்து உறுதிப்படுத்தவும்: இந்த ஆர்டரை ரத்து செய்து திருப்பி அனுப்ப (RTO) வேண்டுமா? ("ஆம், சரி" என பதிலளிக்கவும்)`;
      }
      return `Please confirm: would you like us to cancel and return this shipment to the sender (RTO)? Reply "Yes, correct" to confirm.`;
    }
  }
}
