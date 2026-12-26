import { useState, type FormEvent } from "react";
import {
  AlertCircle,
  ArrowRight,
  CalendarClock,
  Compass,
  CreditCard,
  Globe,
  MapPin,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import {
  formatLanguageLabel,
  formatReasonLabel,
} from "../domain/conversationState";
import type { BackendHealthStatus } from "../api/reloopClient";
import type { ShipmentSummary } from "../types/reloop";
import { BrandMark } from "./BrandMark";
import { GuideOverlay, type GuideStep } from "./GuideOverlay";

const CUSTOMER_GUIDE_STEPS: GuideStep[] = [
  {
    title: "Select a shipment to resolve",
    body: "Enter your AWB number or pick an open NDR case on the right. Credentials stay strictly on the server and are never loaded into your browser.",
  },
  {
    title: "Tell Reloop what needs fixing",
    body: "Reschedule delivery (excluding Sundays), share a complete address with landmark and 6-digit pincode, switch COD to a prepaid link, or send STOP anytime.",
    tip: "Replies work naturally in English, हिन्दी, Hinglish, and தமிழ்.",
  },
  {
    title: "Nothing changes until you confirm",
    body: "Before sending any update to the courier, Reloop asks for explicit confirmation and only marks the case resolved after verified writeback.",
  },
];

interface EntryScreenProps {
  health: BackendHealthStatus | null;
  demoShipments: ShipmentSummary[];
  bridgeAvailable: boolean;
  isLoadingList: boolean;
  isStarting: boolean;
  startError: string | null;
  onStartWithAwb: (awb: string, summary?: ShipmentSummary) => void;
  onRefreshList: () => void;
  onRetryHealth?: () => void;
  onOpenOps?: () => void;
  onLogoClick?: () => void;
}

export function EntryScreen({
  health,
  demoShipments,
  bridgeAvailable,
  isLoadingList,
  isStarting,
  startError,
  onStartWithAwb,
  onRefreshList,
  onRetryHealth,
  onOpenOps,
  onLogoClick,
}: EntryScreenProps) {
  const [awbInput, setAwbInput] = useState("");
  const [guideOpenCount, setGuideOpenCount] = useState(0);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = awbInput.trim();
    if (!trimmed || isStarting) return;
    const match = demoShipments.find(
      (s) => s.awb.toLowerCase() === trimmed.toLowerCase()
    );
    onStartWithAwb(trimmed, match);
  }

  const healthLabel = !health
    ? "Checking API…"
    : health.healthy && health.ready
      ? "Backend ready"
      : health.healthy
        ? "Database offline"
        : "Backend unreachable";
  const healthState = !health
    ? "loading"
    : health.healthy && health.ready
      ? "online"
      : "offline";

  return (
    <div className="entry-shell">
      <section className="entry-brand-panel on-rail">
        <BrandMark
          subtitle="Delivery Rescue"
          onClick={onLogoClick}
          title="Reloop — Delivery Rescue home"
        />

        <div className="entry-hero">
          <div className="entry-eyebrow">
            <ShieldCheck size={13} aria-hidden="true" />
            <span>Verified courier write-back</span>
          </div>
          <h1 className="entry-title">
            Missed delivery? Resolve it in under a minute.
          </h1>
          <p className="entry-lead">
            Pick a delivery slot, verify a landmark and pincode, or switch cash
            on delivery to prepaid. Every change is confirmed with the courier
            before marking it complete.
          </p>

          <div className="entry-capabilities">
            <div className="entry-cap">
              <CalendarClock size={15} aria-hidden="true" />
              <span>Slot rescheduling (today–3 days, no Sundays)</span>
            </div>
            <div className="entry-cap">
              <MapPin size={15} aria-hidden="true" />
              <span>Address &amp; live pincode serviceability check</span>
            </div>
            <div className="entry-cap">
              <CreditCard size={15} aria-hidden="true" />
              <span>COD to prepaid payment link</span>
            </div>
            <div className="entry-cap">
              <Globe size={15} aria-hidden="true" />
              <span>English, हिन्दी, Hinglish &amp; தமிழ்</span>
            </div>
          </div>
        </div>

        <div className="entry-panel-footer">
          <span>Dellivery NDR Rescue Workbench</span>
          <button
            type="button"
            className="ops-nav-btn"
            style={{ width: "auto", padding: "5px 9px" }}
            onClick={() => setGuideOpenCount((c) => c + 1)}
          >
            <Compass size={13} aria-hidden="true" />
            <span>Quick guide</span>
          </button>
        </div>
      </section>

      <main className="entry-main-panel">
        <header className="entry-topbar">
          {onOpenOps ? (
            <button type="button" className="btn-ghost" onClick={onOpenOps}>
              Operations Console
            </button>
          ) : null}
          <div className="health-chip" aria-live="polite">
            <span className="health-dot" data-state={healthState} />
            <span>{healthLabel}</span>
            {healthState === "offline" && onRetryHealth ? (
              <button
                type="button"
                className="retry-inline-btn"
                onClick={onRetryHealth}
                style={{ marginLeft: 4 }}
              >
                Retry
              </button>
            ) : null}
          </div>
        </header>

        <section className="entry-card" aria-label="Start delivery support">
          <h2 className="entry-card-title">Open a shipment</h2>
          <p className="entry-card-desc">
            Enter an AWB reference or select an open NDR case below.
          </p>

          <div className="dev-notice">
            <ShieldCheck size={14} aria-hidden="true" />
            <span>
              Server-backed demo session: TMS credentials stay strictly on the
              server and never reach the browser.
            </span>
          </div>

          {startError ? (
            <div className="inline-error" role="alert">
              <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{startError}</span>
            </div>
          ) : null}

          <form className="awb-form" onSubmit={handleSubmit}>
            <input
              type="text"
              className="awb-input"
              placeholder="Enter shipment AWB"
              value={awbInput}
              onChange={(e) => setAwbInput(e.target.value)}
              aria-label="Shipment AWB number"
              autoComplete="off"
              disabled={isStarting}
            />
            <button
              type="submit"
              className="btn-primary"
              disabled={isStarting || !awbInput.trim()}
            >
              <span>{isStarting ? "Starting…" : "Start chat"}</span>
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          </form>

          <div className="picker-header">
            <span className="picker-label">Open NDR cases</span>
            <button
              type="button"
              className="btn-ghost"
              onClick={onRefreshList}
              disabled={isLoadingList || isStarting}
              style={{ padding: "4px 9px", fontSize: 11.5 }}
            >
              <RefreshCw size={11} className={isLoadingList ? "spin" : undefined} />
              <span>{isLoadingList ? "Loading…" : "Refresh"}</span>
            </button>
          </div>

          {isLoadingList ? (
            <div className="picker-empty">
              Loading open NDR shipments…
            </div>
          ) : !bridgeAvailable ? (
            <div className="picker-empty">
              Demo shipment list is unavailable. Enter an AWB manually or try
              again when the demo BFF is enabled.
              <div style={{ marginTop: 10 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={onRefreshList}
                  disabled={isLoadingList}
                >
                  <RefreshCw size={12} />
                  <span>Try again</span>
                </button>
              </div>
            </div>
          ) : demoShipments.length === 0 ? (
            <div className="picker-empty">No open NDR shipments returned.</div>
          ) : (
            <div className="shipment-list">
              {demoShipments.map((item) => (
                <button
                  key={item.awb}
                  type="button"
                  className="shipment-row"
                  disabled={isStarting}
                  onClick={() => onStartWithAwb(item.awb, item)}
                >
                  <div className="shipment-row-main">
                    <div className="shipment-row-top">
                      <span className="shipment-row-brand">{item.brand}</span>
                      <span className="shipment-row-awb">{item.awb}</span>
                    </div>
                    <div className="shipment-row-meta">
                      <span>{formatReasonLabel(item.reasonCode)}</span>
                      <span>·</span>
                      <span>
                        {item.paymentMode}
                        {item.paymentMode === "COD" && item.codAmount > 0
                          ? ` ₹${item.codAmount}`
                          : ""}
                      </span>
                      {item.city ? (
                        <>
                          <span>·</span>
                          <span>{item.city}</span>
                        </>
                      ) : null}
                      {item.preferredLanguage ? (
                        <span className="lang-tag">
                          {formatLanguageLabel(item.preferredLanguage)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <ArrowRight
                    size={15}
                    style={{ color: "var(--accent)", flexShrink: 0 }}
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
          )}
        </section>
      </main>

      <GuideOverlay
        key={`customer-guide-${guideOpenCount}`}
        storageKey="reloop.guide.v1.customer"
        label="Customer guide"
        steps={CUSTOMER_GUIDE_STEPS}
        forceOpen={guideOpenCount > 0}
      />
    </div>
  );
}
