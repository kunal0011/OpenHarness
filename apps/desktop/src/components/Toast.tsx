import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { Icon } from "./Icon";

export type ToastTone = "neutral" | "success" | "warn" | "danger";

export interface ToastItem {
  id: string;
  title: string;
  message?: string;
  tone?: ToastTone;
  /** Auto-dismiss delay in ms. Defaults to 4000ms. Pass 0 to disable auto-dismiss. */
  durationMs?: number;
  actionLabel?: string;
  onAction?: () => void;
}

export const DEFAULT_TOAST_DURATION_MS = 4000;

export interface ToastProps {
  toast: ToastItem;
  onDismiss: (id: string) => void;
}

function getToneIcon(tone: ToastTone) {
  switch (tone) {
    case "success":
      return CheckCircle2;
    case "warn":
      return AlertTriangle;
    case "danger":
      return AlertCircle;
    case "neutral":
    default:
      return Info;
  }
}

/**
 * Individual non-blocking Toast notification (E08-S04):
 * - 4s auto-dismiss with pause-on-hover and pause-on-focus
 * - `role="status"` (or `role="alert"` for danger) for screen readers
 * - Explicit dismiss button with accessible label
 */
export function Toast({ toast, onDismiss }: ToastProps): React.JSX.Element {
  const tone: ToastTone = toast.tone ?? "neutral";
  const durationMs = toast.durationMs ?? DEFAULT_TOAST_DURATION_MS;
  const [paused, setPaused] = useState(false);
  const remainingRef = useRef<number>(durationMs);
  const startedAtRef = useRef<number>(Date.now());

  useEffect(() => {
    remainingRef.current = durationMs;
  }, [durationMs, toast.id]);

  useEffect(() => {
    if (durationMs <= 0 || paused) {
      return;
    }
    startedAtRef.current = Date.now();
    const timer = setTimeout(() => {
      onDismiss(toast.id);
    }, Math.max(0, remainingRef.current));

    return () => {
      clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [durationMs, paused, onDismiss, toast.id]);

  const ToneIcon = getToneIcon(tone);
  const isDanger = tone === "danger";

  return (
    <div
      className={`toast-item is-${tone}`}
      role={isDanger ? "alert" : "status"}
      aria-live={isDanger ? "assertive" : "polite"}
      aria-atomic="true"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="toast-item-icon" aria-hidden="true">
        <Icon icon={ToneIcon} size="ui" />
      </span>
      <div className="toast-content">
        <span className="toast-title">{toast.title}</span>
        {toast.message && <span className="toast-message">{toast.message}</span>}
      </div>
      {toast.actionLabel && toast.onAction && (
        <button
          type="button"
          className="btn btn-sm btn-subtle toast-action"
          onClick={() => {
            toast.onAction?.();
            onDismiss(toast.id);
          }}
        >
          {toast.actionLabel}
        </button>
      )}
      <button
        type="button"
        className="toast-dismiss"
        aria-label="Dismiss notification"
        title="Dismiss"
        onClick={() => onDismiss(toast.id)}
      >
        <Icon icon={X} size="meta" />
      </button>
    </div>
  );
}

export interface ToastViewportProps {
  toasts: readonly ToastItem[];
  onDismiss: (id: string) => void;
}

/**
 * Bottom-center Toast viewport with `Esc` dismissal of the latest toast.
 */
export function ToastViewport({
  toasts,
  onDismiss,
}: ToastViewportProps): React.JSX.Element | null {
  useEffect(() => {
    if (toasts.length === 0 || typeof window === "undefined") {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        const latest = toasts[toasts.length - 1];
        if (latest) {
          onDismiss(latest.id);
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toasts, onDismiss]);

  if (toasts.length === 0) {
    return null;
  }

  return (
    <div className="toast-viewport" aria-label="Notifications">
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
