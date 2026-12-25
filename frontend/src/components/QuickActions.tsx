import {
  Calendar,
  Check,
  CreditCard,
  MapPin,
  OctagonX,
  RotateCcw,
  X,
} from "lucide-react";
import type { ConversationUiState } from "../types/reloop";

interface QuickActionsProps {
  uiState: ConversationUiState;
  disabled: boolean;
  onPrefill: (text: string) => void;
  onSendDirect: (text: string) => void;
}

export function QuickActions({
  uiState,
  disabled,
  onPrefill,
  onSendDirect,
}: QuickActionsProps) {
  if (uiState === "opted_out" || uiState === "human_takeover") {
    return null;
  }

  if (uiState === "awaiting_confirmation") {
    return (
      <div className="quick-actions" aria-label="Confirmation choices">
        <button
          type="button"
          className="chip-btn"
          data-variant="confirm"
          disabled={disabled}
          onClick={() => onSendDirect("Yes, correct")}
        >
          <Check size={13} aria-hidden="true" />
          <span>Yes, confirm</span>
        </button>
        <button
          type="button"
          className="chip-btn"
          data-variant="reject"
          disabled={disabled}
          onClick={() => onSendDirect("No, wrong")}
        >
          <X size={13} aria-hidden="true" />
          <span>No, change details</span>
        </button>
        <button
          type="button"
          className="chip-btn"
          data-variant="stop"
          disabled={disabled}
          onClick={() => onSendDirect("STOP")}
        >
          <OctagonX size={13} aria-hidden="true" />
          <span>STOP</span>
        </button>
      </div>
    );
  }

  return (
    <div className="quick-actions" aria-label="Suggested actions">
      <button
        type="button"
        className="chip-btn"
        disabled={disabled}
        onClick={() => onPrefill("Please deliver tomorrow morning.")}
      >
        <Calendar size={12} aria-hidden="true" />
        <span>Reschedule</span>
      </button>
      <button
        type="button"
        className="chip-btn"
        disabled={disabled}
        onClick={() =>
          onPrefill(
            "Please update my address to Flat ___, ___, near ___, Bengaluru 560038"
          )
        }
      >
        <MapPin size={12} aria-hidden="true" />
        <span>Fix address</span>
      </button>
      <button
        type="button"
        className="chip-btn"
        disabled={disabled}
        onClick={() => onPrefill("I want to pay online instead of COD.")}
      >
        <CreditCard size={12} aria-hidden="true" />
        <span>Pay online</span>
      </button>
      <button
        type="button"
        className="chip-btn"
        disabled={disabled}
        onClick={() => onPrefill("I don't want this order anymore, please cancel and return it.")}
      >
        <RotateCcw size={12} aria-hidden="true" />
        <span>Cancel order</span>
      </button>
      <button
        type="button"
        className="chip-btn"
        data-variant="stop"
        disabled={disabled}
        onClick={() => onSendDirect("STOP")}
      >
        <OctagonX size={12} aria-hidden="true" />
        <span>STOP</span>
      </button>
    </div>
  );
}
