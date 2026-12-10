import React, { useEffect, useRef, useState } from "react";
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
import { getElectronDesktopBridge, isElectronDesktop } from "../lib/desktop-bridge";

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

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
}

export function BrowserPreviewPane({
  initialUrl = "http://localhost:3000",
}: BrowserPreviewPaneProps): React.JSX.Element {
  const normalizedInitial =
    normalizePreviewUrl(initialUrl) ?? "http://localhost:3000";
  const [activeUrl, setActiveUrl] = useState(normalizedInitial);
  const [urlDraft, setUrlDraft] = useState(normalizedInitial);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [viewport, setViewport] = useState<PreviewViewport>("desktop");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mountedWebview, setMountedWebview] = useState(false);
  const webviewRef = useRef<ElectronWebviewElement | null>(null);

  const runningInElectron = mountedWebview && isElectronDesktop();

  useEffect(() => {
    setMountedWebview(true);
  }, []);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv || !runningInElectron) return;

    const onStart = () => {
      setLoading(true);
      setLoadError(null);
    };
    const onStop = () => setLoading(false);
    const onNav = (e: Event) => {
      const ev = e as unknown as { url?: string };
      if (ev.url) {
        setUrlDraft(ev.url);
      }
    };
    const onFail = (e: Event) => {
      const ev = e as unknown as { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      setLoading(false);
      // Ignore ERR_ABORTED (-3) caused by overlapping navigation requests
      if (ev.errorCode === -3 || ev.isMainFrame === false) return;
      setLoadError(ev.errorDescription || "Connection refused — start a dev server on this URL.");
    };

    wv.addEventListener("did-start-loading", onStart);
    wv.addEventListener("did-stop-loading", onStop);
    wv.addEventListener("did-navigate", onNav);
    wv.addEventListener("did-fail-load", onFail);

    return () => {
      wv.removeEventListener("did-start-loading", onStart);
      wv.removeEventListener("did-stop-loading", onStop);
      wv.removeEventListener("did-navigate", onNav);
      wv.removeEventListener("did-fail-load", onFail);
    };
  }, [runningInElectron]);

  const navigateTo = (rawUrl: string) => {
    const next = normalizePreviewUrl(rawUrl);
    if (!next) {
      setUrlError("Only valid http:// or https:// URLs are allowed.");
      return;
    }
    setUrlError(null);
    setLoadError(null);
    setUrlDraft(next);
    setActiveUrl(next);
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
            onClick={() => webviewRef.current?.goBack?.()}
            disabled={!runningInElectron}
          >
            <ArrowLeft size={13} />
          </button>
          <button
            type="button"
            className="icon-toggle"
            title="Forward"
            onClick={() => webviewRef.current?.goForward?.()}
            disabled={!runningInElectron}
          >
            <ArrowRight size={13} />
          </button>
          <button
            type="button"
            className="icon-toggle"
            title="Reload Preview"
            onClick={() => {
              if (webviewRef.current?.reload) {
                webviewRef.current.reload();
              } else {
                setActiveUrl((prev) => prev);
              }
            }}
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
          {runningInElectron ? (
            <>
              <webview
                ref={(el) => {
                  webviewRef.current = el as ElectronWebviewElement | null;
                }}
                className="preview-webview"
                style={loadError ? { display: "none" } : undefined}
                src={activeUrl}
                partition="persist:harness-preview"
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
                    onClick={() => {
                      setLoadError(null);
                      webviewRef.current?.reload?.();
                    }}
                  >
                    <RotateCw size={12} /> Retry Connection
                  </button>
                </div>
              )}
            </>
          ) : (
            <div className="preview-fallback">
              <Globe size={24} className="accent-icon" />
              <div className="preview-fallback-title">Live Electron Browser Preview</div>
              <p className="hint-text">
                Mounted target: <code>{activeUrl}</code>
              </p>
              <p className="hint-text">
                Start your local dev server and inspect it directly inside Electron{" "}
                <code>&lt;webview&gt;</code>.
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
