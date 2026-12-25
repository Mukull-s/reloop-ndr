import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Check, Compass, X } from "lucide-react";

export interface GuideStep {
  title: string;
  body: string;
  tip?: string;
}

interface GuideOverlayProps {
  storageKey: string;
  label: string;
  steps: GuideStep[];
  forceOpen?: boolean;
  onClose?: () => void;
}

function readDismissed(storageKey: string): boolean {
  try {
    return localStorage.getItem(storageKey) === "done";
  } catch {
    return true;
  }
}

function markDismissed(storageKey: string): void {
  try {
    localStorage.setItem(storageKey, "done");
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export function GuideOverlay({
  storageKey,
  label,
  steps,
  forceOpen = false,
  onClose,
}: GuideOverlayProps) {
  const [open, setOpen] = useState(() => !readDismissed(storageKey));
  const [stepIdx, setStepIdx] = useState(0);

  useEffect(() => {
    if (forceOpen) {
      setStepIdx(0);
      setOpen(true);
    }
  }, [forceOpen]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        markDismissed(storageKey);
        setOpen(false);
        onClose?.();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, storageKey]);

  if (!open || steps.length === 0) {
    return null;
  }

  const current = steps[stepIdx] ?? steps[0]!;
  const isFirst = stepIdx === 0;
  const isLast = stepIdx === steps.length - 1;

  function finish() {
    markDismissed(storageKey);
    setOpen(false);
    onClose?.();
  }

  return (
    <div
      className="guide-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`${label} quick guide`}
    >
      <div className="guide-card">
        <div className="guide-card-top">
          <span className="guide-kicker">
            <Compass size={13} aria-hidden="true" />
            <span>
              {label} · Step {stepIdx + 1} of {steps.length}
            </span>
          </span>
          <button
            type="button"
            className="guide-skip-x"
            onClick={finish}
            aria-label="Close guide"
          >
            <X size={15} />
          </button>
        </div>

        <h2 className="guide-title">{current.title}</h2>
        <p className="guide-body">{current.body}</p>
        {current.tip ? <div className="guide-tip">{current.tip}</div> : null}

        <div className="guide-progress" aria-hidden="true">
          {steps.map((_, idx) => (
            <span
              key={idx}
              className="guide-dot"
              data-state={
                idx === stepIdx ? "active" : idx < stepIdx ? "done" : "pending"
              }
            />
          ))}
        </div>

        <div className="guide-actions">
          <button
            type="button"
            className="btn-ghost"
            onClick={finish}
          >
            Skip guide
          </button>

          <div style={{ display: "flex", gap: 8 }}>
            {!isFirst ? (
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setStepIdx((i) => Math.max(0, i - 1))}
              >
                <ArrowLeft size={13} />
                <span>Back</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                if (isLast) {
                  finish();
                } else {
                  setStepIdx((i) => Math.min(steps.length - 1, i + 1));
                }
              }}
            >
              <span>{isLast ? "Get started" : "Next"}</span>
              {isLast ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <ArrowRight size={14} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
