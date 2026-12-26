import {
  ArrowLeftRight,
  CalendarClock,
  Clock,
  CreditCard,
  ExternalLink,
  Package,
  RefreshCw,
  X,
} from "lucide-react";
import {
  STATE_META,
  extractSafeHttpsUrl,
  formatClockTime,
  formatLanguageLabel,
  formatPaymentModeLabel,
  formatReasonLabel,
  formatShipmentStatusLabel,
  formatTimelineEventLabel,
} from "../domain/conversationState";
import type { ConversationUiState, ShipmentSummary } from "../types/reloop";
import { BrandMark } from "./BrandMark";

interface ShipmentDossierProps {
  awb: string;
  shipment: ShipmentSummary | null;
  uiState: ConversationUiState;
  isOpen: boolean;
  isRefreshing: boolean;
  refreshError?: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onSwitchShipment: () => void;
  onOpenOps?: () => void;
  onOpenGuide?: () => void;
  onLogoClick?: () => void;
}

function getRailStepState(
  step: "reported" | "details" | "confirm" | "outcome",
  uiState: ConversationUiState
): "done" | "active" | "pending" | "stopped" {
  if (uiState === "opted_out") {
    return step === "reported" ? "done" : step === "outcome" ? "stopped" : "pending";
  }
  switch (step) {
    case "reported":
      return "done";
    case "details":
      if (uiState === "collecting_details") return "active";
      return "done";
    case "confirm":
      if (uiState === "awaiting_confirmation" || uiState === "processing") {
        return "active";
      }
      if (uiState === "resolved") return "done";
      if (uiState === "error_unknown" || uiState === "human_takeover") {
        return "active";
      }
      return "pending";
    case "outcome":
      if (uiState === "resolved") return "done";
      if (uiState === "human_takeover" || uiState === "error_unknown") {
        return "active";
      }
      return "pending";
  }
}

export function ShipmentDossier({
  awb,
  shipment,
  uiState,
  isOpen,
  isRefreshing,
  refreshError,
  onClose,
  onRefresh,
  onSwitchShipment,
  onOpenOps,
  onOpenGuide,
  onLogoClick,
}: ShipmentDossierProps) {
  const meta = STATE_META[uiState];
  const isPaymentPending =
    shipment?.paymentMode.toUpperCase() === "PREPAID_PENDING";
  const safePaymentLink = shipment?.paymentLink
    ? extractSafeHttpsUrl(shipment.paymentLink)
    : null;

  return (
    <>
      <div
        className="drawer-backdrop"
        data-open={isOpen}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className="dossier"
        data-open={isOpen}
        aria-label="Shipment context and recovery status"
      >
        <div className="dossier-head">
          <BrandMark
            subtitle="Delivery Support"
            onClick={onLogoClick ?? onSwitchShipment}
            title="Back to shipment selector"
          />
          <button
            type="button"
            className="btn-ghost dossier-close-btn"
            onClick={onClose}
            aria-label="Collapse shipment details"
            title="Hide sidebar"
          >
            <X size={15} />
          </button>
        </div>

        <section className="dossier-card">
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              marginBottom: 6,
            }}
          >
            <div className="dossier-eyebrow" style={{ marginBottom: 0 }}>
              Shipment dossier
            </div>
            <button
              type="button"
              className="btn-ghost"
              onClick={onRefresh}
              disabled={isRefreshing}
              aria-label="Refresh shipment status"
              style={{ padding: "3px 7px", fontSize: 11 }}
            >
              <RefreshCw size={11} className={isRefreshing ? "spin" : undefined} />
              <span>{isRefreshing ? "Syncing" : "Refresh"}</span>
            </button>
          </div>
          <h2 className="dossier-brand">
            {shipment ? shipment.brand : "Shipment reference"}
          </h2>
          <div className="dossier-awb">
            <Package size={12} aria-hidden="true" />
            <span>{awb}</span>
          </div>

          <hr className="dossier-divider" />

          {shipment ? (
            <div className="dossier-kv">
              <div className="kv-row">
                <span className="kv-label">Failure reason</span>
                <span className="kv-value">
                  {formatReasonLabel(shipment.reasonCode)}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-label">Shipment status</span>
                <span className="kv-value">
                  {formatShipmentStatusLabel(shipment.status)}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-label">Payment</span>
                <span className="kv-value">
                  {formatPaymentModeLabel(shipment.paymentMode)}
                  {shipment.paymentMode.toUpperCase() === "COD" &&
                  shipment.codAmount > 0
                    ? ` · ₹${shipment.codAmount}`
                    : ""}
                </span>
              </div>
              {(shipment.city || shipment.pincode) && (
                <div className="kv-row">
                  <span className="kv-label">Destination</span>
                  <span className="kv-value kv-value-mono">
                    {[shipment.city, shipment.pincode]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </div>
              )}
              <div className="kv-row">
                <span className="kv-label">Language</span>
                <span className="kv-value">
                  {formatLanguageLabel(shipment.preferredLanguage)}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-label">Thread state</span>
                <span className="kv-value">{meta.label}</span>
              </div>
            </div>
          ) : (
            <p className="dossier-meta-note">
              Shipment metadata is unavailable right now. Conversation updates
              continue directly through Reloop.
            </p>
          )}

          {refreshError ? (
            <p
              className="dossier-meta-note"
              role="alert"
              style={{ color: "var(--tone-terracotta)", marginTop: 8 }}
            >
              {refreshError}
            </p>
          ) : null}

          {shipment?.nextAttempt?.date ? (
            <div className="next-delivery-box">
              <CalendarClock size={16} aria-hidden="true" />
              <div>
                <div className="next-delivery-title">Next delivery attempt</div>
                <div className="next-delivery-value">
                  {shipment.nextAttempt.date}
                  {shipment.nextAttempt.slot
                    ? ` · ${shipment.nextAttempt.slot}`
                    : ""}
                </div>
              </div>
            </div>
          ) : null}

          {safePaymentLink ? (
            <div className="payment-box">
              <div className="payment-box-title">
                <CreditCard size={14} aria-hidden="true" />
                <span>
                  {isPaymentPending
                    ? "Payment pending"
                    : "Prepaid payment link"}
                </span>
              </div>
              <p className="payment-box-note">
                {isPaymentPending
                  ? "Payment remains pending until completed through the link below."
                  : "Issued by the courier for this shipment."}
              </p>
              <a
                href={safePaymentLink}
                target="_blank"
                rel="noopener noreferrer"
                className="payment-link-btn"
              >
                <span>Open payment link</span>
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>
          ) : null}
        </section>

        <section className="dossier-card">
          <div className="dossier-eyebrow">Recovery progress</div>
          <div className="status-rail">
            <div
              className="rail-step"
              data-state={getRailStepState("reported", uiState)}
            >
              <span className="rail-dot" aria-hidden="true" />
              <span className="rail-label">Failed delivery reported</span>
            </div>
            <div
              className="rail-step"
              data-state={getRailStepState("details", uiState)}
            >
              <span className="rail-dot" aria-hidden="true" />
              <span className="rail-label">Resolution details</span>
            </div>
            <div
              className="rail-step"
              data-state={getRailStepState("confirm", uiState)}
            >
              <span className="rail-dot" aria-hidden="true" />
              <span className="rail-label">Customer confirmation</span>
            </div>
            <div
              className="rail-step"
              data-state={getRailStepState("outcome", uiState)}
            >
              <span className="rail-dot" aria-hidden="true" />
              <span className="rail-label">
                {uiState === "opted_out"
                  ? "Opted out of contact"
                  : uiState === "human_takeover"
                    ? "Operations follow-up"
                    : "Confirmed in TMS"}
              </span>
            </div>
          </div>
        </section>

        {shipment && shipment.timeline.length > 0 ? (
          <section className="dossier-card">
            <div className="dossier-eyebrow" style={{ marginBottom: 0 }}>
              Courier timeline
            </div>
            <div className="timeline-list">
              {shipment.timeline.map((item, idx) => (
                <div className="timeline-item" key={`${item.event}-${idx}`}>
                  <span className="timeline-item-event">
                    {formatTimelineEventLabel(item.event)}
                  </span>
                  <span className="timeline-item-meta">
                    <Clock
                      size={10}
                      style={{ verticalAlign: "-1px", marginRight: 4 }}
                      aria-hidden="true"
                    />
                    {formatClockTime(item.at) || item.at.slice(0, 16)}
                  </span>
                </div>
              ))}
            </div>
          </section>
        ) : null}

        <div className="dossier-footer">
          <button
            type="button"
            className="btn-ghost"
            onClick={onSwitchShipment}
            style={{ width: "100%", justifyContent: "center" }}
          >
            <ArrowLeftRight size={13} aria-hidden="true" />
            <span>Switch shipment</span>
          </button>
          <div style={{ display: "flex", gap: 6 }}>
            {onOpenOps ? (
              <button
                type="button"
                className="btn-ghost"
                onClick={onOpenOps}
                style={{ flex: 1, justifyContent: "center" }}
              >
                <span>Operations</span>
              </button>
            ) : null}
            {onOpenGuide ? (
              <button
                type="button"
                className="btn-ghost"
                onClick={onOpenGuide}
                style={{ flex: 1, justifyContent: "center" }}
              >
                <span>Quick guide</span>
              </button>
            ) : null}
          </div>
          <p className="dossier-meta-note">
            Updates are marked resolved only after confirmed backend write-back.
          </p>
        </div>
      </aside>
    </>
  );
}
