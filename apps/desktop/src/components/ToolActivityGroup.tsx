import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Loader2,
  Search,
  Wrench,
} from "lucide-react";
import type { ToolCallCardItem, ToolCallTurnItem, ToolKind } from "../lib/types";
import { inferToolKind } from "../lib/turn-items-reducer";
import { formatToolOutputForDisplay } from "../lib/format-tool-output";
import { Icon } from "./Icon";

const READ_SEARCH_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "view_file",
  "glob",
  "grep",
  "grep_search",
  "find_by_name",
  "tool_search",
  "ToolSearch",
  "session_search",
  "lsp_diagnostics",
  "lsp_definition",
  "lsp_references",
  "read_tool_result",
]);

export function isReadOrSearchTool(
  toolKind?: ToolKind,
  toolName?: string,
): boolean {
  if (toolKind === "read" || toolKind === "search") return true;
  if (toolName && READ_SEARCH_TOOL_NAMES.has(toolName)) return true;
  return false;
}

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
    const kind = card.toolKind ?? inferToolKind(card.toolName);
    if (isReadOrSearchTool(kind, card.toolName)) {
      readBuffer.push(card);
    } else {
      flushReads();
      segments.push({ kind: "single", item: card });
    }
  }
  flushReads();
  return segments;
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
    if (toolName === "glob" || toolName === "find_by_name") {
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
    if (toolName === "grep" || toolName === "grep_search") {
      const pattern =
        typeof parsed.pattern === "string"
          ? parsed.pattern.trim()
          : typeof parsed.query === "string"
            ? parsed.query.trim()
            : "";
      const path =
        typeof parsed.path === "string" ? parsed.path.trim() : "";
      if (!pattern) return path;
      return path ? `"${pattern}" in ${path}` : `"${pattern}"`;
    }
    if (toolName === "read" || toolName === "read_file" || toolName === "view_file") {
      const path = typeof parsed.path === "string" ? parsed.path.trim() : "";
      const start =
        typeof parsed.offset === "number"
          ? parsed.offset
          : typeof parsed.startLine === "number"
            ? parsed.startLine
            : undefined;
      const limit =
        typeof parsed.limit === "number"
          ? parsed.limit
          : typeof parsed.endLine === "number" && start !== undefined
            ? parsed.endLine - start + 1
            : undefined;
      if (!path) return "";
      if (start !== undefined && limit !== undefined) {
        return `${path} L${start}-${start + limit - 1}`;
      }
      if (start !== undefined) return `${path} L${start}`;
      return path;
    }
    if (toolName === "web_search") {
      return typeof parsed.query === "string" ? parsed.query.trim() : "";
    }
    if (typeof parsed.path === "string" && parsed.path.trim()) {
      return parsed.path.trim();
    }
    if (typeof parsed.command === "string" && parsed.command.trim()) {
      return parsed.command.trim();
    }
    if (typeof parsed.query === "string" && parsed.query.trim()) {
      return parsed.query.trim();
    }
  } catch {
    // Non-JSON summary
  }
  return "";
}

function humanizeToolAction(item: NormalizedToolItem): {
  verb: string;
  target: string;
  filePath?: string;
} {
  const lower = item.toolName.toLowerCase();
  const target = formatToolArgsSummary(item.toolName, item.argsPreview);
  const filePath =
    typeof item.args?.path === "string" && item.args.path.trim()
      ? item.args.path.trim()
      : undefined;

  if (lower === "read" || lower === "read_file" || lower === "view_file") {
    return { verb: "Read", target: target || "file", filePath };
  }
  if (lower === "grep" || lower === "grep_search") {
    return { verb: "Searched", target: target || "workspace" };
  }
  if (lower === "glob" || lower === "find_by_name") {
    return { verb: "Listed", target: target || "workspace files" };
  }
  if (lower === "tool_search" || lower === "toolsearch") {
    return { verb: "Looked up tools", target };
  }
  if (lower.startsWith("lsp_")) {
    return { verb: "Checked symbols", target: target || item.toolName, filePath };
  }
  if (lower === "web_search") {
    return { verb: "Searched web", target };
  }
  return { verb: item.toolName, target, filePath };
}

interface NormalizedToolItem {
  id: string;
  toolName: string;
  toolKind: ToolKind;
  args: Record<string, unknown>;
  argsPreview: string;
  status: "running" | "completed" | "failed";
  output?: string;
  durationMs?: number;
  recovered?: boolean;
}

function normalizeTurnItem(item: ToolCallTurnItem): NormalizedToolItem {
  return {
    id: item.id,
    toolName: item.toolName,
    toolKind: item.toolKind,
    args: item.args ?? {},
    argsPreview: item.argsJson ?? JSON.stringify(item.args ?? {}),
    status:
      item.status === "failed" || item.status === "rejected"
        ? "failed"
        : item.status === "completed"
          ? "completed"
          : "running",
    output: item.output ?? item.resultPreview ?? item.error,
    durationMs: item.durationMs,
  };
}

function normalizeCardItem(item: ToolCallCardItem): NormalizedToolItem {
  let parsedArgs: Record<string, unknown> = item.args ?? {};
  if (!item.args && item.argsPreview) {
    try {
      const p = JSON.parse(item.argsPreview);
      if (p && typeof p === "object" && !Array.isArray(p)) {
        parsedArgs = p as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
  }
  return {
    id: item.id,
    toolName: item.toolName,
    toolKind: item.toolKind ?? inferToolKind(item.toolName),
    args: parsedArgs,
    argsPreview: item.argsPreview,
    status: item.status,
    output: item.output,
    durationMs: item.durationMs,
    recovered: item.recovered,
  };
}

function summarizeGroup(items: readonly NormalizedToolItem[]): string {
  const reads = items.filter((i) => i.toolKind === "read").length;
  const searches = items.filter((i) => i.toolKind === "search").length;
  const other = items.length - reads - searches;
  const parts: string[] = [];
  if (reads > 0) parts.push(`read ${reads} ${reads === 1 ? "file" : "files"}`);
  if (searches > 0) {
    parts.push(`searched ${searches} ${searches === 1 ? "pattern" : "patterns"}`);
  }
  if (other > 0) {
    parts.push(`${other} ${other === 1 ? "action" : "actions"}`);
  }
  const active = items.find((i) => i.status === "running");
  if (active) {
    const h = humanizeToolAction(active);
    return `Exploring · ${h.verb} ${h.target}`.trim();
  }
  return `Explored · ${parts.join(", ") || `${items.length} steps`}`;
}

export interface ToolActivityGroupProps {
  /** Turn Items v2 input (preferred). */
  turnItems?: readonly ToolCallTurnItem[];
  /** Legacy ToolCallCardItem input (backward-compatible). */
  toolCalls?: readonly ToolCallCardItem[];
  onOpenFilePath?: (path: string) => void;
}

function ToolRowDetail({
  item,
  isRecovered,
  defaultOpen = false,
  onOpenFilePath,
}: {
  item: NormalizedToolItem;
  isRecovered: boolean;
  defaultOpen?: boolean;
  onOpenFilePath?: (path: string) => void;
}): React.JSX.Element {
  const [showDetail, setShowDetail] = useState(defaultOpen);
  const { verb, target, filePath } = humanizeToolAction(item);
  const formattedOutput = useMemo(
    () =>
      item.output
        ? formatToolOutputForDisplay(item.toolName, item.output)
        : null,
    [item.toolName, item.output],
  );

  return (
    <div className="tool-quiet-row">
      <div className="tool-quiet-row-head">
        <button
          type="button"
          className="tool-quiet-row-btn"
          aria-expanded={showDetail}
          onClick={() => {
            if (filePath && onOpenFilePath && !item.output) {
              onOpenFilePath(filePath);
            } else {
              setShowDetail((prev) => !prev);
            }
          }}
        >
          <Icon
            icon={
              item.toolKind === "read"
                ? FileCode2
                : item.toolKind === "search"
                  ? Search
                  : Wrench
            }
            size="meta"
          />
          <span className="tool-quiet-verb">{verb}</span>
          {target && <span className="tool-quiet-target">{target}</span>}
          {item.status === "failed" && (
            <span
              className={`command-status-pill ${
                isRecovered ? "is-retried" : "is-failed"
              }`}
            >
              {isRecovered ? "retried" : "failed"}
            </span>
          )}
        </button>
        {filePath && onOpenFilePath && (
          <button
            type="button"
            className="btn btn-sm btn-subtle"
            onClick={() => onOpenFilePath(filePath)}
          >
            Open
          </button>
        )}
      </div>

      {showDetail && formattedOutput && formattedOutput.text && (
        <div className="tool-quiet-detail-wrap">
          {formattedOutput.meta && (
            <div className="tool-quiet-detail-meta">{formattedOutput.meta}</div>
          )}
          <pre className="tool-quiet-detail-pre">{formattedOutput.text}</pre>
        </div>
      )}
    </div>
  );
}

/**
 * Calm ToolActivityGroup (E05-S03 / E09-S03):
 * - Single quiet 13px `--text-3` summary row collapsed by default (`"Explored · read 3 files, searched 2 patterns"`)
 * - Zero raw JSON blobs in collapsed view
 * - Self-recovered tool errors inside a group render neutral with subtle `warn` `"retried"` tag on expansion
 */
export const ToolActivityGroup = React.memo(function ToolActivityGroup({
  turnItems,
  toolCalls,
  onOpenFilePath,
}: ToolActivityGroupProps): React.JSX.Element | null {
  const normalized = useMemo<NormalizedToolItem[]>(() => {
    if (turnItems && turnItems.length > 0) {
      return turnItems.map(normalizeTurnItem);
    }
    if (toolCalls && toolCalls.length > 0) {
      return toolCalls.map(normalizeCardItem);
    }
    return [];
  }, [turnItems, toolCalls]);

  const [expanded, setExpanded] = useState(false);

  if (normalized.length === 0) return null;

  const isRunning = normalized.some((i) => i.status === "running");
  const hasSuccessfulSibling = normalized.some((i) => i.status === "completed");
  const totalDurationMs = normalized.reduce(
    (sum, item) => sum + (item.durationMs ?? 0),
    0,
  );

  // If legacy caller passed mixed read + non-read items, group adjacent read/search segments cleanly
  const isSingleNonRead =
    normalized.length === 1 &&
    !isReadOrSearchTool(normalized[0]!.toolKind, normalized[0]!.toolName);

  if (isSingleNonRead) {
    const single = normalized[0]!;
    const { verb, target } = humanizeToolAction(single);
    return (
      <div className="tool-quiet-group" data-item-id={single.id}>
        <button
          type="button"
          className="tool-quiet-trigger"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <Icon icon={expanded ? ChevronDown : ChevronRight} size="meta" />
          <Icon icon={Wrench} size="meta" />
          <span>
            {verb}
            {target ? ` ${target}` : ""}
          </span>
          {single.status === "failed" && (
            <span className="command-status-pill is-retried">retried</span>
          )}
        </button>
        {expanded && (
          <div className="tool-quiet-list">
            <ToolRowDetail
              item={single}
              isRecovered={true}
              defaultOpen={true}
              onOpenFilePath={onOpenFilePath}
            />
          </div>
        )}
      </div>
    );
  }

  const summary = summarizeGroup(normalized);

  return (
    <div
      className={`tool-quiet-group ${isRunning ? "is-running" : ""}`.trim()}
    >
      <button
        type="button"
        className="tool-quiet-trigger"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <Icon
          icon={isRunning ? Loader2 : expanded ? ChevronDown : ChevronRight}
          size="meta"
          className={isRunning ? "status-glyph is-running" : undefined}
        />
        <span className="tool-quiet-summary">{summary}</span>
        {totalDurationMs > 0 && !isRunning && (
          <span className="tool-quiet-duration">
            {totalDurationMs < 1000
              ? `${Math.round(totalDurationMs)}ms`
              : `${(totalDurationMs / 1000).toFixed(1)}s`}
          </span>
        )}
      </button>

      {expanded && (
        <div className="tool-quiet-list">
          {normalized.map((item) => (
            <ToolRowDetail
              key={item.id}
              item={item}
              isRecovered={Boolean(item.recovered || hasSuccessfulSibling)}
              onOpenFilePath={onOpenFilePath}
            />
          ))}
        </div>
      )}
    </div>
  );
});
