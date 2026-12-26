import type {
  ChatMessage,
  ConversationUiState,
  ShipmentSummary,
} from "../types/reloop";

const URL_REGEX = /https:\/\/[^\s<>")']+/gi;

const CONFIRM_PROMPT_PATTERNS: readonly RegExp[] = [
  /reply\s+["']?yes,\s*correct["']?\s+to\s+confirm/i,
  /please\s+confirm(?:\s+the\s+updated\s+address)?:/i,
  /haan\s+sahi\s+hai["']?\s+likhein/i,
  /कृपया\s+(?:पता\s+)?पुष्टि\s+करें/u,
  /தயவுசெய்து\s+உறுதிப்படுத்தவும்|முகவரியை\s+உறுதிப்படுத்தவும்/u,
];

const OPT_OUT_PATTERNS: readonly RegExp[] = [
  /you have been opted out/i,
  /aapko opt-out kar diya gaya hai/i,
  /आपने ऑप्ट-आउट कर लिया है/u,
  /நீங்கள் விருப்ப விலகல்/u,
];

const ESCALATION_PATTERNS: readonly RegExp[] = [
  /escalating your request to our operations team/i,
  /hamari operations team ko forward/i,
  /हमारी ऑपरेशंस टीम को सौंप/u,
  /செயல்பாட்டு குழுவிற்கு இந்த கோரிக்கையை/u,
];

const CLOSED_POLITELY_PATTERNS: readonly RegExp[] = [
  /sorry for the inconvenience\. if you still need assistance/i,
  /inconvenience ke liye maafi chahte hain/i,
  /असुविधा के लिए खेद है/u,
  /சிரமத்திற்கு வருந்துகிறோம்/u,
];

const RESOLVED_MESSAGE_PATTERNS: readonly RegExp[] = [
  /reattempt has been scheduled/i,
  /delivery has been successfully scheduled/i,
  /updated address.*has been saved/i,
  /prepaid payment link has been generated/i,
  /cancellation and return|cancel and return \(rto\)/i,
  /reattempt.*confirm ho gaya hai/i,
  /updated address.*update ho gaya hai/i,
  /payment link generate ho gaya hai/i,
  /cancel aur return \(rto\) confirm kar diya gaya/i,
  /पुनः डिलीवरी.*कन्फर्म हो गई/u,
  /अपडेटेड पता.*दर्ज हो गया/u,
  /ऑर्डर रद्द.*दर्ज कर लिया गया/u,
  /ऑनलाइन भुगतान लिंक जनरेट हो गया/u,
  /மறு டெலிவரி.*உறுதி செய்யப்பட்டது/u,
  /புதிய முகவரி.*புதுப்பிக்கப்பட்டது/u,
  /ஆர்டர் ரத்து.*உறுதி செய்யப்பட்டது/u,
  /கட்டண இணைப்பு உருவாக்கப்பட்டது/u,
];

export function extractSafeHttpsUrl(text: string): string | null {
  const matches = text.match(URL_REGEX);
  if (!matches || matches.length === 0) {
    return null;
  }
  const candidate = matches[0].replace(/[.,;:!?]+$/, "");
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isMessagePendingPayment(
  text: string,
  shipment: ShipmentSummary | null
): boolean {
  if (shipment?.paymentMode.toUpperCase() === "PREPAID_PENDING") {
    return true;
  }
  return /pending until completed|abhi pending hai|अभी लंबित है|இன்னும் நிலுவையில் உள்ளது/i.test(
    text
  );
}

export function deriveConversationState(params: {
  isSending: boolean;
  messages: ChatMessage[];
  shipment: ShipmentSummary | null;
  lastError: { unknownOutcome?: boolean; code: string } | null;
}): ConversationUiState {
  const { isSending, messages, shipment, lastError } = params;

  if (isSending) {
    return "processing";
  }

  // Confirmed TMS state is the highest authority.
  if (shipment?.optedOut) {
    return "opted_out";
  }

  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.sender === "assistant");
  const lastText = lastAssistant?.text ?? "";

  if (OPT_OUT_PATTERNS.some((p) => p.test(lastText))) {
    return "opted_out";
  }

  if (ESCALATION_PATTERNS.some((p) => p.test(lastText))) {
    return "human_takeover";
  }

  if (lastError?.unknownOutcome) {
    return "error_unknown";
  }

  if (shipment) {
    const statusUpper = shipment.status.toUpperCase();
    const payUpper = shipment.paymentMode.toUpperCase();
    if (
      statusUpper === "REATTEMPT_SCHEDULED" ||
      statusUpper === "RTO_CONFIRMED" ||
      statusUpper === "DELIVERED" ||
      payUpper === "PREPAID_PENDING" ||
      payUpper === "PREPAID"
    ) {
      return "resolved";
    }
  }

  if (RESOLVED_MESSAGE_PATTERNS.some((p) => p.test(lastText))) {
    return "resolved";
  }

  if (CLOSED_POLITELY_PATTERNS.some((p) => p.test(lastText))) {
    return "human_takeover";
  }

  if (CONFIRM_PROMPT_PATTERNS.some((p) => p.test(lastText))) {
    return "awaiting_confirmation";
  }

  return "collecting_details";
}

export interface StateMeta {
  label: string;
  description: string;
  tone: "neutral" | "forest" | "amber" | "terracotta" | "slate";
  composerLocked: boolean;
}

export const STATE_META: Record<ConversationUiState, StateMeta> = {
  collecting_details: {
    label: "Collecting details",
    description: "Share how you would like us to proceed with your delivery.",
    tone: "neutral",
    composerLocked: false,
  },
  awaiting_confirmation: {
    label: "Awaiting confirmation",
    description:
      "Nothing has been submitted to the courier yet. Confirm to execute.",
    tone: "amber",
    composerLocked: false,
  },
  processing: {
    label: "Processing",
    description:
      "Checking your request and waiting for backend confirmation…",
    tone: "amber",
    composerLocked: true,
  },
  resolved: {
    label: "Resolved",
    description: "Confirmed outcome recorded for this shipment.",
    tone: "forest",
    composerLocked: true,
  },
  opted_out: {
    label: "Opted out",
    description: "Automated messages are stopped for this customer.",
    tone: "slate",
    composerLocked: true,
  },
  human_takeover: {
    label: "With operations team",
    description: "Automated replies are paused while support assists directly.",
    tone: "terracotta",
    composerLocked: true,
  },
  error_unknown: {
    label: "Unconfirmed outcome",
    description:
      "We could not verify whether the last update completed. Do not assume success.",
    tone: "terracotta",
    composerLocked: false,
  },
};

export function formatReasonLabel(reasonCode: string): string {
  switch (reasonCode.toUpperCase()) {
    case "CUSTOMER_NOT_REACHABLE":
      return "Customer unreachable";
    case "ADDRESS_ISSUE":
    case "ADDRESS_INCOMPLETE":
      return "Address issue";
    case "COD_NOT_READY":
      return "Cash not ready";
    case "CUSTOMER_REFUSED":
      return "Refused at door";
    case "FUTURE_DELIVERY_REQUESTED":
      return "Later date requested";
    default:
      return reasonCode
        .replace(/_/g, " ")
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase());
  }
}

export function formatLanguageLabel(code: string | null | undefined): string {
  switch (code) {
    case "en":
      return "English";
    case "hi":
      return "हिन्दी";
    case "hinglish":
      return "Hinglish";
    case "ta":
      return "தமிழ்";
    default:
      return "Auto";
  }
}

export function formatPaymentModeLabel(mode: string): string {
  switch (mode.toUpperCase()) {
    case "COD":
      return "Cash on Delivery";
    case "PREPAID_PENDING":
      return "Prepaid (Pending)";
    case "PREPAID":
      return "Prepaid";
    default:
      return mode;
  }
}

export function formatShipmentStatusLabel(status: string): string {
  switch (status.toUpperCase()) {
    case "NDR":
      return "Delivery failed";
    case "REATTEMPT_SCHEDULED":
      return "Reattempt scheduled";
    case "RTO_CONFIRMED":
      return "Return confirmed (RTO)";
    case "DELIVERED":
      return "Delivered";
    default:
      return status.replace(/_/g, " ");
  }
}

export function formatTimelineEventLabel(event: string): string {
  switch (event) {
    case "DELIVERY_FAILED":
      return "Delivery attempt failed";
    case "REATTEMPT_SCHEDULED":
      return "Reattempt confirmed";
    case "ADDRESS_UPDATED":
      return "Address updated";
    case "PAYMENT_LINK_SENT":
      return "Payment link issued";
    case "RTO_CONFIRMED":
      return "Return to origin confirmed";
    case "CUSTOMER_OPTED_OUT":
      return "Customer opted out";
    default:
      return event.replace(/_/g, " ").toLowerCase();
  }
}

export function formatClockTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return "";
  }
}

export function sanitizeDisplayMessage(raw: string): string {
  // Never surface internal UUIDs or bearer tokens in customer-visible error banners.
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "[ref]"
    );
}
