import React, { useEffect, useId, useState } from "react";
import { ChevronDown, ChevronRight, Lock } from "lucide-react";
import type { ReasoningTurnItem } from "../lib/types";
import { Icon } from "./Icon";

export interface ThinkingBlockProps {
  item: ReasoningTurnItem;
  defaultExpanded?: boolean;
}

function formatDuration(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}:${String(rem).padStart(2, "0")}`;
}

function extractLastLinePreview(item: ReasoningTurnItem): string {
  const summaryText = item.summary.filter(Boolean).join("\n");
  const source = summaryText || item.raw || "";
  const lines = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const last = lines[lines.length - 1]!;
  return last.length > 96 ? `${last.slice(0, 93)}…` : last;
}

/**
 * Calm collapsible ThinkingBlock (E05-S02):
 * - Streaming: single shimmering line `"Thinking…"` + elapsed timer + last-line preview
 * - Completed: auto-collapses to `"Thought for Ns"` in `--text-3`
 * - Expanded: structured bold `summary[]` entries + left 2px rule + optional raw toggle
 */
export const ThinkingBlock = React.memo(function ThinkingBlock({
  item,
  defaultExpanded = false,
}: ThinkingBlockProps): React.JSX.Element {
  const isStreaming = item.status === "in_progress" || item.status === "pending";
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showRaw, setShowRaw] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const contentId = useId();

  useEffect(() => {
    if (!isStreaming) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [isStreaming]);

  const elapsedMs =
    item.durationMs ??
    (item.endedAt
      ? Math.max(0, item.endedAt - item.startedAt)
      : Math.max(0, now - item.startedAt));

  const preview = extractLastLinePreview(item);
  const hasSummary = item.summary.some((s) => s.trim().length > 0);
  const hasRaw = Boolean(item.raw && item.raw.trim().length > 0);

  const label = item.redacted
    ? "Thinking (redacted)"
    : isStreaming
      ? `Thinking… ${formatDuration(elapsedMs)}`
      : `Thought for ${formatDuration(elapsedMs)}`;

  return (
    <div
      className={`thinking-block ${isStreaming ? "is-streaming" : ""}`.trim()}
      data-item-id={item.id}
    >
      <button
        type="button"
        className="thinking-block-trigger"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <Icon
          icon={item.redacted ? Lock : expanded ? ChevronDown : ChevronRight}
          size="meta"
        />
        <span>{label}</span>
        {preview && !expanded && (
          <span className="thinking-block-preview">— {preview}</span>
        )}
      </button>

      {expanded && (
        <div id={contentId} className="thinking-block-body">
          {item.redacted ? (
            <span>Reasoning trace redacted by model provider.</span>
          ) : (
            <>
              {hasSummary && (
                <div className="thinking-summary-list">
                  {item.summary
                    .filter((s) => s.trim().length > 0)
                    .map((entry, idx) => (
                      <div key={idx} className="thinking-summary-item">
                        {entry}
                      </div>
                    ))}
                </div>
              )}
              {(!hasSummary || showRaw) && hasRaw && (
                <div className="thinking-raw-text">{item.raw}</div>
              )}
              {hasSummary && hasRaw && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle thinking-raw-toggle"
                  onClick={() => setShowRaw((prev) => !prev)}
                >
                  {showRaw ? "Hide raw reasoning" : "Show raw reasoning"}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
});
