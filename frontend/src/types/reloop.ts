export interface EvalMessageItem {
  text: string;
}

export interface EvalStartResponse {
  conversation_id: string;
  messages: EvalMessageItem[];
}

export interface EvalSendMessageResponse {
  messages: EvalMessageItem[];
}

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    requestId?: string;
  };
}

export interface ShipmentTimelineEntry {
  at: string;
  event: string;
  detail: string;
}

export interface ShipmentSummary {
  awb: string;
  brand: string;
  reasonCode: string;
  ndrStatus: string | null;
  status: string;
  paymentMode: string;
  codAmount: number;
  city: string | null;
  pincode: string | null;
  preferredLanguage: string | null;
  attemptNo: number | null;
  optedOut: boolean;
  nextAttempt: { date?: string; slot?: string } | null;
  paymentLink: string | null;
  timeline: ShipmentTimelineEntry[];
}

export type ConversationUiState =
  | "collecting_details"
  | "awaiting_confirmation"
  | "processing"
  | "resolved"
  | "opted_out"
  | "human_takeover"
  | "error_unknown";

export interface ChatMessage {
  id: string;
  sender: "assistant" | "customer" | "system";
  text: string;
  timestamp: string;
  deliveryStatus?: "sending" | "sent" | "failed";
  idempotencyKey?: string;
  errorMessage?: string;
  paymentLink?: string | null;
}

export interface ActiveSession {
  conversationId: string;
  awb: string;
  shipment: ShipmentSummary | null;
  messages: ChatMessage[];
  lastError: {
    code: string;
    message: string;
    failedText?: string;
    idempotencyKey?: string;
    unknownOutcome?: boolean;
  } | null;
  startedAt: string;
}
