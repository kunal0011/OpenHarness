import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Layers,
  Square,
  Terminal,
} from "lucide-react";
import type { ToolCallTurnItem } from "../lib/types";
import { formatToolOutputForDisplay } from "../lib/format-tool-output";
import { Icon } from "./Icon";

export interface CommandCardProps {
  item: ToolCallTurnItem;
  onMoveToBackground?: (taskId: string) => void;
  onStop?: (taskId: string) => void;
  onOpenInTerminal?: (item: ToolCallTurnItem) => void;
  onCopy?: (text: string) => void;
}

interface AnsiSpan {
  text: string;
  className?: string;
}

const ANSI_CODE_CLASS: Record<number, string> = {
  1: "ansi-bold",
  2: "ansi-dim",
  31: "ansi-red",
  32: "ansi-green",
  33: "ansi-yellow",
  34: "ansi-blue",
  35: "ansi-magenta",
  36: "ansi-cyan",
  90: "ansi-dim",
  91: "ansi-red",
  92: "ansi-green",
  93: "ansi-yellow",
  94: "ansi-blue",
  96: "ansi-cyan",
};

/**
 * XSS-safe ANSI SGR parser producing plain React span descriptors (never `dangerouslySetInnerHTML`).
 */
export function parseSafeAnsi(raw: string): AnsiSpan[] {
  const spans: AnsiSpan[] = [];
  // Strip OSC sequences and non-SGR CSI control sequences cleanly
  const cleaned = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-LN-Za-ln-z]/g, "");

  const regex = /\x1b\[([0-9;]*)m/g;
  let lastIdx = 0;
  let activeClasses: string[] = [];

  for (const match of cleaned.matchAll(regex)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) {
      spans.push({
        text: cleaned.slice(lastIdx, idx),
        className: activeClasses.length > 0 ? activeClasses.join(" ") : undefined,
      });
    }
    const codes = (match[1] || "0")
      .split(";")
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));
    for (const code of codes) {
      if (code === 0 || code === 39) {
        activeClasses = [];
      } else if (ANSI_CODE_CLASS[code]) {
        if (!activeClasses.includes(ANSI_CODE_CLASS[code]!)) {
          activeClasses = [...activeClasses, ANSI_CODE_CLASS[code]!];
        }
      }
    }
    lastIdx = idx + match[0].length;
  }

  if (lastIdx < cleaned.length) {
    spans.push({
      text: cleaned.slice(lastIdx),
      className: activeClasses.length > 0 ? activeClasses.join(" ") : undefined,
    });
  }
  return spans;
}

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Inline CommandCard for `bash` / `exec` tool calls (E07-S02):
 * - Humanized description / command header + `cwd` & sandbox pills
 * - Safe ANSI-rendered bounded 5-line streaming tail while running (full output on expand)
 * - Actions: Move to background (`Ctrl+B`), Stop, Open in terminal, Copy
 */
export const CommandCard = React.memo(function CommandCard({
  item,
  onMoveToBackground,
  onStop,
  onOpenInTerminal,
  onCopy,
}: CommandCardProps): React.JSX.Element {
  const isRunning = item.status === "in_progress" || item.status === "pending";
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const command = String(
    item.args?.command ?? item.args?.cmd ?? item.toolName,
  ).trim();
  const description =
    typeof item.args?.description === "string" && item.args.description.trim()
      ? item.args.description.trim()
      : undefined;
  const cwd =
    typeof item.args?.cwd === "string" &&
    item.args.cwd.trim() &&
    item.args.cwd.trim() !== "." &&
    item.args.cwd.trim() !== "/"
      ? item.args.cwd.trim()
      : undefined;
  const sandboxMode =
    typeof item.args?.sandbox === "string"
      ? item.args.sandbox
      : item.args?.sandbox === false
        ? "escalated"
        : undefined;

  const rawOutput = useMemo(() => {
    const raw = item.output ?? item.resultPreview ?? item.error ?? "";
    if (!raw) return "";
    return formatToolOutputForDisplay(item.toolName, raw).text;
  }, [item.toolName, item.output, item.resultPreview, item.error]);
  const displayedOutput = useMemo(() => {
    if (!rawOutput) return "";
    if (expanded) return rawOutput;
    const lines = rawOutput.split(/\r?\n/);
    return lines.slice(-5).join("\n");
  }, [rawOutput, expanded]);

  const ansiSpans = useMemo(
    () => (displayedOutput ? parseSafeAnsi(displayedOutput) : []),
    [displayedOutput],
  );

  const statusLabel = item.backgrounded
    ? "background"
    : item.status === "awaiting_approval"
      ? "awaiting approval"
      : item.semanticNote
        ? item.semanticNote
        : isRunning
          ? "running"
          : item.status === "failed" || item.status === "rejected"
            ? "failed"
            : "done";

  const showTail = Boolean(displayedOutput) && (isRunning || expanded);

  const handleCopy = () => {
    const text = rawOutput ? `$ ${command}\n${rawOutput}` : command;
    onCopy?.(text);
    if (!onCopy && typeof navigator !== "undefined") {
      void navigator.clipboard?.writeText(text).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="command-card" data-item-id={item.id}>
      <button
        type="button"
        className="command-card-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <Icon icon={expanded ? ChevronDown : ChevronRight} size="meta" />
        <Icon icon={Terminal} size="meta" />
        <span className="command-card-cmd" title={command}>
          {description ?? command}
        </span>
        <span className="command-card-meta">
          {cwd && <span className="command-status-pill">{cwd}</span>}
          {sandboxMode && (
            <span className="command-status-pill">{sandboxMode}</span>
          )}
          <span
            className={`command-status-pill ${
              item.status === "failed" || item.status === "rejected"
                ? "is-failed"
                : ""
            }`.trim()}
          >
            {statusLabel}
          </span>
          {item.durationMs !== undefined && (
            <span>{formatMs(item.durationMs)}</span>
          )}
        </span>
      </button>

      {showTail && (
        <pre className="command-card-output">
          {ansiSpans.map((span, idx) =>
            span.className ? (
              <span key={idx} className={span.className}>
                {span.text}
              </span>
            ) : (
              <React.Fragment key={idx}>{span.text}</React.Fragment>
            ),
          )}
        </pre>
      )}

      {(isRunning || expanded) && (
        <div className="command-card-actions">
          {isRunning && item.taskId && onMoveToBackground && (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              title="Move command to background (Ctrl+B)"
              onClick={() => onMoveToBackground(item.taskId!)}
            >
              <Icon icon={Layers} size="meta" />
              <span>Background</span>
            </button>
          )}
          {isRunning && item.taskId && onStop && (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              title="Stop running command"
              onClick={() => onStop(item.taskId!)}
            >
              <Icon icon={Square} size="meta" />
              <span>Stop</span>
            </button>
          )}
          {onOpenInTerminal && (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={() => onOpenInTerminal(item)}
            >
              <Icon icon={ExternalLink} size="meta" />
              <span>Open in terminal</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-subtle"
            onClick={handleCopy}
          >
            <Icon icon={Copy} size="meta" />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </div>
      )}
    </div>
  );
});
