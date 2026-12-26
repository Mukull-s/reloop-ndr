import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ArrowUp,
  CheckCircle2,
  Compass,
  OctagonX,
  PanelLeft,
  PanelLeftClose,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import {
  ApiClientError,
  checkBackendHealth,
  fetchDemoShipmentSummary,
  generateIdempotencyKey,
  listDemoShipments,
  sendEvalMessage,
  startEvalConversation,
  type BackendHealthStatus,
} from "./api/reloopClient";
import { EntryScreen } from "./components/EntryScreen";
import { GuideOverlay, type GuideStep } from "./components/GuideOverlay";
import { MessageBubble } from "./components/MessageBubble";
import { OpsConsole } from "./components/OpsConsole";
import { QuickActions } from "./components/QuickActions";
import { ShipmentDossier } from "./components/ShipmentDossier";
import {
  STATE_META,
  deriveConversationState,
  extractSafeHttpsUrl,
  formatReasonLabel,
} from "./domain/conversationState";
import type { ActiveSession, ChatMessage, ShipmentSummary } from "./types/reloop";

const SESSION_STORAGE_KEY = "reloop.customerChat.v1";
const DOSSIER_PREF_KEY = "reloop.ui.dossierOpen";

const CHAT_GUIDE_STEPS: GuideStep[] = [
  {
    title: "Select a shipment to resolve",
    body: "Enter an AWB or choose an open NDR case. TMS credentials stay strictly on the server.",
  },
  {
    title: "Message naturally in 4 languages",
    body: "Reschedule delivery (no Sundays), correct address & landmark, switch COD to prepaid, or send STOP anytime.",
  },
  {
    title: "Explicit confirmation protects your order",
    body: "Reloop never updates the courier until you confirm, and marks resolved only after verified writeback.",
  },
];

function readSidebarPreference(key: string, defaultDesktopOpen: boolean): boolean {
  if (typeof window === "undefined") return defaultDesktopOpen;
  if (window.innerWidth <= 960) return false;
  try {
    const saved = localStorage.getItem(key);
    if (saved === "0") return false;
    if (saved === "1") return true;
  } catch {
    // ignore
  }
  return defaultDesktopOpen;
}

function createMessageId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function loadStoredSession(): ActiveSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ActiveSession>;
    if (
      typeof parsed.conversationId !== "string" ||
      typeof parsed.awb !== "string" ||
      !Array.isArray(parsed.messages)
    ) {
      return null;
    }
    let interruptedMsg: ChatMessage | null = null;
    const recoveredMessages = parsed.messages.map((m) => {
      if (m.sender === "customer" && m.deliveryStatus === "sending") {
        const recovered: ChatMessage = {
          ...m,
          deliveryStatus: "failed",
          errorMessage: "Interrupted by reload — retry safely",
        };
        interruptedMsg = recovered;
        return recovered;
      }
      return m;
    });
    const lastError =
      parsed.lastError ??
      (interruptedMsg
        ? {
            code: "RELOAD_INTERRUPTED",
            message:
              "Your last message was interrupted before confirmation. Retry safely using the same idempotency key or check shipment status.",
            failedText: (interruptedMsg as ChatMessage).text,
            idempotencyKey: (interruptedMsg as ChatMessage).idempotencyKey,
            unknownOutcome: true,
          }
        : null);
    return {
      conversationId: parsed.conversationId,
      awb: parsed.awb,
      shipment: parsed.shipment ?? null,
      messages: recoveredMessages,
      lastError,
      startedAt:
        typeof parsed.startedAt === "string"
          ? parsed.startedAt
          : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function App() {
  const [viewMode, setViewMode] = useState<"customer" | "ops">(() =>
    typeof window !== "undefined" && window.location.hash === "#/ops"
      ? "ops"
      : "customer"
  );
  const [session, setSession] = useState<ActiveSession | null>(() =>
    loadStoredSession()
  );

  useEffect(() => {
    const syncHash = () => {
      setViewMode(window.location.hash === "#/ops" ? "ops" : "customer");
    };
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, []);

  const switchToOps = useCallback(() => {
    window.location.hash = "#/ops";
    setViewMode("ops");
  }, []);

  const switchToCustomer = useCallback(() => {
    window.location.hash = "#/";
    setViewMode("customer");
  }, []);
  const [health, setHealth] = useState<BackendHealthStatus | null>(null);
  const [demoShipments, setDemoShipments] = useState<ShipmentSummary[]>([]);
  const [bridgeAvailable, setBridgeAvailable] = useState(true);
  const [isLoadingList, setIsLoadingList] = useState(false);

  const [isStarting, setIsStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [isSending, setIsSending] = useState(false);
  const [isRefreshingShipment, setIsRefreshingShipment] = useState(false);
  const [shipmentRefreshError, setShipmentRefreshError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [dossierOpen, setDossierOpen] = useState(() =>
    readSidebarPreference(DOSSIER_PREF_KEY, true)
  );
  const [chatGuideOpenCount, setChatGuideOpenCount] = useState(0);

  const toggleDossier = useCallback((next: boolean) => {
    setDossierOpen(next);
    if (typeof window !== "undefined" && window.innerWidth > 960) {
      try {
        localStorage.setItem(DOSSIER_PREF_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && dossierOpen && window.innerWidth <= 960) {
        setDossierOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dossierOpen]);

  const isSendingRef = useRef(false);
  const chatScrollRef = useRef<HTMLElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const refreshList = useCallback(async (force = false) => {
    setIsLoadingList(true);
    try {
      const res = await listDemoShipments(force);
      setBridgeAvailable(res.available);
      setDemoShipments(res.items);
    } finally {
      setIsLoadingList(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void checkBackendHealth().then((status) => {
      if (active) setHealth(status);
    });
    if (!session) {
      void refreshList(false);
    }
    return () => {
      active = false;
    };
  }, [refreshList, session]);

  useEffect(() => {
    try {
      if (session) {
        sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
      } else {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore storage quota errors in restricted browser contexts.
    }
  }, [session]);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [session?.messages.length, isSending]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  const recheckHealth = useCallback(async () => {
    setHealth(null);
    const status = await checkBackendHealth();
    setHealth(status);
  }, []);

  const refreshShipment = useCallback(async (awb: string, force = true, silent = false) => {
    setIsRefreshingShipment(true);
    if (!silent) {
      setShipmentRefreshError(null);
    }
    try {
      const updated = await fetchDemoShipmentSummary(awb, force);
      if (updated) {
        setShipmentRefreshError(null);
        setSession((prev) =>
          prev && prev.awb === awb ? { ...prev, shipment: updated } : prev
        );
      } else if (!silent) {
        setShipmentRefreshError("Could not refresh courier status right now.");
      }
    } catch {
      if (!silent) {
        setShipmentRefreshError("Could not refresh courier status right now.");
      }
    } finally {
      setIsRefreshingShipment(false);
    }
  }, []);

  const handleStartWithAwb = useCallback(
    async (awb: string, preview?: ShipmentSummary) => {
      setStartError(null);
      setIsStarting(true);
      try {
        const res = await startEvalConversation(awb);
        const nowIso = new Date().toISOString();
        const initialMessages: ChatMessage[] = res.messages.map((m, idx) => ({
          id: createMessageId(`bot-init-${idx}`),
          sender: "assistant",
          text: m.text,
          timestamp: nowIso,
          paymentLink: extractSafeHttpsUrl(m.text),
        }));
        const nextSession: ActiveSession = {
          conversationId: res.conversation_id,
          awb,
          shipment: preview ?? null,
          messages: initialMessages,
          lastError: null,
          startedAt: nowIso,
        };
        setSession(nextSession);
        setDraft("");
        setShipmentRefreshError(null);
        if (typeof window !== "undefined" && window.innerWidth <= 960) {
          setDossierOpen(false);
        }
        void refreshShipment(awb, true, true);
      } catch (err) {
        const msg =
          err instanceof ApiClientError
            ? err.message
            : "Could not start the delivery support conversation.";
        setStartError(msg);
      } finally {
        setIsStarting(false);
      }
    },
    [refreshShipment]
  );

  const sendMessageInternal = useCallback(
    async (textToSend: string, reuseMessage?: ChatMessage) => {
      if (!session || isSendingRef.current) return;
      const trimmed = textToSend.trim();
      if (!trimmed) return;

      isSendingRef.current = true;
      setIsSending(true);

      const idempotencyKey =
        reuseMessage?.idempotencyKey ?? generateIdempotencyKey();
      const targetMsgId = reuseMessage?.id ?? createMessageId("cust");
      const nowIso = new Date().toISOString();

      setSession((prev) => {
        if (!prev) return prev;
        const nextMessages = reuseMessage
          ? prev.messages.map((m) =>
              m.id === reuseMessage.id
                ? {
                    ...m,
                    deliveryStatus: "sending" as const,
                    errorMessage: undefined,
                  }
                : m
            )
          : [
              ...prev.messages,
              {
                id: targetMsgId,
                sender: "customer" as const,
                text: trimmed,
                timestamp: nowIso,
                deliveryStatus: "sending" as const,
                idempotencyKey,
              },
            ];
        return {
          ...prev,
          messages: nextMessages,
          lastError: null,
        };
      });

      if (!reuseMessage) {
        setDraft("");
      }

      try {
        const res = await sendEvalMessage({
          conversationId: session.conversationId,
          text: trimmed,
          idempotencyKey,
        });
        const replyIso = new Date().toISOString();
        const assistantReplies: ChatMessage[] = res.messages.map((m, idx) => ({
          id: createMessageId(`bot-${idx}`),
          sender: "assistant",
          text: m.text,
          timestamp: replyIso,
          paymentLink: extractSafeHttpsUrl(m.text),
        }));

        setSession((prev) => {
          if (!prev) return prev;
          const updatedMsgs = prev.messages.map((m) =>
            m.id === targetMsgId
              ? { ...m, deliveryStatus: "sent" as const, errorMessage: undefined }
              : m
          );
          if (assistantReplies.length === 0) {
            return {
              ...prev,
              messages: [
                ...updatedMsgs,
                {
                  id: createMessageId("sys"),
                  sender: "system",
                  text: "No automated reply was sent for this message.",
                  timestamp: replyIso,
                },
              ],
              lastError: null,
            };
          }
          return {
            ...prev,
            messages: [...updatedMsgs, ...assistantReplies],
            lastError: null,
          };
        });

        void refreshShipment(session.awb, true, true);
      } catch (err) {
        const apiErr =
          err instanceof ApiClientError
            ? err
            : new ApiClientError({
                message: "Unexpected error while sending your message.",
                status: 0,
                code: "UNEXPECTED_ERROR",
                unknownOutcome: true,
              });

        setSession((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.id === targetMsgId
                ? {
                    ...m,
                    deliveryStatus: "failed" as const,
                    errorMessage: apiErr.unknownOutcome
                      ? "Outcome unconfirmed"
                      : "Send failed",
                  }
                : m
            ),
            lastError: {
              code: apiErr.code,
              message: apiErr.message,
              failedText: trimmed,
              idempotencyKey,
              unknownOutcome: apiErr.unknownOutcome,
            },
          };
        });

        // Refresh read-only shipment state on ambiguous failures so confirmed writes show up.
        if (apiErr.unknownOutcome) {
          void refreshShipment(session.awb, true, true);
        }
      } finally {
        isSendingRef.current = false;
        setIsSending(false);
        textareaRef.current?.focus();
      }
    },
    [refreshShipment, session]
  );

  const uiState = useMemo(
    () =>
      deriveConversationState({
        isSending,
        messages: session?.messages ?? [],
        shipment: session?.shipment ?? null,
        lastError: session?.lastError ?? null,
      }),
    [isSending, session]
  );

  const meta = STATE_META[uiState];

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    if (meta.composerLocked || !draft.trim()) return;
    void sendMessageInternal(draft);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!meta.composerLocked && draft.trim()) {
        void sendMessageInternal(draft);
      }
    }
  }

  function handleSwitchShipment() {
    setSession(null);
    setStartError(null);
    setShipmentRefreshError(null);
    setDraft("");
    if (typeof window !== "undefined" && window.innerWidth <= 960) {
      setDossierOpen(false);
    }
    void refreshList(false);
  }

  function handleRetryFailedBanner() {
    if (!session?.lastError?.failedText || !session.lastError.idempotencyKey) {
      return;
    }
    const matching = [...session.messages]
      .reverse()
      .find((m) => m.idempotencyKey === session.lastError?.idempotencyKey);
    if (matching) {
      void sendMessageInternal(matching.text, matching);
    } else {
      void sendMessageInternal(session.lastError.failedText);
    }
  }

  if (viewMode === "ops") {
    return <OpsConsole onSwitchToCustomer={switchToCustomer} />;
  }

  if (!session) {
    return (
      <EntryScreen
        health={health}
        demoShipments={demoShipments}
        bridgeAvailable={bridgeAvailable}
        isLoadingList={isLoadingList}
        isStarting={isStarting}
        startError={startError}
        onStartWithAwb={(awb, summary) => {
          void handleStartWithAwb(awb, summary);
        }}
        onRefreshList={() => {
          void refreshList(true);
        }}
        onRetryHealth={() => {
          void recheckHealth();
        }}
        onOpenOps={switchToOps}
        onLogoClick={() => {
          window.location.hash = "#/";
          setStartError(null);
        }}
      />
    );
  }

  const showBanner =
    uiState === "awaiting_confirmation" ||
    uiState === "resolved" ||
    uiState === "opted_out" ||
    uiState === "human_takeover" ||
    uiState === "error_unknown";

  return (
    <div className="workspace" data-sidebar-open={dossierOpen}>
      <ShipmentDossier
        awb={session.awb}
        shipment={session.shipment}
        uiState={uiState}
        isOpen={dossierOpen}
        isRefreshing={isRefreshingShipment}
        refreshError={shipmentRefreshError}
        onClose={() => toggleDossier(false)}
        onRefresh={() => {
          void refreshShipment(session.awb, true, false);
        }}
        onSwitchShipment={handleSwitchShipment}
        onOpenOps={switchToOps}
        onOpenGuide={() => setChatGuideOpenCount((c) => c + 1)}
        onLogoClick={handleSwitchShipment}
      />

      <main className="chat-main">
        <header className="chat-header">
          <div className="chat-header-left">
            <button
              type="button"
              className="btn-ghost sidebar-toggle-btn"
              onClick={() => toggleDossier(!dossierOpen)}
              aria-label={
                dossierOpen ? "Hide shipment details" : "Open shipment details"
              }
              aria-expanded={dossierOpen}
              title={dossierOpen ? "Fold sidebar" : "Unfold sidebar"}
            >
              {dossierOpen ? <PanelLeftClose size={16} /> : <PanelLeft size={16} />}
            </button>
            <div className="chat-header-title-wrap">
              <h1 className="chat-header-title">
                {session.shipment ? session.shipment.brand : "Delivery support"}
              </h1>
              <div className="chat-header-sub">
                {session.awb}
                {session.shipment
                  ? ` · ${formatReasonLabel(session.shipment.reasonCode)}`
                  : ""}
              </div>
            </div>
          </div>

          <div className="chat-header-right">
            <span
              className="status-pill"
              data-tone={meta.tone}
              data-pulse={uiState === "processing"}
              aria-live="polite"
            >
              <span className="status-dot" aria-hidden="true" />
              <span>{meta.label}</span>
            </span>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setChatGuideOpenCount((c) => c + 1)}
              aria-label="Open quick guide"
              title="Quick guide"
              style={{ padding: "6px 9px" }}
            >
              <Compass size={14} />
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={switchToOps}
              style={{ padding: "6px 10px", fontSize: 12 }}
            >
              <span>Ops</span>
            </button>
          </div>
        </header>

        {showBanner ? (
          <div
            className="state-banner"
            data-tone={meta.tone}
            role={uiState === "error_unknown" ? "alert" : "status"}
          >
            <div className="state-banner-content">
              {uiState === "resolved" ? (
                <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
              ) : uiState === "opted_out" ? (
                <OctagonX size={15} style={{ flexShrink: 0 }} />
              ) : uiState === "human_takeover" ? (
                <ShieldAlert size={15} style={{ flexShrink: 0 }} />
              ) : (
                <AlertTriangle size={15} style={{ flexShrink: 0 }} />
              )}
              <span>
                {uiState === "error_unknown" && session.lastError
                  ? session.lastError.message
                  : meta.description}
              </span>
            </div>

            {uiState === "resolved" ? (
              <button
                type="button"
                className="btn-ghost"
                onClick={handleSwitchShipment}
                style={{ flexShrink: 0 }}
              >
                <span>Switch shipment</span>
              </button>
            ) : null}

            {uiState === "error_unknown" ? (
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={isRefreshingShipment}
                  onClick={() => void refreshShipment(session.awb, true)}
                >
                  <RefreshCw size={12} />
                  <span>Check status</span>
                </button>
                {session.lastError?.failedText ? (
                  <button
                    type="button"
                    className="btn-ghost"
                    disabled={isSending}
                    onClick={handleRetryFailedBanner}
                  >
                    <RotateCcw size={12} />
                    <span>Retry safely</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <section
          ref={chatScrollRef}
          className="chat-scroll"
          role="log"
          aria-live="polite"
          aria-label="Conversation messages"
        >
          <div className="chat-thread">
            <div className="thread-date-chip">Delivery resolution thread</div>

            {session.messages.length === 0 && !isSending ? (
              <div className="picker-empty" style={{ marginTop: 12 }}>
                No messages yet. Share how we can help with your delivery below.
              </div>
            ) : null}

            {session.messages.map((msg) => (
              <MessageBubble
                key={msg.id}
                message={msg}
                shipment={session.shipment}
                isBusy={isSending}
                onRetryMessage={(failed) => {
                  void sendMessageInternal(failed.text, failed);
                }}
              />
            ))}

            {isSending ? (
              <div className="message-row" data-sender="assistant">
                <span className="message-sender-label">Reloop Assistant</span>
                <div className="typing-bubble">
                  <span className="typing-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>Checking and confirming with courier…</span>
                </div>
              </div>
            ) : null}
          </div>
        </section>

        <footer className="composer-dock">
          <div className="composer-inner">
            <QuickActions
              uiState={uiState}
              shipment={session.shipment}
              disabled={isSending || meta.composerLocked}
              onPrefill={(text) => {
                setDraft(text);
                textareaRef.current?.focus();
              }}
              onSendDirect={(text) => {
                void sendMessageInternal(text);
              }}
            />

            <form
              className="composer-form"
              data-locked={meta.composerLocked}
              onSubmit={handleFormSubmit}
            >
              <textarea
                ref={textareaRef}
                rows={1}
                className="composer-textarea"
                aria-label="Type your message"
                placeholder={
                  uiState === "opted_out"
                    ? "You have opted out of automated messages."
                    : uiState === "human_takeover"
                      ? "Paused — our operations team will follow up directly."
                      : uiState === "resolved"
                        ? "Resolved — switch shipment to start another case."
                        : uiState === "processing"
                          ? "Waiting for confirmation from Reloop…"
                          : "Reply in English, हिन्दी, Hinglish, or தமிழ்…"
                }
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={meta.composerLocked}
              />
              <button
                type="submit"
                className="send-btn"
                aria-label="Send message"
                disabled={meta.composerLocked || !draft.trim()}
              >
                <ArrowUp size={18} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </form>

            <div className="composer-hint">
              <span>Press Enter to send · Shift+Enter for new line</span>
              <span className="composer-hint-secondary">
                No automated message claims success without courier confirmation
              </span>
            </div>
          </div>
        </footer>
      </main>

      <GuideOverlay
        key={`active-chat-guide-${chatGuideOpenCount}`}
        storageKey="reloop.guide.v1.customer"
        label="Customer guide"
        steps={CHAT_GUIDE_STEPS}
        forceOpen={chatGuideOpenCount > 0}
      />
    </div>
  );
}
