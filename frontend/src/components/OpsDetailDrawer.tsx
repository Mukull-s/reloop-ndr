import { useEffect, useState } from "react";
import {
  AlertCircle,
  ExternalLink,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  extractSafeHttpsUrl,
  formatClockTime,
  formatLanguageLabel,
  formatPaymentModeLabel,
  formatReasonLabel,
  formatShipmentStatusLabel,
  formatTimelineEventLabel,
} from "../domain/conversationState";
import type {
  OpsConversationDetail,
  OpsWritebackStatus,
} from "../types/ops";

const TERMINAL_STATES = new Set([
  "RESOLVED",
  "OPTED_OUT",
  "CLOSED_POLITELY",
  "HUMAN_TAKEOVER",
  "HANDED_TO_OPS",
]);

function writebackTone(
  status: OpsWritebackStatus
): "forest" | "amber" | "terracotta" | "slate" {
  switch (status) {
    case "confirmed":
      return "forest";
    case "unknown":
      return "amber";
    case "failed":
      return "terracotta";
    case "pending":
      return "slate";
  }
}

function conversationTone(
  state: string
): "forest" | "amber" | "terracotta" | "slate" {
  if (state === "RESOLVED") return "forest";
  if (state === "HUMAN_TAKEOVER" || state === "HANDED_TO_OPS") {
    return "terracotta";
  }
  if (state === "OPTED_OUT" || state === "CLOSED_POLITELY") return "slate";
  if (state === "AWAITING_CONFIRMATION" || state === "WRITEBACK_PENDING") {
    return "amber";
  }
  return "slate";
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Intl.DateTimeFormat("en-IN", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

interface OpsDetailDrawerProps {
  detail: OpsConversationDetail | null;
  isLoading: boolean;
  error: string | null;
  isTakingOver: boolean;
  takeoverError: string | null;
  onRetry?: () => void;
  onClose: () => void;
  onConfirmTakeover: (conversationId: string) => void;
}

export function OpsDetailDrawer({
  detail,
  isLoading,
  error,
  isTakingOver,
  takeoverError,
  onRetry,
  onClose,
  onConfirmTakeover,
}: OpsDetailDrawerProps) {
  const [confirming, setConfirming] = useState(false);

  const conv = detail?.conversation;
  const isTerminal = conv ? TERMINAL_STATES.has(conv.state) : true;
  const isTakeover = conv?.state === "HUMAN_TAKEOVER";

  // Reset inline takeover confirmation whenever the selected conversation changes.
  useEffect(() => {
    setConfirming(false);
  }, [conv?.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div
        className="ops-drawer-backdrop"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        className="ops-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Conversation operations detail"
      >
        <header className="ops-drawer-header">
          <div>
            <div className="dossier-eyebrow">Operations detail</div>
            <h2 className="ops-drawer-title">
              {detail ? `${detail.shipment.brand} · ${detail.shipment.awb}` : "Loading case…"}
            </h2>
            {conv ? (
              <div style={{ marginTop: 6, display: "flex", gap: 6, flexWrap: "wrap" }}>
                <span className="ops-badge" data-tone={conversationTone(conv.state)}>
                  {conv.state.replace(/_/g, " ")}
                </span>
                {detail ? (
                  <span className="ops-badge" data-tone="slate">
                    {formatReasonLabel(detail.shipment.reasonCode)}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="btn-ghost"
            onClick={onClose}
            aria-label="Close detail panel"
          >
            <X size={15} />
          </button>
        </header>

        <div className="ops-drawer-body">
          {isLoading ? (
            <div className="ops-empty">Loading conversation records…</div>
          ) : error ? (
            <div
              className="inline-error"
              role="alert"
              style={{ justifyContent: "space-between", alignItems: "center" }}
            >
              <span style={{ display: "inline-flex", alignItems: "flex-start", gap: 8 }}>
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{error}</span>
              </span>
              {onRetry ? (
                <button type="button" className="btn-ghost" onClick={onRetry}>
                  Retry
                </button>
              ) : null}
            </div>
          ) : detail && conv ? (
            <>
              {/* Human takeover */}
              <section className="ops-section">
                <h3 className="ops-section-title">Human takeover &amp; automation</h3>
                {takeoverError ? (
                  <div className="inline-error" role="alert">
                    <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span>{takeoverError}</span>
                  </div>
                ) : null}

                {isTakeover ? (
                  <div className="ops-takeover-bar">
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <ShieldAlert
                        size={17}
                        style={{ color: "var(--tone-terracotta)", flexShrink: 0 }}
                      />
                      <div>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>
                          Takeover active — automation stopped
                        </div>
                        <div className="ops-sub-meta">
                          Owner: {conv.takenOverBy || "ops"} ·{" "}
                          {formatDateTime(conv.humanTakeoverAt)}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : isTerminal ? (
                  <div className="ops-takeover-bar">
                    <span className="ops-sub-meta" style={{ fontSize: 12.5 }}>
                      Conversation is in terminal state{" "}
                      <strong>{conv.state.replace(/_/g, " ")}</strong>. Automated
                      replies are stopped; takeover is only available on active cases.
                    </span>
                  </div>
                ) : confirming ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
                      Stop automated replies permanently and assign this case to
                      your authenticated server-side operator identity?
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        type="button"
                        className="btn-danger-solid"
                        disabled={isTakingOver}
                        onClick={() => {
                          setConfirming(false);
                          onConfirmTakeover(conv.id);
                        }}
                      >
                        <ShieldAlert size={13} />
                        <span>
                          {isTakingOver ? "Taking over…" : "Confirm takeover"}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        disabled={isTakingOver}
                        onClick={() => setConfirming(false)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="ops-takeover-bar">
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <ShieldCheck
                        size={16}
                        style={{ color: "var(--accent)", flexShrink: 0 }}
                      />
                      <span style={{ fontSize: 12.5, color: "var(--ink-secondary)" }}>
                        Automated handling is currently eligible on this thread.
                      </span>
                    </div>
                    <button
                      type="button"
                      className="btn-danger-outline"
                      disabled={isTakingOver}
                      onClick={() => setConfirming(true)}
                    >
                      <ShieldAlert size={13} />
                      <span>Take over</span>
                    </button>
                  </div>
                )}
              </section>

              {/* Safe Shipment Context */}
              <section className="ops-section">
                <h3 className="ops-section-title">Safe shipment summary</h3>
                <div className="ops-kv-grid">
                  <div>
                    <div className="kv-label">Payment mode</div>
                    <div className="kv-value" style={{ textAlign: "left" }}>
                      {formatPaymentModeLabel(detail.shipment.paymentMode)}
                      {detail.shipment.paymentMode === "COD" &&
                      detail.shipment.codAmount > 0
                        ? ` · ₹${detail.shipment.codAmount}`
                        : ""}
                    </div>
                  </div>
                  <div>
                    <div className="kv-label">TMS status</div>
                    <div className="kv-value" style={{ textAlign: "left" }}>
                      {formatShipmentStatusLabel(detail.shipment.tmsStatus)}
                    </div>
                  </div>
                  <div>
                    <div className="kv-label">Destination</div>
                    <div className="kv-value kv-value-mono" style={{ textAlign: "left" }}>
                      {detail.shipment.city} · {detail.shipment.pincode}
                    </div>
                  </div>
                  <div>
                    <div className="kv-label">Language / Attempt</div>
                    <div className="kv-value" style={{ textAlign: "left" }}>
                      {formatLanguageLabel(conv.language || detail.shipment.preferredLanguage)} · Attempt{" "}
                      {conv.attemptNo ?? detail.shipment.attemptNo}
                    </div>
                  </div>
                </div>
                {detail.shipment.courierRemark ? (
                  <div style={{ marginTop: 10, fontSize: 12, color: "var(--ink-secondary)" }}>
                    <strong>Courier remark:</strong> {detail.shipment.courierRemark}
                  </div>
                ) : null}
                <div className="ops-sub-meta" style={{ marginTop: 8 }}>
                  Phone numbers and raw street addresses are omitted by policy.
                </div>
              </section>

              {/* Proposed Action & Outcomes */}
              <section className="ops-section">
                <h3 className="ops-section-title">Proposed action &amp; outcomes</h3>
                {conv.pendingAction ? (
                  <div className="ops-wb-card" style={{ marginBottom: 10 }}>
                    <div className="ops-wb-head">
                      <strong>
                        {String(conv.pendingAction.action) === "address_update_draft"
                          ? "Collecting address details"
                          : `Pending: ${String(conv.pendingAction.action ?? "action").replace(/_/g, " ")}`}
                      </strong>
                      <span className="ops-badge" data-tone="amber">
                        {conv.state === "AWAITING_CONFIRMATION"
                          ? "Awaiting customer confirmation"
                          : String(conv.pendingAction.action) === "address_update_draft"
                            ? "Draft"
                            : "Recorded"}
                      </span>
                    </div>
                    {Object.entries(conv.pendingAction).filter(([k]) => k !== "action").length > 0 ? (
                      <div className="ops-sub-meta">
                        {Object.entries(conv.pendingAction)
                          .filter(([k]) => k !== "action")
                          .map(([k, v]) => `${k}: ${String(v)}`)
                          .join(" · ")}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="ops-sub-meta" style={{ marginBottom: 10 }}>
                    No pending action stored on this conversation.
                  </div>
                )}

                {detail.outcomes.length === 0 ? (
                  <div className="ops-sub-meta">No outcome rows persisted yet.</div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {detail.outcomes.map((o) => (
                      <div className="ops-wb-card" key={o.id}>
                        <div className="ops-wb-head">
                          <strong>{o.outcomeType.replace(/_/g, " ")}</strong>
                          <span
                            className="ops-badge"
                            data-tone={o.confirmedAt ? "forest" : "amber"}
                          >
                            {o.confirmedAt ? "Confirmed" : "Unconfirmed"}
                          </span>
                        </div>
                        <div className="ops-sub-meta">
                          Validation: {o.validationStatus} · Confirmed at:{" "}
                          {formatDateTime(o.confirmedAt)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* TMS Writeback Operations */}
              <section className="ops-section">
                <h3 className="ops-section-title">TMS writeback operations</h3>
                {detail.writebacks.length === 0 ? (
                  <div className="ops-sub-meta">No TMS writebacks executed.</div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {detail.writebacks.map((wb) => {
                      const paymentLink =
                        wb.externalRef &&
                        typeof wb.externalRef.payment_link === "string"
                          ? extractSafeHttpsUrl(wb.externalRef.payment_link)
                          : null;
                      return (
                        <div className="ops-wb-card" key={wb.id}>
                          <div className="ops-wb-head">
                            <strong>{wb.operationType.replace(/_/g, " ")}</strong>
                            <span
                              className="ops-badge"
                              data-tone={writebackTone(wb.status)}
                            >
                              {wb.status === "unknown"
                                ? "Unknown — needs review"
                                : wb.status}
                            </span>
                          </div>
                          <div className="ops-sub-meta">
                            Attempts: {wb.attemptCount}
                            {wb.lastErrorCode ? ` · Error: ${wb.lastErrorCode}` : ""} ·{" "}
                            {formatDateTime(wb.updatedAt)}
                          </div>
                          {paymentLink ? (
                            <a
                              href={paymentLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="payment-link-btn"
                              style={{ alignSelf: "flex-start", marginTop: 4 }}
                            >
                              <span>Payment link (pending)</span>
                              <ExternalLink size={11} />
                            </a>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Redacted Messages */}
              <section className="ops-section">
                <h3 className="ops-section-title">
                  Conversation timeline ({detail.messages.length} messages)
                </h3>
                {detail.messages.length === 0 ? (
                  <div className="ops-sub-meta">No messages recorded.</div>
                ) : (
                  <div className="ops-msg-list">
                    {detail.messages.map((m) => (
                      <div
                        className="ops-msg"
                        data-direction={m.direction}
                        key={m.id}
                      >
                        <div className="ops-msg-head">
                          <span>
                            #{m.seq} · {m.senderType}
                            {m.language ? ` (${m.language})` : ""}
                          </span>
                          <span>
                            {formatClockTime(m.createdAt)}
                            {m.llmTokensIn != null
                              ? ` · ${m.llmTokensIn}/${m.llmTokensOut ?? 0} tok`
                              : ""}
                          </span>
                        </div>
                        <div>{m.text}</div>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Shipment Event Timeline */}
              <section className="ops-section">
                <h3 className="ops-section-title">Shipment event timeline</h3>
                {detail.events.length === 0 ? (
                  <div className="ops-sub-meta">No events logged yet.</div>
                ) : (
                  <div className="timeline-list">
                    {detail.events.map((ev) => (
                      <div className="timeline-item" key={ev.id}>
                        <span className="timeline-item-event">
                          {formatTimelineEventLabel(ev.eventType)}
                        </span>
                        <span style={{ fontSize: 12, color: "var(--ink-secondary)" }}>
                          {ev.description}
                        </span>
                        <span className="timeline-item-meta">
                          {ev.source} · {formatDateTime(ev.createdAt)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          ) : null}
        </div>
      </aside>
    </>
  );
}
