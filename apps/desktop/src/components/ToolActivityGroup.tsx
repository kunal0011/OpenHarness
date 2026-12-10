import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode2,
  Loader2,
  Search,
  TerminalSquare,
  Wrench,
  XCircle,
} from "lucide-react";
import type { ToolCallCardItem } from "../lib/types";

const READ_ONLY_TOOL_NAMES = new Set([
  "read",
  "glob",
  "grep",
  "web_search",
  "ToolSearch",
  "read_tool_result",
  "update_plan",
]);

type ToolRenderSegment =
  | { kind: "read_group"; items: ToolCallCardItem[] }
  | { kind: "single"; item: ToolCallCardItem };

export function groupToolCallsForDisplay(
  cards: readonly ToolCallCardItem[],
): ToolRenderSegment[] {
  const segments: ToolRenderSegment[] = [];
  let readBuffer: ToolCallCardItem[] = [];

  const flushReads = () => {
    if (readBuffer.length === 0) return;
    segments.push({ kind: "read_group", items: readBuffer });
    readBuffer = [];
  };

  for (const card of cards) {
    if (READ_ONLY_TOOL_NAMES.has(card.toolName)) {
      readBuffer.push(card);
    } else {
      flushReads();
      segments.push({ kind: "single", item: card });
    }
  }
  flushReads();
  return segments;
}

function summarizeReadGroup(items: readonly ToolCallCardItem[]): string {
  const reads = items.filter((i) => i.toolName === "read").length;
  const searches = items.filter((i) =>
    i.toolName === "glob" ||
    i.toolName === "grep" ||
    i.toolName === "web_search",
  ).length;
  const plans = items.filter((i) => i.toolName === "update_plan").length;
  const parts: string[] = [];
  if (reads > 0) parts.push(`read ${reads} ${reads === 1 ? "file" : "files"}`);
  if (searches > 0)
    parts.push(`${searches} ${searches === 1 ? "search" : "searches"}`);
  if (plans > 0) parts.push(`updated plan`);
  if (parts.length === 0) {
    parts.push(`${items.length} inspection steps`);
  }
  const hasRunning = items.some((i) => i.status === "running");
  const prefix = hasRunning ? "Exploring" : "Explored";
  return `${prefix} · ${parts.join(", ")}`;
}

function extractFilePathFromArgs(argsPreview: string): string | null {
  try {
    const parsed = JSON.parse(argsPreview) as Record<string, unknown>;
    if (typeof parsed.path === "string" && parsed.path.trim()) {
      return parsed.path.trim();
    }
  } catch {
    // Ignore non-JSON preview
  }
  return null;
}

export function formatToolArgsSummary(
  toolName: string,
  argsPreview: string,
): string {
  const trimmed = argsPreview.trim();
  if (!trimmed || trimmed === "{}") {
    return toolName === "glob" ? "workspace files" : "";
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (toolName === "glob") {
      const pattern =
        typeof parsed.pattern === "string" && parsed.pattern.trim()
          ? parsed.pattern.trim()
          : "";
      const cwd =
        typeof parsed.cwd === "string" && parsed.cwd.trim()
          ? parsed.cwd.trim()
          : "";
      if (!pattern) return cwd ? `files in ${cwd}` : "workspace files";
      return cwd ? `${pattern} in ${cwd}` : pattern;
    }
    if (toolName === "grep") {
      const pattern =
        typeof parsed.pattern === "string" ? parsed.pattern.trim() : "";
      const path =
        typeof parsed.path === "string" ? parsed.path.trim() : "";
      if (!pattern) return path;
      return path ? `${pattern} in ${path}` : pattern;
    }
    if (toolName === "read") {
      return typeof parsed.path === "string" ? parsed.path.trim() : trimmed;
    }
    if (toolName === "web_search") {
      return typeof parsed.query === "string" ? parsed.query.trim() : trimmed;
    }
  } catch {
    // Ignore non-JSON preview
  }
  return trimmed;
}

export interface ToolActivityGroupProps {
  toolCalls: readonly ToolCallCardItem[];
  onOpenFilePath?: (path: string) => void;
}

export const ToolActivityGroup = React.memo(function ToolActivityGroup({
  toolCalls,
  onOpenFilePath,
}: ToolActivityGroupProps): React.JSX.Element {
  const segments = useMemo(() => groupToolCallsForDisplay(toolCalls), [toolCalls]);
  const [expandedGroups, setExpandedGroups] = useState<Record<number, boolean>>(
    {},
  );
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>(
    {},
  );

  return (
    <div className="tool-activity-rail">
      {segments.map((seg, segIdx) => {
        if (seg.kind === "read_group") {
          const running = seg.items.some((i) => i.status === "running");
          const failed = seg.items.some((i) => i.status === "failed");
          const totalMs = seg.items.reduce(
            (sum, i) => sum + (i.durationMs ?? 0),
            0,
          );
          const open = expandedGroups[segIdx] ?? failed;

          return (
            <div
              key={`rg-${segIdx}`}
              className={`tool-read-group ${running ? "is-running" : ""}`}
            >
              <button
                type="button"
                className="tool-read-group-head"
                onClick={() =>
                  setExpandedGroups((prev) => ({
                    ...prev,
                    [segIdx]: !open,
                  }))
                }
              >
                <span className="tool-card-left">
                  {running ? (
                    <Loader2 size={12} className="spin tool-icon-running" />
                  ) : failed ? (
                    <XCircle size={12} className="tool-icon-fail" />
                  ) : (
                    <Search size={12} className="muted-icon" />
                  )}
                  <span className="tool-group-title">
                    {summarizeReadGroup(seg.items)}
                  </span>
                </span>
                <span className="tool-card-right">
                  {totalMs > 0 && (
                    <span className="tool-card-duration">{totalMs}ms</span>
                  )}
                  {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
              </button>

              {open && (
                <div className="tool-read-group-items">
                  {seg.items.map((item) => {
                    const targetPath = extractFilePathFromArgs(item.argsPreview);
                    const formattedArgs = formatToolArgsSummary(
                      item.toolName,
                      item.argsPreview,
                    );
                    return (
                      <div key={item.id} className="tool-read-subrow-wrap">
                        <div className="tool-read-subrow">
                          {item.status === "failed" ? (
                            <XCircle size={11} className="tool-icon-fail" />
                          ) : item.status === "running" ? (
                            <Loader2 size={11} className="spin tool-icon-running" />
                          ) : (
                            <Eye size={11} className="muted-icon" />
                          )}
                          <span className="tool-sub-name">{item.toolName}</span>
                          {targetPath && onOpenFilePath ? (
                            <button
                              type="button"
                              className="tool-sub-path-btn"
                              onClick={() => onOpenFilePath(targetPath)}
                            >
                              {targetPath}
                            </button>
                          ) : formattedArgs ? (
                            <span className="tool-sub-args">{formattedArgs}</span>
                          ) : null}
                        </div>
                        {item.status === "failed" && item.output && (
                          <div className="tool-sub-error">{item.output}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        }

        const card = seg.item;
        const open = expandedCards[card.id] ?? false;
        const targetPath = extractFilePathFromArgs(card.argsPreview);
        const isShell = card.toolName === "bash" || card.toolName === "execute_code";

        return (
          <div key={card.id} className={`tool-card is-${card.status}`}>
            <button
              type="button"
              className="tool-card-head"
              onClick={() =>
                setExpandedCards((prev) => ({
                  ...prev,
                  [card.id]: !open,
                }))
              }
            >
              <span className="tool-card-left">
                {card.status === "running" ? (
                  <Loader2 size={13} className="spin tool-icon-running" />
                ) : card.status === "completed" ? (
                  <CheckCircle2 size={13} className="tool-icon-ok" />
                ) : (
                  <XCircle size={13} className="tool-icon-fail" />
                )}
                {isShell ? (
                  <TerminalSquare size={12} className="muted-icon" />
                ) : (
                  <Wrench size={12} className="muted-icon" />
                )}
                <span className="tool-card-name">{card.toolName}</span>
                {targetPath && onOpenFilePath ? (
                  <span
                    className="tool-file-link"
                    role="link"
                    tabIndex={0}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenFilePath(targetPath);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onOpenFilePath(targetPath);
                      }
                    }}
                  >
                    <FileCode2 size={11} />
                    <span>{targetPath}</span>
                  </span>
                ) : (
                  <span className="tool-card-args">{card.argsPreview}</span>
                )}
              </span>
              <span className="tool-card-right">
                {card.durationMs !== undefined && (
                  <span className="tool-card-duration">{card.durationMs}ms</span>
                )}
                {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </span>
            </button>
            {open && (
              <div className="tool-card-body">
                <div className="tool-card-label">Arguments</div>
                <pre className="tool-card-pre">{card.argsPreview}</pre>
                {card.output && (
                  <>
                    <div className="tool-card-label">Output</div>
                    <pre className="tool-card-pre">{card.output}</pre>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});
