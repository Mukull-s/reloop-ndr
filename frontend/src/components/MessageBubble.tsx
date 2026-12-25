import { AlertCircle, CreditCard, ExternalLink, RotateCcw } from "lucide-react";
import {
  extractSafeHttpsUrl,
  formatClockTime,
  isMessagePendingPayment,
} from "../domain/conversationState";
import type { ChatMessage, ShipmentSummary } from "../types/reloop";

interface MessageBubbleProps {
  message: ChatMessage;
  shipment: ShipmentSummary | null;
  isBusy: boolean;
  onRetryMessage?: (message: ChatMessage) => void;
}

export function MessageBubble({
  message,
  shipment,
  isBusy,
  onRetryMessage,
}: MessageBubbleProps) {
  const realPaymentLink =
    message.sender === "assistant"
      ? message.paymentLink ?? extractSafeHttpsUrl(message.text)
      : null;
  const pendingPayment =
    realPaymentLink !== null
      ? isMessagePendingPayment(message.text, shipment)
      : false;

  return (
    <div
      className="message-row"
      data-sender={message.sender}
      data-status={message.deliveryStatus ?? "sent"}
    >
      {message.sender === "assistant" ? (
        <span className="message-sender-label">Reloop Assistant</span>
      ) : null}

      <div className="message-bubble">{message.text}</div>

      {realPaymentLink ? (
        <div className="inline-payment-card">
          <div className="inline-payment-head">
            <CreditCard size={13} aria-hidden="true" />
            <span>
              {pendingPayment ? "Payment pending until completed" : "Payment link"}
            </span>
          </div>
          <p className="inline-payment-note">
            {pendingPayment
              ? "Opening the link does not mark the order paid. Payment stays pending until completed."
              : "Use the link issued by your courier."}
          </p>
          <a
            href={realPaymentLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-payment-url"
          >
            <span>{realPaymentLink}</span>
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        </div>
      ) : null}

      {message.sender !== "system" ? (
        <div className="message-meta">
          <span>{formatClockTime(message.timestamp)}</span>
          {message.sender === "customer" &&
          message.deliveryStatus === "sending" ? (
            <span>Sending…</span>
          ) : null}
          {message.sender === "customer" &&
          message.deliveryStatus === "failed" ? (
            <>
              <span
                style={{
                  color: "var(--tone-terracotta)",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                <AlertCircle size={11} aria-hidden="true" />
                {message.errorMessage || "Not confirmed"}
              </span>
              {onRetryMessage ? (
                <button
                  type="button"
                  className="retry-inline-btn"
                  disabled={isBusy}
                  onClick={() => onRetryMessage(message)}
                >
                  <RotateCcw size={11} aria-hidden="true" />
                  Retry
                </button>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
