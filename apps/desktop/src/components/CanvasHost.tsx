import React, { useEffect, useMemo, useRef, useState } from "react";
import { Layers } from "lucide-react";
import type { CanvasSurfaceItem } from "../lib/types";
import { EmptyState } from "./EmptyState";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "agent-embed": React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & {
          "data-canvas-id"?: string;
          "data-entrypoint"?: string;
          "data-resource-uri"?: string;
        },
        HTMLElement
      >;
    }
  }
}

export interface SandboxCspOptions {
  resourceDomains?: string[];
  connectDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
  /** Only explicitly trusted host canvases may opt into `connect-src`. Untrusted LLM metadata is ignored. */
  trustConnectDomains?: boolean;
}

const SAFE_CSP_DOMAIN_RE =
  /^(?:data:|blob:|(?:https?:\/\/|wss?:\/\/)?(?:\*\.)?[a-zA-Z0-9.-]+(?::\d{1,5})?(?:\/[a-zA-Z0-9._~:/?#[\]@!$&()+,=%-]*)?)$/;

function sanitizeCspDomains(domains?: string[]): string[] {
  if (!Array.isArray(domains)) return [];
  const clean: string[] = [];
  for (const raw of domains) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/[;\r\n\0\s'"<>]/.test(trimmed)) continue;
    if (!SAFE_CSP_DOMAIN_RE.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (
      lower.startsWith("javascript:") ||
      lower.startsWith("vbscript:") ||
      lower.startsWith("file:")
    ) {
      continue;
    }
    clean.push(trimmed);
  }
  return Array.from(new Set(clean));
}

/**
 * Builds a deny-by-default Content-Security-Policy string for sandboxed
 * SEP-1865 MCP App `srcdoc` iframes (`default-src 'none'`).
 */
export function buildCanvasSandboxCsp(options: SandboxCspOptions = {}): string {
  const directives: string[] = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
  ];

  const resourceDomains = sanitizeCspDomains(options.resourceDomains);
  if (resourceDomains.length > 0) {
    const joined = resourceDomains.join(" ");
    directives.push(`img-src ${joined}`);
    directives.push(`media-src ${joined}`);
    directives.push(`font-src ${joined}`);
  }

  const connectDomains = options.trustConnectDomains
    ? sanitizeCspDomains(options.connectDomains)
    : [];
  if (connectDomains.length > 0) {
    directives.push(`connect-src ${connectDomains.join(" ")}`);
  }

  const frameDomains = sanitizeCspDomains(options.frameDomains);
  if (frameDomains.length > 0) {
    directives.push(`frame-src ${frameDomains.join(" ")}`);
  }

  const baseUriDomains = sanitizeCspDomains(options.baseUriDomains);
  if (baseUriDomains.length > 0) {
    directives.push(`base-uri ${baseUriDomains.join(" ")}`);
  } else {
    directives.push("base-uri 'none'");
  }

  return directives.join("; ");
}

function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Injects the strict SEP-1865 CSP meta tag into an MCP App `srcdoc` payload.
 */
export function buildCanvasSrcdoc(surface: {
  canvasId: string;
  title?: string;
  resourceUri?: string;
  html?: string;
  metadata?: Record<string, unknown>;
}, nonce?: string): string {
  const uiMeta =
    surface.metadata &&
    typeof surface.metadata.ui === "object" &&
    surface.metadata.ui !== null
      ? (surface.metadata.ui as { csp?: SandboxCspOptions })
      : undefined;
  // Never honor untrusted LLM-supplied `connectDomains` in srcdoc iframes (`V4-E08-S04`).
  const csp = buildCanvasSandboxCsp({
    ...uiMeta?.csp,
    connectDomains: undefined,
    trustConnectDomains: false,
  });
  const cspTag = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}">`;
  const nonceMeta = nonce
    ? `<meta name="harness-canvas-nonce" content="${escapeAttr(nonce)}">`
    : "";
  const injectedHead = `${cspTag}${nonceMeta}`;
  const rawHtml =
    typeof surface.html === "string" && surface.html.trim().length > 0
      ? surface.html
      : `<div><h3>${escapeHtml(surface.title || "MCP App")}</h3><p>${escapeHtml(surface.resourceUri || "")}</p></div>`;

  const headTagRe = /<head(?:\s[^>]*)?>/i;
  if (headTagRe.test(rawHtml)) {
    return rawHtml.replace(headTagRe, (match) => `${match}${injectedHead}`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${injectedHead}</head><body>${rawHtml}</body></html>`;
}

/**
 * Determines which canvases should be dehydrated (heavy `<iframe>` unmounted)
 * because they are neither active nor currently visible on screen.
 */
export function computeDehydratedCanvasIds(
  allCanvasIds: readonly string[],
  activeCanvasId?: string,
  visibleCanvasIds?: ReadonlySet<string> | readonly string[],
): Set<string> {
  const visibleSet =
    visibleCanvasIds instanceof Set
      ? visibleCanvasIds
      : new Set(visibleCanvasIds ?? []);
  const dehydrated = new Set<string>();
  for (const id of allCanvasIds) {
    if (id === activeCanvasId) continue;
    if (visibleSet.has(id)) continue;
    dehydrated.add(id);
  }
  return dehydrated;
}

export interface CanvasHostProps {
  surfaces: readonly CanvasSurfaceItem[];
  activeCanvasId?: string;
  visibleCanvasIds?: readonly string[];
  onSelectCanvas?: (canvasId: string) => void;
  onCanvasRpc?: (
    canvasId: string,
    frame: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onOpenSidecar?: (uri: string) => void;
  onCommentToSteer?: (surface: CanvasSurfaceItem, comment: string) => void;
}

export function CanvasHost({
  surfaces,
  activeCanvasId,
  visibleCanvasIds,
  onSelectCanvas,
  onCanvasRpc,
  onOpenSidecar,
  onCommentToSteer,
}: CanvasHostProps): React.JSX.Element {
  const [steerCanvasId, setSteerCanvasId] = useState<string | null>(null);
  const [steerDraft, setSteerDraft] = useState("");
  const [observedVisible, setObservedVisible] = useState<Set<string>>(
    () => new Set(visibleCanvasIds ?? surfaces.slice(0, 2).map((s) => s.canvasId)),
  );
  const [manuallyMounted, setManuallyMounted] = useState<Set<string>>(
    () => new Set(),
  );
  const iframeRefs = useRef(new Map<string, HTMLIFrameElement>());
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const canvasNoncesRef = useRef(new Map<string, string>());

  const getCanvasNonce = (canvasId: string): string => {
    let existing = canvasNoncesRef.current.get(canvasId);
    if (!existing) {
      existing =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${canvasId}-${Math.random().toString(36).slice(2)}`;
      canvasNoncesRef.current.set(canvasId, existing);
    }
    return existing;
  };

  const effectiveVisible = useMemo(() => {
    const merged = new Set<string>(
      visibleCanvasIds ?? Array.from(observedVisible),
    );
    for (const id of manuallyMounted) {
      merged.add(id);
    }
    return merged;
  }, [visibleCanvasIds, observedVisible, manuallyMounted]);

  const dehydratedIds = useMemo(
    () =>
      computeDehydratedCanvasIds(
        surfaces.map((s) => s.canvasId),
        activeCanvasId ?? surfaces[0]?.canvasId,
        effectiveVisible,
      ),
    [surfaces, activeCanvasId, effectiveVisible],
  );

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined" || visibleCanvasIds) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setObservedVisible((prev) => {
          const next = new Set(prev);
          for (const entry of entries) {
            const canvasId = entry.target.getAttribute("data-canvas-id");
            if (!canvasId) continue;
            if (entry.isIntersecting) {
              next.add(canvasId);
            } else {
              next.delete(canvasId);
            }
          }
          return next;
        });
      },
      { threshold: 0.05 },
    );

    for (const el of cardRefs.current.values()) {
      observer.observe(el);
    }

    return () => observer.disconnect();
  }, [surfaces, visibleCanvasIds]);

  useEffect(() => {
    if (typeof window === "undefined" || !onCanvasRpc) {
      return;
    }
    const handleMessage = async (event: MessageEvent) => {
      if (!event.data || typeof event.data !== "object") return;
      const frame = event.data as Record<string, unknown>;
      if (frame.jsonrpc !== "2.0" || typeof frame.method !== "string") return;

      for (const [canvasId, iframe] of iframeRefs.current.entries()) {
        if (iframe.contentWindow === event.source) {
          const expectedNonce = canvasNoncesRef.current.get(canvasId);
          const replyPort = event.ports?.[0];
          const targetOrigin =
            event.origin && event.origin !== "null" ? event.origin : "*";
          const sendReply = (payload: Record<string, unknown>) => {
            const scopedPayload = expectedNonce
              ? { ...payload, __canvasNonce: expectedNonce }
              : payload;
            if (replyPort) {
              replyPort.postMessage(scopedPayload);
            } else if (iframe.contentWindow) {
              iframe.contentWindow.postMessage(scopedPayload, targetOrigin);
            }
          };
          try {
            const response = await onCanvasRpc(canvasId, frame);
            if (response !== undefined && typeof response === "object" && response !== null) {
              sendReply(response as Record<string, unknown>);
            }
          } catch (err) {
            sendReply({
              jsonrpc: "2.0",
              id: (frame.id as string | number | null) ?? null,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
          break;
        }
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onCanvasRpc]);

  if (surfaces.length === 0) {
    return (
      <EmptyState
        icon={Layers}
        message="No active Plugin Canvas surfaces. MCP Apps (ui://), Sidecar panes (sidecar://), and Generative UI embeds render here."
      />
    );
  }

  return (
    <div className="canvas-host">
      {surfaces.map((surface) => {
        const isDehydrated = dehydratedIds.has(surface.canvasId);
        return (
          <div
            key={surface.canvasId}
            data-canvas-id={surface.canvasId}
            ref={(el) => {
              if (el) {
                cardRefs.current.set(surface.canvasId, el);
              } else {
                cardRefs.current.delete(surface.canvasId);
              }
            }}
            className={`canvas-card ${surface.canvasId === activeCanvasId ? "active" : ""}`}
          >
            <div className="canvas-card-header">
              <div>
                <strong>{surface.title || surface.canvasId}</strong>
                <span className="canvas-meta">
                  {surface.kind} · {surface.entrypoint}
                  {surface.serverName ? ` · ${surface.serverName}` : ""}
                </span>
              </div>
              <div className="canvas-card-actions">
                {onCommentToSteer && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      setSteerCanvasId(
                        steerCanvasId === surface.canvasId ? null : surface.canvasId,
                      );
                      setSteerDraft("");
                    }}
                  >
                    Ask OpenHarness to change this
                  </button>
                )}
                {onSelectCanvas && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => onSelectCanvas(surface.canvasId)}
                  >
                    Focus
                  </button>
                )}
              </div>
            </div>

            {steerCanvasId === surface.canvasId && onCommentToSteer && (
              <div className="comment-steer-row">
                <input
                  type="text"
                  className="comment-steer-input"
                  value={steerDraft}
                  onChange={(e) => setSteerDraft(e.target.value)}
                  placeholder={`Ask OpenHarness to adjust "${surface.title}"…`}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && steerDraft.trim()) {
                      onCommentToSteer(surface, steerDraft.trim());
                      setSteerCanvasId(null);
                      setSteerDraft("");
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!steerDraft.trim()}
                  onClick={() => {
                    if (!steerDraft.trim()) return;
                    onCommentToSteer(surface, steerDraft.trim());
                    setSteerCanvasId(null);
                    setSteerDraft("");
                  }}
                >
                  Send
                </button>
              </div>
            )}

            {isDehydrated ? (
              <div className="canvas-dehydrated">
                <span>Dehydrated off-screen surface ({surface.resourceUri})</span>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    setManuallyMounted((prev) => new Set(prev).add(surface.canvasId))
                  }
                >
                  Mount Surface
                </button>
              </div>
            ) : surface.kind === "mcp_app" ? (
              <iframe
                ref={(el) => {
                  if (el) {
                    iframeRefs.current.set(surface.canvasId, el);
                  } else {
                    iframeRefs.current.delete(surface.canvasId);
                  }
                }}
                className="canvas-iframe"
                title={surface.title || surface.canvasId}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={buildCanvasSrcdoc(surface, getCanvasNonce(surface.canvasId))}
              />
            ) : surface.kind === "sidecar" ? (
              <div className="canvas-sidecar-card">
                <code className="sidecar-uri">{surface.resourceUri}</code>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  data-sidecar-uri={surface.resourceUri}
                  onClick={() => onOpenSidecar?.(surface.resourceUri)}
                >
                  Open Sidecar Pane
                </button>
              </div>
            ) : (
              <agent-embed
                className="agent-embed-surface"
                data-canvas-id={surface.canvasId}
                data-entrypoint={surface.entrypoint}
                data-resource-uri={surface.resourceUri}
              >
                <div className="agent-embed-body">
                  <div className="agent-embed-badge">Generative UI</div>
                  <div>{surface.title}</div>
                  {surface.html && (
                    <iframe
                      className="canvas-iframe canvas-iframe-inline"
                      title={`${surface.title}-embed`}
                      sandbox="allow-scripts"
                      referrerPolicy="no-referrer"
                      srcDoc={buildCanvasSrcdoc(surface, getCanvasNonce(surface.canvasId))}
                    />
                  )}
                </div>
              </agent-embed>
            )}
          </div>
        );
      })}
    </div>
  );
}
