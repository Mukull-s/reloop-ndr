import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Compass,
  Info,
  LayoutDashboard,
  Lock,
  LogOut,
  MessageSquare,
  Package,
  PanelLeft,
  PanelLeftClose,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  fetchOpsAuthStatus,
  fetchOpsConversationDetail,
  fetchOpsMetrics,
  fetchOpsShipments,
  initiateOpsTakeover,
  loginOps,
  logoutOps,
} from "../api/opsClient";
import { ApiClientError } from "../api/reloopClient";
import {
  formatPaymentModeLabel,
  formatReasonLabel,
} from "../domain/conversationState";
import type {
  OpsConversationDetail,
  OpsMetrics,
  OpsShipmentListItem,
  OpsShipmentQueryParams,
} from "../types/ops";
import { BrandMark } from "./BrandMark";
import { GuideOverlay, type GuideStep } from "./GuideOverlay";
import { OpsDetailDrawer } from "./OpsDetailDrawer";

type OpsTab = "overview" | "shipments" | "escalations";

const OPS_RAIL_PREF_KEY = "reloop.ui.opsRailOpen";

function readOpsRailPreference(): boolean {
  if (typeof window === "undefined") return true;
  if (window.innerWidth <= 860) return false;
  try {
    const saved = localStorage.getItem(OPS_RAIL_PREF_KEY);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    // ignore
  }
  return true;
}

const OPS_GUIDE_STEPS: GuideStep[] = [
  {
    title: "Welcome to Reloop Dispatch",
    body: "This desk tracks real NDR shipments, verified courier writebacks, and customer recovery threads directly from PostgreSQL.",
    tip: "Confirmed rescues only count reattempt, address update, or prepaid conversion writebacks — never opt-outs or unconfirmed timeouts.",
  },
  {
    title: "Read the Overview in 3 seconds",
    body: "Start with the Rescue Rate bar and the three core stat cards. Below them, 'Needs attention' surfaces cases waiting on action while 'Writeback health' tracks courier confirmation status.",
  },
  {
    title: "Inspect any shipment cleanly",
    body: "Switch to Shipments to search by AWB, filter by reason or status, and click any row to inspect the redacted conversation, proposed action, and courier timeline.",
  },
  {
    title: "Take over when a human is needed",
    body: "Open Escalations or any active thread and click 'Take over'. Automation stops permanently and your server-side operator identity is logged.",
    tip: "You can replay this guide anytime using the Guide button in the left navigation rail.",
  },
];

function formatDuration(minutes: number | null): string {
  if (minutes === null) return "—";
  if (minutes < 1) {
    return `${Math.round(minutes * 60)}s`;
  }
  return `${minutes.toFixed(1)}m`;
}

function formatShortTime(iso: string): string {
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

function resolutionTone(
  status: string
): "forest" | "amber" | "terracotta" | "slate" {
  if (status === "rescued" || status === "resolved") return "forest";
  if (status === "writeback_unknown" || status === "pending") return "amber";
  if (status === "escalated" || status === "writeback_failed") {
    return "terracotta";
  }
  return "slate";
}

function writebackTone(
  status: string
): "forest" | "amber" | "terracotta" | "slate" {
  if (status === "confirmed") return "forest";
  if (status === "unknown") return "amber";
  if (status === "failed") return "terracotta";
  return "slate";
}

interface OpsConsoleProps {
  onSwitchToCustomer: () => void;
}

export function OpsConsole({ onSwitchToCustomer }: OpsConsoleProps) {
  const [authState, setAuthState] = useState<"checking" | "authenticated" | "signed_out">("checking");
  const [operatorId, setOperatorId] = useState<string | null>(null);
  const [passcodeInput, setPasscodeInput] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<OpsTab>("overview");
  const [railOpen, setRailOpen] = useState<boolean>(() => readOpsRailPreference());
  const [guideOpenCount, setGuideOpenCount] = useState(0);

  const toggleRail = useCallback((next: boolean) => {
    setRailOpen(next);
    if (typeof window !== "undefined" && window.innerWidth > 860) {
      try {
        localStorage.setItem(OPS_RAIL_PREF_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && railOpen && window.innerWidth <= 860) {
        setRailOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [railOpen]);
  const [metrics, setMetrics] = useState<OpsMetrics | null>(null);
  const [metricsLoading, setMetricsLoading] = useState(true);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [showDefs, setShowDefs] = useState(false);

  const [query, setQuery] = useState<OpsShipmentQueryParams>({
    search: "",
    reasonCode: "all",
    paymentMode: "all",
    status: "all",
    sortBy: "lastActivity",
    sortDir: "desc",
    page: 1,
    perPage: 15,
  });
  const [searchInput, setSearchInput] = useState("");
  const [rows, setRows] = useState<OpsShipmentListItem[]>([]);
  const [pagination, setPagination] = useState({
    page: 1,
    perPage: 15,
    total: 0,
    totalPages: 1,
  });
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedConvId, setSelectedConvId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OpsConversationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [isTakingOver, setIsTakingOver] = useState(false);
  const [takeoverError, setTakeoverError] = useState<string | null>(null);

  const loadMetrics = useCallback(async () => {
    setMetricsLoading(true);
    setMetricsError(null);
    try {
      const data = await fetchOpsMetrics();
      setMetrics(data);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setAuthState("signed_out");
        setOperatorId(null);
        return;
      }
      setMetricsError(
        err instanceof ApiClientError ? err.message : "Failed to load metrics."
      );
    } finally {
      setMetricsLoading(false);
    }
  }, []);

  const loadShipments = useCallback(async (params: OpsShipmentQueryParams) => {
    setListLoading(true);
    setListError(null);
    try {
      const res = await fetchOpsShipments(params);
      setRows(res.items);
      setPagination(res.pagination);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setAuthState("signed_out");
        setOperatorId(null);
        return;
      }
      setListError(
        err instanceof ApiClientError
          ? err.message
          : "Failed to load shipment queue."
      );
    } finally {
      setListLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (convId: string) => {
    setDetailLoading(true);
    setDetailError(null);
    setTakeoverError(null);
    try {
      const data = await fetchOpsConversationDetail(convId);
      setDetail(data);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setAuthState("signed_out");
        setOperatorId(null);
        return;
      }
      setDetailError(
        err instanceof ApiClientError
          ? err.message
          : "Failed to load conversation detail."
      );
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void fetchOpsAuthStatus()
      .then((status) => {
        if (!active) return;
        if (status.authenticated) {
          setAuthState("authenticated");
          setOperatorId(status.operatorId ?? null);
        } else {
          setAuthState("signed_out");
          setOperatorId(null);
        }
      })
      .catch(() => {
        if (!active) return;
        setAuthState("signed_out");
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (authState !== "authenticated") return;
    void loadMetrics();
  }, [authState, loadMetrics]);

  useEffect(() => {
    if (authState !== "authenticated") return;
    void loadShipments(query);
  }, [authState, loadShipments, query]);

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!passcodeInput.trim() || loginBusy) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const status = await loginOps(passcodeInput.trim());
      setPasscodeInput("");
      setOperatorId(status.operatorId ?? null);
      setAuthState("authenticated");
    } catch (err) {
      setLoginError(
        err instanceof ApiClientError
          ? err.message
          : "Could not sign in to Operations Desk."
      );
    } finally {
      setLoginBusy(false);
    }
  }

  async function handleLogout() {
    try {
      await logoutOps();
    } finally {
      setAuthState("signed_out");
      setOperatorId(null);
      setMetrics(null);
      setRows([]);
      setSelectedConvId(null);
      setDetail(null);
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => {
      setQuery((prev) =>
        prev.search === searchInput
          ? prev
          : { ...prev, search: searchInput, page: 1 }
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  function handleTabChange(next: OpsTab) {
    setActiveTab(next);
    setSelectedConvId(null);
    setDetail(null);
    setDetailError(null);
    setTakeoverError(null);
    if (typeof window !== "undefined" && window.innerWidth <= 860) {
      setRailOpen(false);
    }
    if (next === "escalations") {
      setQuery((prev) => ({ ...prev, status: "escalated", page: 1 }));
    } else if (next === "shipments" && query.status === "escalated") {
      setQuery((prev) => ({ ...prev, status: "all", page: 1 }));
    } else if (next === "overview") {
      setQuery((prev) => ({
        ...prev,
        status: "all",
        search: "",
        reasonCode: "all",
        paymentMode: "all",
        page: 1,
      }));
      setSearchInput("");
    }
  }

  async function handleTakeover(conversationId: string) {
    setIsTakingOver(true);
    setTakeoverError(null);
    try {
      await initiateOpsTakeover(conversationId);
      await Promise.all([
        loadDetail(conversationId),
        loadMetrics(),
        loadShipments(query),
      ]);
    } catch (err) {
      setTakeoverError(
        err instanceof ApiClientError
          ? err.message
          : "Could not complete human takeover."
      );
    } finally {
      setIsTakingOver(false);
    }
  }

  function handleRefreshAll() {
    void loadMetrics();
    void loadShipments(query);
    if (selectedConvId) {
      void loadDetail(selectedConvId);
    }
  }

  const totalBarBase = metrics
    ? Math.max(
        1,
        metrics.confirmedRescuedShipments +
          metrics.pendingCases +
          metrics.escalatedCases +
          metrics.breakdown.optedOut
      )
    : 1;

  const pct = (n: number) => `${Math.round((n / totalBarBase) * 100)}%`;

  const attentionRows = [...rows]
    .sort((a, b) => {
      const score = (item: OpsShipmentListItem) => {
        if (item.resolutionStatus === "writeback_unknown") return 0;
        if (item.resolutionStatus === "escalated") return 1;
        if (item.resolutionStatus === "writeback_failed") return 2;
        if (item.resolutionStatus === "pending") return 3;
        return 4;
      };
      return score(a) - score(b);
    })
    .slice(0, 5);

  const pageTitle =
    activeTab === "overview"
      ? "Overview"
      : activeTab === "escalations"
        ? "Escalations"
        : "Shipments";
  const pageSubtitle =
    activeTab === "overview"
      ? "Live recovery snapshot derived directly from PostgreSQL."
      : activeTab === "escalations"
        ? "Cases handed to operations or under human takeover."
        : "Search, filter, and inspect every tenant-scoped NDR shipment.";

  if (authState === "checking") {
    return (
      <div className="entry-main-panel" style={{ minHeight: "100%", justifyContent: "center" }}>
        <section className="entry-card" style={{ maxWidth: 420, textAlign: "center" }}>
          <BrandMark subtitle="Ops Desk" onClick={onSwitchToCustomer} />
          <p className="entry-card-desc" style={{ marginTop: 16 }}>
            Verifying operator session…
          </p>
        </section>
      </div>
    );
  }

  if (authState === "signed_out") {
    return (
      <div className="entry-shell">
        <section className="entry-brand-panel on-rail">
          <BrandMark
            subtitle="Ops Desk"
            onClick={onSwitchToCustomer}
            title="Back to Customer Chat"
          />
          <div className="entry-hero">
            <div className="entry-eyebrow">
              <ShieldCheck size={13} aria-hidden="true" />
              <span>Protected operations workbench</span>
            </div>
            <h1 className="entry-title">Operations Desk Sign In</h1>
            <p className="entry-lead">
              Sign in with the server-configured operator passcode to view live
              PostgreSQL metrics, audit TMS writebacks, and initiate human
              takeover.
            </p>
          </div>
          <div className="entry-panel-footer">
            <span>HttpOnly signed session cookie</span>
            <button
              type="button"
              className="ops-nav-btn"
              style={{ width: "auto", padding: "5px 9px" }}
              onClick={onSwitchToCustomer}
            >
              <MessageSquare size={13} aria-hidden="true" />
              <span>Customer chat</span>
            </button>
          </div>
        </section>

        <main className="entry-main-panel">
          <section className="entry-card" style={{ maxWidth: 420 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <Lock size={16} style={{ color: "var(--accent)" }} />
              <h2 className="entry-card-title" style={{ margin: 0 }}>
                Operator authentication
              </h2>
            </div>
            <p className="entry-card-desc">
              Enter your operator passcode. API tokens and TMS keys remain
              strictly on the server.
            </p>

            {loginError ? (
              <div className="inline-error" role="alert">
                <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{loginError}</span>
              </div>
            ) : null}

            <form
              onSubmit={(e) => void handleLoginSubmit(e)}
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <input
                type="password"
                className="awb-input"
                aria-label="Operator passcode"
                placeholder="Enter operator passcode"
                autoComplete="current-password"
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
                disabled={loginBusy}
              />
              <button
                type="submit"
                className="btn-primary"
                disabled={loginBusy || !passcodeInput.trim()}
              >
                {loginBusy ? "Signing in…" : "Sign in to Ops Desk"}
              </button>
            </form>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="ops-layout" data-rail-open={railOpen}>
      <div
        className="ops-rail-backdrop"
        data-open={railOpen}
        onClick={() => setRailOpen(false)}
        aria-hidden="true"
      />
      <aside
        className="ops-rail on-rail"
        data-open={railOpen}
        aria-label="Operations navigation"
      >
        <div className="ops-rail-head">
          <BrandMark
            subtitle="Ops Desk"
            onClick={onSwitchToCustomer}
            title="Switch to Reloop Customer Chat"
          />
          <button
            type="button"
            className="ops-rail-close-btn"
            onClick={() => toggleRail(false)}
            aria-label="Collapse navigation sidebar"
            title="Fold sidebar"
          >
            <X size={14} />
          </button>
        </div>

        <div>
          <div className="ops-rail-section-label">Workspace</div>
          <nav className="ops-nav">
            <button
              type="button"
              className="ops-nav-btn"
              data-active={activeTab === "overview"}
              onClick={() => handleTabChange("overview")}
            >
              <span className="ops-nav-btn-left">
                <LayoutDashboard size={15} aria-hidden="true" />
                <span>Overview</span>
              </span>
            </button>

            <button
              type="button"
              className="ops-nav-btn"
              data-active={activeTab === "shipments"}
              onClick={() => handleTabChange("shipments")}
            >
              <span className="ops-nav-btn-left">
                <Package size={15} aria-hidden="true" />
                <span>Shipments</span>
              </span>
              {metrics ? (
                <span className="ops-nav-count">{metrics.totalNdrShipments}</span>
              ) : null}
            </button>

            <button
              type="button"
              className="ops-nav-btn"
              data-active={activeTab === "escalations"}
              onClick={() => handleTabChange("escalations")}
            >
              <span className="ops-nav-btn-left">
                <AlertTriangle size={15} aria-hidden="true" />
                <span>Escalations</span>
              </span>
              {metrics ? (
                <span
                  className="ops-nav-count"
                  data-alert={metrics.escalatedCases > 0}
                >
                  {metrics.escalatedCases}
                </span>
              ) : null}
            </button>
          </nav>
        </div>

        <div className="ops-rail-footer">
          <button
            type="button"
            className="ops-nav-btn"
            onClick={() => setGuideOpenCount((c) => c + 1)}
          >
            <span className="ops-nav-btn-left">
              <Compass size={15} aria-hidden="true" />
              <span>Quick guide</span>
            </span>
          </button>
          <button
            type="button"
            className="ops-nav-btn"
            onClick={onSwitchToCustomer}
          >
            <span className="ops-nav-btn-left">
              <MessageSquare size={15} aria-hidden="true" />
              <span>Customer chat</span>
            </span>
          </button>
          <button
            type="button"
            className="ops-nav-btn"
            onClick={() => void handleLogout()}
          >
            <span className="ops-nav-btn-left">
              <LogOut size={15} aria-hidden="true" />
              <span>Sign out{operatorId ? ` (${operatorId})` : ""}</span>
            </span>
          </button>
        </div>
      </aside>

      <div className="ops-main">
        <header className="ops-header">
          <div className="ops-header-left">
            <button
              type="button"
              className="btn-ghost sidebar-toggle-btn"
              onClick={() => toggleRail(!railOpen)}
              aria-label={railOpen ? "Hide navigation sidebar" : "Open navigation sidebar"}
              aria-expanded={railOpen}
              title={railOpen ? "Fold sidebar" : "Unfold sidebar"}
            >
              {railOpen ? <PanelLeftClose size={16} /> : <PanelLeft size={16} />}
            </button>
            <div>
              <h1 className="ops-header-title">{pageTitle}</h1>
              <p className="ops-header-sub">{pageSubtitle}</p>
            </div>
          </div>
          <div className="ops-header-actions">
            <span className="health-chip">
              <ShieldCheck size={13} style={{ color: "var(--accent)" }} />
              <span>Server-scoped auth</span>
            </span>
            <button
              type="button"
              className="btn-ghost"
              onClick={handleRefreshAll}
              disabled={listLoading || metricsLoading}
            >
              <RefreshCw size={13} className={listLoading || metricsLoading ? "spin" : undefined} />
              <span>{listLoading || metricsLoading ? "Refreshing…" : "Refresh"}</span>
            </button>
          </div>
        </header>

        <main className="ops-content">
          {metricsError ? (
            <div className="inline-error" role="alert" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <AlertCircle size={15} style={{ flexShrink: 0 }} />
                <span>{metricsError}</span>
              </span>
              <button type="button" className="btn-ghost" onClick={() => void loadMetrics()}>
                Retry
              </button>
            </div>
          ) : null}

          {activeTab === "overview" ? (
            <>
              <section className="hero-metrics-grid" aria-label="Operations metrics">
                <div className="metric-hero-card">
                  <div className="metric-hero-top">
                    <div>
                      <div className="metric-eyebrow">Confirmed rescue rate</div>
                      <div className="metric-hero-value">
                        {metrics
                          ? metrics.rescueRatePct !== null
                            ? `${metrics.rescueRatePct}%`
                            : "—"
                          : "—"}
                      </div>
                      <div className="metric-hero-sub">
                        {metrics
                          ? `${metrics.confirmedRescuedShipments} rescued / ${metrics.contactedShipments} contacted`
                          : metricsError
                            ? "Metrics unavailable"
                            : "Loading metrics…"}
                      </div>
                    </div>
                  </div>

                  {metrics ? (
                    <>
                      <div className="stacked-bar" aria-hidden="true">
                        <div
                          className="stacked-seg"
                          data-seg="rescued"
                          style={{ width: pct(metrics.confirmedRescuedShipments) }}
                        />
                        <div
                          className="stacked-seg"
                          data-seg="pending"
                          style={{ width: pct(metrics.pendingCases) }}
                        />
                        <div
                          className="stacked-seg"
                          data-seg="escalated"
                          style={{ width: pct(metrics.escalatedCases) }}
                        />
                        <div
                          className="stacked-seg"
                          data-seg="opted_out"
                          style={{ width: pct(metrics.breakdown.optedOut) }}
                        />
                      </div>
                      <div className="stacked-legend">
                        <span className="legend-item">
                          <span className="legend-dot" style={{ background: "#145b4f" }} />
                          Rescued ({metrics.confirmedRescuedShipments})
                        </span>
                        <span className="legend-item">
                          <span className="legend-dot" style={{ background: "#c58a2e" }} />
                          Pending ({metrics.pendingCases})
                        </span>
                        <span className="legend-item">
                          <span className="legend-dot" style={{ background: "#b54545" }} />
                          Escalated ({metrics.escalatedCases})
                        </span>
                        <span className="legend-item">
                          <span className="legend-dot" style={{ background: "#718491" }} />
                          Opted out ({metrics.breakdown.optedOut})
                        </span>
                      </div>
                    </>
                  ) : null}
                </div>

                <div className="stat-tile">
                  <span className="metric-eyebrow">Total NDRs</span>
                  <span className="stat-tile-value">
                    {metrics ? metrics.totalNdrShipments : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics
                      ? `${metrics.resolvedConversations} resolved conversations`
                      : "Tenant-scoped"}
                  </span>
                </div>

                <div className="stat-tile">
                  <span className="metric-eyebrow">Active pending</span>
                  <span className="stat-tile-value">
                    {metrics ? metrics.pendingCases : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics
                      ? `${metrics.breakdown.awaitingConfirmation} awaiting confirmation`
                      : "Needs reply or confirmation"}
                  </span>
                </div>

                <div className="stat-tile">
                  <span className="metric-eyebrow">Avg resolve time</span>
                  <span className="stat-tile-value">
                    {metrics ? formatDuration(metrics.avgResolutionMinutes) : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics
                      ? `Median ${formatDuration(metrics.medianResolutionMinutes)} · from ingest ${formatDuration(metrics.avgTimeFromNdrIngestionMinutes)}`
                      : "startedAt → resolvedAt"}
                  </span>
                </div>
              </section>

              <section className="hero-metrics-grid" aria-label="Recovery economics and quality">
                <div className="stat-tile">
                  <span className="metric-eyebrow">RTO rate</span>
                  <span className="stat-tile-value">
                    {metrics && metrics.rtoRatePct !== null
                      ? `${metrics.rtoRatePct}%`
                      : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics
                      ? `${metrics.rtoConfirmedShipments} RTO confirmed / ${metrics.totalNdrShipments} NDRs`
                      : "Confirmed RTOs"}
                  </span>
                </div>

                <div className="stat-tile">
                  <span className="metric-eyebrow">Reattempt success</span>
                  <span className="stat-tile-value">
                    {metrics && metrics.reattemptSuccessPct !== null
                      ? `${metrics.reattemptSuccessPct}%`
                      : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics
                      ? `${metrics.deliveredAfterReattemptShipments} delivered · ${metrics.reattemptScheduledShipments} scheduled`
                      : "Awaiting final delivery outcomes"}
                  </span>
                </div>

                <div className="stat-tile">
                  <span className="metric-eyebrow">Est. AI cost / rescue</span>
                  <span className="stat-tile-value">
                    {metrics && metrics.aiCost.estimatedCostPerRescuedShipmentInr !== null
                      ? `₹${metrics.aiCost.estimatedCostPerRescuedShipmentInr.toFixed(2)}`
                      : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics
                      ? metrics.aiCost.totalEstimatedCostInr !== null
                        ? `Total est. ₹${metrics.aiCost.totalEstimatedCostInr.toFixed(2)} (${metrics.aiCost.totalTokensIn + metrics.aiCost.totalTokensOut} tokens)`
                        : `Unavailable (${metrics.aiCost.totalTokensIn + metrics.aiCost.totalTokensOut} tokens)`
                      : "Estimated, not invoice"}
                  </span>
                </div>

                <div className="stat-tile">
                  <span className="metric-eyebrow">Est. avoided RTO</span>
                  <span className="stat-tile-value">
                    {metrics
                      ? `₹${metrics.savings.grossAvoidedRtoLowInr.toLocaleString("en-IN")}–₹${metrics.savings.grossAvoidedRtoHighInr.toLocaleString("en-IN")}`
                      : "—"}
                  </span>
                  <span className="stat-tile-sub">
                    {metrics && metrics.savings.netSavingsLowInr !== null && metrics.savings.netSavingsHighInr !== null
                      ? `Net est. ₹${metrics.savings.netSavingsLowInr.toLocaleString("en-IN")}–₹${metrics.savings.netSavingsHighInr.toLocaleString("en-IN")}`
                      : "Assumed ₹150–₹200 / rescue"}
                  </span>
                </div>
              </section>

              <section className="overview-split">
                <div className="ops-panel">
                  <div className="ops-panel-head">
                    <div>
                      <h2 className="ops-panel-title">Needs attention</h2>
                      <div className="ops-panel-sub">
                        Click any case to inspect messages and writeback status.
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => handleTabChange("shipments")}
                    >
                      <span>View all</span>
                      <ArrowRight size={12} />
                    </button>
                  </div>

                  {listError ? (
                    <div className="inline-error" style={{ margin: 16, justifyContent: "space-between", alignItems: "center" }} role="alert">
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <AlertCircle size={15} style={{ flexShrink: 0 }} />
                        <span>{listError}</span>
                      </span>
                      <button type="button" className="btn-ghost" onClick={() => void loadShipments(query)}>
                        Retry
                      </button>
                    </div>
                  ) : listLoading ? (
                    <div className="ops-empty">Loading recent shipments…</div>
                  ) : attentionRows.length === 0 ? (
                    <div className="ops-empty">No NDR shipments recorded yet.</div>
                  ) : (
                    <div className="attention-list">
                      {attentionRows.map((row) => {
                        const convId = row.latestConversation?.id ?? null;
                        return (
                        <button
                          key={row.id}
                          type="button"
                          className="attention-row"
                          data-clickable={Boolean(convId)}
                          disabled={!convId}
                          onClick={() => {
                            if (!convId) return;
                            setSelectedConvId(convId);
                            void loadDetail(convId);
                          }}
                        >
                          <div className="attention-main">
                            <div className="attention-top">
                              <span className="attention-brand">{row.brand}</span>
                              <span className="ops-awb">{row.awb}</span>
                            </div>
                            <div className="attention-meta">
                              {formatReasonLabel(row.reasonCode)} ·{" "}
                              {formatPaymentModeLabel(row.paymentMode)} ·{" "}
                              {formatShortTime(row.lastActivityAt)}
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <span
                              className="ops-badge"
                              data-tone={resolutionTone(row.resolutionStatus)}
                            >
                              {row.resolutionStatus.replace(/_/g, " ")}
                            </span>
                            {convId ? (
                              <ChevronRight size={14} style={{ color: "var(--ink-muted)" }} />
                            ) : (
                              <span className="ops-sub-meta">No thread</span>
                            )}
                          </div>
                        </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="ops-panel">
                  <div className="ops-panel-head">
                    <div>
                      <h2 className="ops-panel-title">Writeback health</h2>
                      <div className="ops-panel-sub">
                        Verified TMS operation outcomes
                      </div>
                    </div>
                    {metrics ? (
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setShowDefs((v) => !v)}
                        style={{ padding: "5px 9px", fontSize: 11.5 }}
                      >
                        <Info size={12} />
                        <span>{showDefs ? "Hide definitions" : "Metric definitions"}</span>
                      </button>
                    ) : null}
                  </div>

                  {metrics ? (
                    <div className="health-rows">
                      <div className="health-row">
                        <span className="health-row-label">
                          <span className="ops-badge" data-tone="forest">Confirmed</span>
                        </span>
                        <span className="health-row-val">
                          {metrics.breakdown.writebacksConfirmed}
                        </span>
                      </div>
                      <div className="health-row">
                        <span className="health-row-label">
                          <span className="ops-badge" data-tone="amber">Unknown</span>
                          <span>Needs reconciliation</span>
                        </span>
                        <span className="health-row-val">
                          {metrics.breakdown.writebacksUnknown}
                        </span>
                      </div>
                      <div className="health-row">
                        <span className="health-row-label">
                          <span className="ops-badge" data-tone="terracotta">Failed</span>
                          <span>Rejected by TMS</span>
                        </span>
                        <span className="health-row-val">
                          {metrics.breakdown.writebacksFailed}
                        </span>
                      </div>
                      <div className="health-row">
                        <span className="health-row-label">
                          <span className="ops-badge" data-tone="slate">Opted out</span>
                          <span>Excluded from rescues</span>
                        </span>
                        <span className="health-row-val">
                          {metrics.breakdown.optedOut}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="ops-empty">
                      {metricsError
                        ? "Writeback totals unavailable."
                        : "Loading writeback totals…"}
                    </div>
                  )}

                  {showDefs && metrics ? (
                    <div className="definitions-grid">
                      <div className="def-item">
                        <strong>Rescued</strong>
                        <span>{metrics.definitions.rescued}</span>
                      </div>
                      <div className="def-item">
                        <strong>Rescue rate</strong>
                        <span>{metrics.definitions.rescueRate}</span>
                      </div>
                      <div className="def-item">
                        <strong>Resolution time</strong>
                        <span>{metrics.definitions.resolutionTime}</span>
                      </div>
                      <div className="def-item">
                        <strong>From NDR ingest</strong>
                        <span>{metrics.definitions.timeFromNdrIngestion}</span>
                      </div>
                      <div className="def-item">
                        <strong>RTO rate</strong>
                        <span>{metrics.definitions.rtoRate}</span>
                      </div>
                      <div className="def-item">
                        <strong>Reattempt success</strong>
                        <span>{metrics.definitions.reattemptSuccess}</span>
                      </div>
                      <div className="def-item">
                        <strong>Est. AI cost</strong>
                        <span>{metrics.definitions.aiCost}</span>
                      </div>
                      <div className="def-item">
                        <strong>Est. savings</strong>
                        <span>{metrics.definitions.savings}</span>
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>
            </>
          ) : (
            <section className="ops-panel" aria-label="NDR shipment queue">
              <div className="ops-toolbar">
                <div className="ops-filters">
                  <div className="ops-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      placeholder="Search AWB…"
                      aria-label="Search AWB"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                    />
                  </div>

                  <select
                    className="ops-select"
                    aria-label="Filter by failure reason"
                    value={query.reasonCode}
                    onChange={(e) =>
                      setQuery((prev) => ({
                        ...prev,
                        reasonCode: e.target.value,
                        page: 1,
                      }))
                    }
                  >
                    <option value="all">All reasons</option>
                    <option value="CUSTOMER_NOT_REACHABLE">Customer unreachable</option>
                    <option value="ADDRESS_ISSUE">Address issue</option>
                    <option value="COD_NOT_READY">Cash not ready</option>
                    <option value="CUSTOMER_REFUSED">Refused at door</option>
                    <option value="FUTURE_DELIVERY_REQUESTED">Later date</option>
                  </select>

                  <select
                    className="ops-select"
                    aria-label="Filter by payment mode"
                    value={query.paymentMode}
                    onChange={(e) =>
                      setQuery((prev) => ({
                        ...prev,
                        paymentMode: e.target.value,
                        page: 1,
                      }))
                    }
                  >
                    <option value="all">All payments</option>
                    <option value="COD">COD</option>
                    <option value="PREPAID_PENDING">Prepaid (Pending)</option>
                    <option value="PREPAID">Prepaid</option>
                  </select>

                  <select
                    className="ops-select"
                    aria-label="Filter by status"
                    value={query.status}
                    onChange={(e) =>
                      setQuery((prev) => ({
                        ...prev,
                        status: e.target.value,
                        page: 1,
                      }))
                    }
                  >
                    <option value="all">All statuses</option>
                    <option value="pending">Pending</option>
                    <option value="escalated">Escalated</option>
                    <option value="resolved">Resolved</option>
                    <option value="opted_out">Opted out</option>
                    <option value="AWAITING_CONFIRMATION">Awaiting confirmation</option>
                    <option value="HUMAN_TAKEOVER">Human takeover</option>
                    <option value="HANDED_TO_OPS">Handed to ops</option>
                  </select>
                </div>

                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <select
                    className="ops-select"
                    aria-label="Sort shipments"
                    value={query.sortBy}
                    onChange={(e) =>
                      setQuery((prev) => ({
                        ...prev,
                        sortBy: e.target.value as OpsShipmentQueryParams["sortBy"],
                        page: 1,
                      }))
                    }
                  >
                    <option value="lastActivity">Last activity</option>
                    <option value="attemptedAt">Attempt time</option>
                    <option value="awb">AWB</option>
                    <option value="codAmount">COD amount</option>
                  </select>
                  <button
                    type="button"
                    className="btn-ghost"
                    aria-label="Toggle sort direction"
                    onClick={() =>
                      setQuery((prev) => ({
                        ...prev,
                        sortDir: prev.sortDir === "desc" ? "asc" : "desc",
                      }))
                    }
                  >
                    {query.sortDir === "desc" ? "Desc" : "Asc"}
                  </button>
                </div>
              </div>

              {listError ? (
                <div className="inline-error" style={{ margin: 16, justifyContent: "space-between", alignItems: "center" }} role="alert">
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <AlertCircle size={15} style={{ flexShrink: 0 }} />
                    <span>{listError}</span>
                  </span>
                  <button type="button" className="btn-ghost" onClick={() => void loadShipments(query)}>
                    Retry
                  </button>
                </div>
              ) : listLoading ? (
                <div className="ops-empty">Loading NDR shipments…</div>
              ) : rows.length === 0 ? (
                <div className="ops-empty">
                  {activeTab === "escalations"
                    ? "No escalated or takeover cases right now."
                    : "No shipments match the current search and filter criteria."}
                </div>
              ) : (
                <div className="ops-table-wrap">
                  <table className="ops-table">
                    <thead>
                      <tr>
                        <th>Shipment</th>
                        <th>Issue &amp; Payment</th>
                        <th>Status</th>
                        <th>Writeback</th>
                        <th>Updated</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => {
                        const convId = row.latestConversation?.id ?? null;
                        const isSelected = convId !== null && convId === selectedConvId;
                        return (
                          <tr
                            key={row.id}
                            data-selected={isSelected}
                            data-clickable={Boolean(convId)}
                            aria-disabled={!convId}
                            onClick={() => {
                              if (!convId) return;
                              setSelectedConvId(convId);
                              void loadDetail(convId);
                            }}
                          >
                            <td>
                              <div className="ops-awb">{row.awb}</div>
                              <div className="ops-sub-meta">
                                {row.brand} · {row.city}
                              </div>
                            </td>
                            <td>
                              <div>{formatReasonLabel(row.reasonCode)}</div>
                              <div className="ops-sub-meta">
                                {formatPaymentModeLabel(row.paymentMode)}
                                {row.paymentMode === "COD" && row.codAmount > 0
                                  ? ` · ₹${row.codAmount}`
                                  : ""}
                              </div>
                            </td>
                            <td>
                              <span
                                className="ops-badge"
                                data-tone={resolutionTone(row.resolutionStatus)}
                              >
                                {row.resolutionStatus.replace(/_/g, " ")}
                              </span>
                            </td>
                            <td>
                              {row.latestWriteback ? (
                                <span
                                  className="ops-badge"
                                  data-tone={writebackTone(row.latestWriteback.status)}
                                >
                                  {row.latestWriteback.status}
                                </span>
                              ) : (
                                <span className="ops-sub-meta">—</span>
                              )}
                            </td>
                            <td>
                              <span
                                className="ops-sub-meta"
                                style={{ fontFamily: "var(--font-mono)" }}
                              >
                                {formatShortTime(row.lastActivityAt)}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="ops-pagination">
                <span>
                  Page {pagination.page} of {pagination.totalPages} ·{" "}
                  {pagination.total} shipment{pagination.total === 1 ? "" : "s"}
                </span>
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={pagination.page <= 1 || listLoading}
                    onClick={() =>
                      setQuery((prev) => ({
                        ...prev,
                        page: Math.max(1, prev.page - 1),
                      }))
                    }
                  >
                    <ChevronLeft size={13} />
                    <span>Prev</span>
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={pagination.page >= pagination.totalPages || listLoading}
                    onClick={() =>
                      setQuery((prev) => ({
                        ...prev,
                        page: Math.min(pagination.totalPages, prev.page + 1),
                      }))
                    }
                  >
                    <span>Next</span>
                    <ChevronRight size={13} />
                  </button>
                </div>
              </div>
            </section>
          )}
        </main>
      </div>

      {selectedConvId ? (
        <OpsDetailDrawer
          detail={detail}
          isLoading={detailLoading}
          error={detailError}
          isTakingOver={isTakingOver}
          takeoverError={takeoverError}
          onRetry={() => {
            void loadDetail(selectedConvId);
          }}
          onClose={() => {
            setSelectedConvId(null);
            setDetail(null);
            setDetailError(null);
            setTakeoverError(null);
          }}
          onConfirmTakeover={(convId) => {
            void handleTakeover(convId);
          }}
        />
      ) : null}

      <GuideOverlay
        key={`ops-guide-${guideOpenCount}`}
        storageKey="reloop.guide.v1.ops"
        label="Operations guide"
        steps={OPS_GUIDE_STEPS}
        forceOpen={guideOpenCount > 0}
      />
    </div>
  );
}
