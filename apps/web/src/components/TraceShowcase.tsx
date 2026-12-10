import React, { useMemo, useState } from "react";
import { MultiFileDiff } from "@pierre/diffs/react";

export type ShowcaseMode = "diff" | "canvas" | "multiplayer";

export interface TraceShowcaseProps {
  initialMode?: ShowcaseMode;
}

const SAMPLE_DIFF_BEFORE = `export type ApprovalMode = "manual" | "full_auto";

export function canAutoRunTool(mode: ApprovalMode, tool: string): boolean {
  if (mode === "full_auto") return true;
  return tool === "read" || tool === "glob";
}`;

const SAMPLE_DIFF_AFTER = `export type ApprovalMode =
  | "manual"
  | "agent_auto"
  | "classifier_auto"
  | "full_auto";

export function canAutoRunTool(
  mode: ApprovalMode,
  tool: string,
  classifierRiskScore = 0,
): boolean {
  if (mode === "full_auto") return true;
  if (mode === "classifier_auto") return classifierRiskScore < 0.25;
  if (mode === "agent_auto") return tool !== "bash" && tool !== "write";
  return tool === "read" || tool === "glob";
}`;

const CANVAS_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'";

function buildShowcaseCanvasSrcdoc(): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${CANVAS_CSP}" />
    <style>
      body {
        margin: 0;
        padding: 16px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #0d111a;
        color: #e6edf7;
      }
      .card {
        border: 1px solid #263147;
        border-radius: 10px;
        padding: 14px;
        background: #131926;
      }
      .row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 8px 0;
        border-bottom: 1px solid #1f293d;
        font-size: 13px;
      }
      .row:last-child { border-bottom: none; }
      .badge {
        padding: 2px 8px;
        border-radius: 999px;
        background: rgba(34, 197, 94, 0.16);
        color: #4ade80;
        font-size: 11px;
        font-weight: 600;
      }
      h4 { margin: 0 0 10px; font-size: 14px; color: #93c5fd; }
    </style>
  </head>
  <body>
    <div class="card">
      <h4>SEP-1865 Sandboxed MCP Canvas — Space Budget &amp; Tool Trace</h4>
      <div class="row"><span>Cloud Run Gateway (min=0, max=3)</span><span class="badge">$2.59–$12.96/mo</span></div>
      <div class="row"><span>GCE Spot gVisor Space (15m auto-stop)</span><span class="badge">Active · 0 egress leaks</span></div>
      <div class="row"><span>Firestore + GCS Litestream WAL</span><span class="badge">$0.10–$1.29/mo</span></div>
      <div class="row"><span>Pub/Sub Budget Circuit Breaker</span><span class="badge">$25 / $35 / $40 armed</span></div>
    </div>
  </body>
</html>`;
}

export function TraceShowcase({
  initialMode = "diff",
}: TraceShowcaseProps): React.JSX.Element {
  const [mode, setMode] = useState<ShowcaseMode>(initialMode);
  const [diffStyle, setDiffStyle] = useState<"split" | "unified">("split");
  const canvasSrcdoc = useMemo(() => buildShowcaseCanvasSrcdoc(), []);

  return (
    <section id="showcase" className="section-block">
      <div className="section-header">
        <div>
          <span className="section-kicker">Interactive Trace Showcase</span>
          <h2 className="section-title">
            Same Diff Engine &amp; Sandboxed MCP Canvas on Web and Desktop
          </h2>
        </div>
        <div className="tab-strip" role="tablist" aria-label="Showcase modes">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "diff"}
            className={`tab-btn ${mode === "diff" ? "is-active" : ""}`}
            onClick={() => setMode("diff")}
          >
            Diff Review
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "canvas"}
            className={`tab-btn ${mode === "canvas" ? "is-active" : ""}`}
            onClick={() => setMode("canvas")}
          >
            SEP-1865 Canvas
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "multiplayer"}
            className={`tab-btn ${mode === "multiplayer" ? "is-active" : ""}`}
            onClick={() => setMode("multiplayer")}
          >
            Multiplayer &amp; Telegram
          </button>
        </div>
      </div>

      <div className="showcase-frame">
        <div
          role="tabpanel"
          hidden={mode !== "diff"}
          className={`showcase-panel ${mode === "diff" ? "" : "is-hidden"}`}
        >
          <div className="showcase-toolbar">
            <span className="file-pill">packages/core/src/approval-policy.ts</span>
            <div className="toolbar-actions">
              <button
                type="button"
                className={`btn btn-sm ${
                  diffStyle === "split" ? "btn-primary" : "btn-secondary"
                }`}
                onClick={() => setDiffStyle("split")}
              >
                Split
              </button>
              <button
                type="button"
                className={`btn btn-sm ${
                  diffStyle === "unified" ? "btn-primary" : "btn-secondary"
                }`}
                onClick={() => setDiffStyle("unified")}
              >
                Unified
              </button>
            </div>
          </div>
          <div className="pierre-diff-wrapper">
            <MultiFileDiff
              oldFile={{
                name: "packages/core/src/approval-policy.ts",
                contents: SAMPLE_DIFF_BEFORE,
              }}
              newFile={{
                name: "packages/core/src/approval-policy.ts",
                contents: SAMPLE_DIFF_AFTER,
              }}
              options={{
                diffStyle,
                theme: { dark: "pierre-dark", light: "pierre-light" },
              }}
            />
          </div>
        </div>

        <div
          role="tabpanel"
          hidden={mode !== "canvas"}
          className={`showcase-panel ${mode === "canvas" ? "" : "is-hidden"}`}
        >
          <div className="showcase-toolbar">
            <span className="file-pill">
              iframe sandbox=&quot;allow-scripts&quot; · CSP default-src
              &apos;none&apos;
            </span>
            <span className="muted-text">
              AppBridge JSON-RPC over postMessage
            </span>
          </div>
          <iframe
            title="SEP-1865 Sandboxed MCP Canvas"
            className="showcase-iframe"
            sandbox="allow-scripts"
            srcDoc={canvasSrcdoc}
          />
        </div>

        <div
          role="tabpanel"
          hidden={mode !== "multiplayer"}
          className={`showcase-panel ${mode === "multiplayer" ? "" : "is-hidden"}`}
        >
          <div className="multiplayer-grid">
            <div className="trace-card">
              <h3>Authoritative Room Actor + Yjs CRDT</h3>
              <ul className="trace-list">
                <li>
                  <strong>Presence:</strong> Alice (Desktop macOS arm64), Bob
                  (Web SPA), Agent-01 (GCE Spot gVisor)
                </li>
                <li>
                  <strong>Fenced File Lease:</strong>{" "}
                  <code>packages/core/src/approval-policy.ts</code> held by
                  Agent-01 (epoch <code>42</code>)
                </li>
                <li>
                  <strong>Event Replay:</strong> Reconnecting clients resume via{" "}
                  <code>?lastEventId=...</code> from Firestore
                </li>
              </ul>
            </div>
            <div className="trace-card">
              <h3>Telegram / Slack / Webhook Approvals</h3>
              <ul className="trace-list">
                <li>
                  <strong>HITL Gate:</strong> <code>classifier_auto</code>{" "}
                  flagged <code>git push</code> (risk 0.72) → routed to
                  Telegram inline keyboard
                </li>
                <li>
                  <strong>Atomic Checkpoint:</strong>{" "}
                  <code>JsonlTree</code> node <code>#c91f</code> linked to{" "}
                  <code>ShadowGit</code> commit <code>a4e81d0</code>
                </li>
                <li>
                  <strong>Rewind Ready:</strong> Single-click{" "}
                  <code>/rewind</code> restores both conversation DAG and disk
                </li>
              </ul>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
