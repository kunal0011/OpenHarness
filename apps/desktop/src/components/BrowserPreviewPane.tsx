import React, { useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Monitor,
  RotateCw,
  Smartphone,
  Tablet,
} from "lucide-react";
import { getElectronDesktopBridge } from "../lib/desktop-bridge";

export type PreviewViewport = "desktop" | "tablet" | "mobile";

export interface BrowserPreviewPaneProps {
  initialUrl?: string;
}

const LOCALHOST_PRESETS: ReadonlyArray<{ label: string; url: string }> = [
  { label: ":3000", url: "http://localhost:3000" },
  { label: ":5173", url: "http://localhost:5173" },
  { label: ":8080", url: "http://localhost:8080" },
  { label: ":1420", url: "http://localhost:1420" },
];

/**
 * Validates and normalizes preview URLs to HTTP(S) only. Rejects `file://`,
 * `javascript:`, `data:`, and malformed strings.
 */
export function normalizePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const candidate =
    trimmed.startsWith("http://") || trimmed.startsWith("https://")
      ? trimmed
      : trimmed.includes("://")
        ? trimmed
        : `http://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function BrowserPreviewPane({
  initialUrl = "http://localhost:3000",
}: BrowserPreviewPaneProps): React.JSX.Element {
  const normalizedInitial =
    normalizePreviewUrl(initialUrl) ?? "http://localhost:3000";
  const [history, setHistory] = useState<string[]>([normalizedInitial]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const activeUrl = history[historyIndex] ?? normalizedInitial;
  const [urlDraft, setUrlDraft] = useState(normalizedInitial);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<PreviewViewport>("desktop");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex < history.length - 1;

  const navigateTo = (rawUrl: string) => {
    const next = normalizePreviewUrl(rawUrl);
    if (!next) {
      setUrlError("Only valid http:// or https:// URLs are allowed.");
      return;
    }
    setUrlError(null);
    setLoadError(null);
    setLoading(true);
    setUrlDraft(next);
    setHistory((prev) => {
      const sliced = prev.slice(0, historyIndex + 1);
      if (sliced[sliced.length - 1] === next) return sliced;
      return [...sliced, next];
    });
    setHistoryIndex((prev) => (history[prev] === next ? prev : prev + 1));
    setReloadNonce((n) => n + 1);
  };

  const goBack = () => {
    if (!canGoBack) return;
    const nextIdx = historyIndex - 1;
    const nextUrl = history[nextIdx];
    if (!nextUrl) return;
    setHistoryIndex(nextIdx);
    setUrlDraft(nextUrl);
    setLoadError(null);
    setLoading(true);
  };

  const goForward = () => {
    if (!canGoForward) return;
    const nextIdx = historyIndex + 1;
    const nextUrl = history[nextIdx];
    if (!nextUrl) return;
    setHistoryIndex(nextIdx);
    setUrlDraft(nextUrl);
    setLoadError(null);
    setLoading(true);
  };

  const reload = () => {
    setLoadError(null);
    setLoading(true);
    setReloadNonce((n) => n + 1);
  };

  const openExternal = () => {
    const bridge = getElectronDesktopBridge();
    if (bridge?.openExternal) {
      void bridge.openExternal(activeUrl);
    } else if (typeof window !== "undefined") {
      window.open(activeUrl, "_blank", "noopener,noreferrer");
    }
  };

  const frameClass =
    viewport === "mobile"
      ? "preview-frame is-mobile"
      : viewport === "tablet"
        ? "preview-frame is-tablet"
        : "preview-frame is-desktop";

  return (
    <section className="preview-pane" aria-label="Live App Browser Preview">
      <div className="preview-toolbar">
        <div className="preview-nav-btns">
          <button
            type="button"
            className="icon-toggle"
            title="Back"
            onClick={goBack}
            disabled={!canGoBack}
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="icon-toggle"
            title="Forward"
            onClick={goForward}
            disabled={!canGoForward}
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="icon-toggle"
            title="Reload Preview"
            onClick={reload}
          >
            <RotateCw size={13} className={loading ? "spin" : ""} />
          </button>
        </div>

        <form
          className="preview-url-form"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(urlDraft);
          }}
        >
          <Globe size={12} className="muted-icon" />
          <input
            aria-label="Preview URL"
            className="preview-url-input"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="http://localhost:3000"
          />
          <button type="submit" className="btn btn-primary btn-sm">
            Go
          </button>
        </form>

        <div className="preview-right-controls">
          <div className="segmented-control" role="group" aria-label="Preview Viewport">
            <button
              type="button"
              className={`segmented-btn ${viewport === "desktop" ? "is-active" : ""}`}
              title="Desktop Full Width"
              onClick={() => setViewport("desktop")}
            >
              <Monitor size={12} />
            </button>
            <button
              type="button"
              className={`segmented-btn ${viewport === "tablet" ? "is-active" : ""}`}
              title="Tablet 768px"
              onClick={() => setViewport("tablet")}
            >
              <Tablet size={12} />
            </button>
            <button
              type="button"
              className={`segmented-btn ${viewport === "mobile" ? "is-active" : ""}`}
              title="Mobile 390px"
              onClick={() => setViewport("mobile")}
            >
              <Smartphone size={12} />
            </button>
          </div>
          <button
            type="button"
            className="icon-toggle"
            title="Open in External Browser"
            onClick={openExternal}
          >
            <ExternalLink size={13} />
          </button>
        </div>
      </div>

      <div className="preview-presets-bar">
        <span className="hint-text">Quick targets:</span>
        {LOCALHOST_PRESETS.map((p) => (
          <button
            key={p.url}
            type="button"
            className={`preview-preset-chip ${activeUrl.startsWith(p.url) ? "is-active" : ""}`}
            onClick={() => navigateTo(p.url)}
          >
            {p.label}
          </button>
        ))}
        {urlError && <span className="preview-error-pill">{urlError}</span>}
      </div>

      <div className="preview-stage">
        <div className={frameClass}>
          <iframe
            key={reloadNonce}
            className="preview-webview"
            title="Live App Browser Preview"
            style={loadError ? { display: "none" } : undefined}
            src={activeUrl}
            sandbox="allow-scripts allow-forms allow-popups"
            referrerPolicy="no-referrer"
            onLoad={() => setLoading(false)}
            onError={() => {
              setLoading(false);
              setLoadError("Connection refused — start a dev server on this URL.");
            }}
          />
          {loadError && (
            <div className="preview-fallback">
              <Globe size={24} className="accent-icon" />
              <div className="preview-fallback-title">Waiting for Local Dev Server</div>
              <p className="hint-text">
                Could not reach <code>{activeUrl}</code> ({loadError}).
              </p>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={reload}
              >
                <RotateCw size={12} /> Retry Connection
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
