import React, { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  GitCommitHorizontal,
  Info,
  Layers,
  ListChecks,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import type {
  AgentMessageTurnItem,
  CanvasTurnItem,
  CheckpointTurnItem,
  CompactionTurnItem,
  NoticeTurnItem,
  PermissionDecision,
  PlanTurnItem,
  SubagentTurnItem,
  ToolCallTurnItem,
  TurnItem,
  TurnView,
  UserMessageTurnItem,
} from "../lib/types";
import { highlightCodeAsync, tokenizeCode } from "../lib/syntax-highlight";
import { pickWorkingVerb } from "../lib/working-verbs";
import { Icon } from "./Icon";
import { ThinkingBlock } from "./ThinkingBlock";
import { ApprovalCard } from "./ApprovalCard";
import { CommandCard } from "./CommandCard";
import { ToolActivityGroup, isReadOrSearchTool } from "./ToolActivityGroup";

export interface TurnBlockProps {
  turn: TurnView;
  showThinkingByDefault?: boolean;
  onResolvePermission?: (
    requestId: string,
    decision: PermissionDecision,
    scope?: string,
  ) => void;
  onOpenFilePath?: (path: string) => void;
  onOpenDiffPath?: (path: string) => void;
  onOpenCanvas?: (canvasId: string) => void;
  onOpenInTerminal?: (item: ToolCallTurnItem) => void;
  onMoveToBackground?: (taskId: string) => void;
  onStopTask?: (taskId: string) => void;
  getSubagentTurns?: (childSessionId: string) => readonly TurnView[];
  onLoadSubagentTurns?: (childSessionId: string) => void;
  onInspectSubagent?: (
    childSessionId: string,
    role: string,
    prompt?: string,
  ) => void;
  disableRetry?: boolean;
  onRetryTurn?: (turn: TurnView) => void;
  onRestoreCheckpoint?: (turn: TurnView) => void;
  onCopyText?: (text: string) => void;
}

type RenderSegment =
  | { kind: "read_group"; id: string; items: ToolCallTurnItem[] }
  | { kind: "item"; id: string; item: TurnItem };

/**
 * Strictly adjacent read/search grouping (E05-S03):
 * groups ONLY consecutive `tool_call` items where `toolKind === "read" || toolKind === "search"`
 * without crossing intervening `agent_message`, `reasoning`, `edit`, or `exec` items.
 */
export function segmentTurnItemsForDisplay(
  items: readonly TurnItem[],
): RenderSegment[] {
  const segments: RenderSegment[] = [];
  let readBuffer: ToolCallTurnItem[] = [];

  const flush = () => {
    if (readBuffer.length === 0) return;
    segments.push({
      kind: "read_group",
      id: `rg-${readBuffer[0]!.id}`,
      items: readBuffer,
    });
    readBuffer = [];
  };

  for (const item of items) {
    if (
      item.kind === "tool_call" &&
      item.toolName !== "spawn_subagent" &&
      isReadOrSearchTool(item.toolKind, item.toolName) &&
      item.status !== "awaiting_approval"
    ) {
      readBuffer.push(item);
      continue;
    }
    flush();
    segments.push({ kind: "item", id: item.id, item });
  }
  flush();
  return segments;
}

function formatTurnElapsed(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}:${String(rem).padStart(2, "0")}`;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const HighlightedCodeBlock = React.memo(function HighlightedCodeBlock({
  code,
  language,
  onCopy,
}: {
  code: string;
  language?: string;
  onCopy?: (text: string) => void;
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  const [shikiHtml, setShikiHtml] = useState<string | null>(null);
  const tokens = useMemo(() => tokenizeCode(code, language), [code, language]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    setShikiHtml(null);
    const appearance =
      typeof document !== "undefined" &&
      document.documentElement.getAttribute("data-appearance") === "light"
        ? "light"
        : "dark";
    void highlightCodeAsync(code, language, appearance).then((html) => {
      if (!cancelled && html) {
        setShikiHtml(html);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [code, language]);

  const handleCopy = () => {
    onCopy?.(code);
    if (!onCopy && typeof navigator !== "undefined") {
      void navigator.clipboard?.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{language || "text"}</span>
        <button
          type="button"
          className="md-code-copy"
          aria-label="Copy code block"
          title="Copy code"
          onClick={handleCopy}
        >
          <Icon icon={copied ? Check : Copy} size="meta" />
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      {shikiHtml ? (
        <div
          className="md-code-shiki type-code"
          dangerouslySetInnerHTML={{ __html: shikiHtml }}
        />
      ) : (
        <pre className="md-code-pre">
          <code className="type-code">
            {tokens.map((tok, idx) =>
              tok.type === "plain" ? (
                <React.Fragment key={idx}>{tok.value}</React.Fragment>
              ) : (
                <span key={idx} className={`tok-${tok.type}`}>
                  {tok.value}
                </span>
              ),
            )}
          </code>
        </pre>
      )}
    </div>
  );
});

const AgentProseItem = React.memo(
  function AgentProseItem({
    item,
    onCopyText,
  }: {
    item: AgentMessageTurnItem;
    onCopyText?: (text: string) => void;
  }): React.JSX.Element {
    return (
      <div className="turn-block-body" data-item-id={item.id}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            code({ className, children, ...props }) {
              const match = /language-([\w-]+)/.exec(className || "");
              const raw = String(children).replace(/\n$/, "");
              const isBlock = Boolean(match) || raw.includes("\n");
              if (isBlock) {
                return (
                  <HighlightedCodeBlock
                    code={raw}
                    language={match?.[1]}
                    onCopy={onCopyText}
                  />
                );
              }
              return (
                <code className="md-inline-code" {...props}>
                  {children}
                </code>
              );
            },
          }}
        >
          {item.text}
        </ReactMarkdown>
      </div>
    );
  },
  (prev, next) =>
    prev.item.id === next.item.id &&
    prev.item.status === next.item.status &&
    prev.item.text.length === next.item.text.length &&
    prev.item.text === next.item.text,
);

const EditDiffCard = React.memo(function EditDiffCard({
  item,
  onOpenDiffPath,
  onOpenFilePath,
}: {
  item: ToolCallTurnItem;
  onOpenDiffPath?: (path: string) => void;
  onOpenFilePath?: (path: string) => void;
}): React.JSX.Element {
  const path =
    item.diff?.path ??
    String(item.args?.path ?? item.args?.file_path ?? "file");
  const additions = item.diff?.additions ?? 0;
  const deletions = item.diff?.deletions ?? 0;
  const previewLines = useMemo(() => {
    const raw = item.diff?.unifiedDiff ?? "";
    if (!raw) return [];
    return raw
      .split(/\r?\n/)
      .filter((l) => !l.startsWith("---") && !l.startsWith("+++") && !l.startsWith("@@"))
      .slice(0, 6);
  }, [item.diff?.unifiedDiff]);

  const isRunning = item.status === "in_progress" || item.status === "pending";
  const verb =
    item.toolName.toLowerCase() === "write" || item.toolName.toLowerCase() === "write_file"
      ? isRunning
        ? "Writing"
        : "Wrote"
      : isRunning
        ? "Editing"
        : "Edited";

  return (
    <div className="edit-diff-card" data-item-id={item.id}>
      <button
        type="button"
        className="edit-diff-card-header"
        onClick={() => {
          if (onOpenDiffPath) onOpenDiffPath(path);
          else onOpenFilePath?.(path);
        }}
      >
        <span className="edit-diff-card-left">
          <Icon icon={FileCode2} size="meta" />
          <span className="edit-diff-card-verb">{verb}</span>
          <span className="edit-diff-card-path" title={path}>
            {path}
          </span>
        </span>
        <span className="edit-diff-card-stats">
          {additions > 0 && <span className="diff-plus">+{additions}</span>}
          {deletions > 0 && <span className="diff-minus">-{deletions}</span>}
          {item.status === "failed" && (
            <span className="command-status-pill is-retried">retried</span>
          )}
        </span>
      </button>
      {previewLines.length > 0 && (
        <pre className="edit-diff-preview">
          {previewLines.map((line, idx) => (
            <div
              key={idx}
              className={`edit-diff-line ${
                line.startsWith("+")
                  ? "is-add"
                  : line.startsWith("-")
                    ? "is-del"
                    : ""
              }`.trim()}
            >
              {line}
            </div>
          ))}
        </pre>
      )}
    </div>
  );
});

const SubagentCard = React.memo(function SubagentCard({
  item,
  childTurns,
  onLoadTurns,
  onInspect,
}: {
  item: SubagentTurnItem;
  childTurns?: readonly TurnView[];
  onLoadTurns?: (childSessionId: string) => void;
  onInspect?: (childSessionId: string, role: string, prompt?: string) => void;
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const isRunning = item.status === "in_progress" || item.status === "pending";

  const handleToggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && (!childTurns || childTurns.length === 0)) {
      onLoadTurns?.(item.childSessionId);
    }
  };

  const childToolCalls = useMemo(() => {
    if (!childTurns) return [];
    const list: ToolCallTurnItem[] = [];
    for (const t of childTurns) {
      for (const ti of t.items) {
        if (ti.kind === "tool_call") list.push(ti);
      }
    }
    return list;
  }, [childTurns]);

  const childAssistantText = useMemo(() => {
    if (!childTurns) return "";
    const texts: string[] = [];
    for (const t of childTurns) {
      for (const ti of t.items) {
        if (ti.kind === "agent_message" && ti.text.trim()) {
          texts.push(ti.text.trim());
        }
      }
    }
    return texts.join("\n\n");
  }, [childTurns]);

  return (
    <div className="subagent-turn-card" data-item-id={item.id}>
      <div className="subagent-turn-head-row">
        <button
          type="button"
          className="subagent-turn-head"
          aria-expanded={expanded}
          onClick={handleToggle}
        >
          <Icon icon={expanded ? ChevronDown : ChevronRight} size="meta" />
          <Icon icon={Bot} size="meta" />
          <span className="subagent-turn-role">{item.role}</span>
          <span className="command-status-pill">
            {isRunning ? "running" : item.ok === false ? "failed" : "done"}
          </span>
        </button>
        {onInspect && (
          <button
            type="button"
            className="btn btn-sm btn-subtle subagent-inspect-btn"
            onClick={() =>
              onInspect(item.childSessionId, item.role, item.prompt)
            }
          >
            <span>Open logs</span>
          </button>
        )}
      </div>
      {expanded && (
        <div className="subagent-turn-body">
          {item.prompt && (
            <div className="type-meta">Task: {item.prompt}</div>
          )}
          {childToolCalls.length > 0 && (
            <div className="subagent-child-steps">
              {childToolCalls.map((tc) => {
                const argSummary =
                  typeof tc.args?.command === "string"
                    ? tc.args.command
                    : typeof tc.args?.path === "string"
                      ? tc.args.path
                      : typeof tc.args?.pattern === "string"
                        ? tc.args.pattern
                        : "";
                return (
                  <div key={tc.id} className="subagent-child-step">
                    <span className="subagent-child-tool">{tc.toolName}</span>
                    {argSummary && (
                      <code className="subagent-child-arg">{argSummary}</code>
                    )}
                    <span className="command-status-pill">{tc.status}</span>
                    {(tc.output || tc.resultPreview) && (
                      <pre className="subagent-child-output">
                        {(tc.output || tc.resultPreview || "").slice(0, 400)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {(childAssistantText || item.summary) && (
            <div className="subagent-child-summary">
              {childAssistantText || item.summary}
            </div>
          )}
          {item.error && <div className="diff-minus">{item.error}</div>}
          {!item.prompt &&
            childToolCalls.length === 0 &&
            !childAssistantText &&
            !item.summary &&
            !item.error && (
              <div className="type-meta">
                {isRunning
                  ? "Subagent is running…"
                  : "No detailed child logs recorded."}
              </div>
            )}
        </div>
      )}
    </div>
  );
});

/**
 * Chronological TurnBlock rendering Turn Items v2 in exact arrival `ordinal` order (E05-S02..S03).
 */
function parseUserPromptDisplay(raw: string): {
  attachedFiles: string[];
  body: string;
} {
  let working = raw;
  const attachedFiles: string[] = [];
  const headerMatch = working.match(/^Attached files:\s*([^\n]+)\n+/i);
  if (headerMatch) {
    for (const token of headerMatch[1]!.split(",")) {
      const cleaned = token.trim().replace(/^@/, "");
      if (cleaned) attachedFiles.push(cleaned);
    }
    working = working.slice(headerMatch[0].length);
  }
  working = working
    .replace(/\n*<attached_file\s+path="[^"]+">[\s\S]*?<\/attached_file>/gi, "")
    .trim();
  return { attachedFiles, body: working || raw.trim() };
}

export const TurnBlock = React.memo(function TurnBlock({
  turn,
  showThinkingByDefault = false,
  onResolvePermission,
  onOpenFilePath,
  onOpenDiffPath,
  onOpenCanvas,
  onOpenInTerminal,
  onMoveToBackground,
  onStopTask,
  getSubagentTurns,
  onLoadSubagentTurns,
  onInspectSubagent,
  disableRetry = false,
  onRetryTurn,
  onRestoreCheckpoint,
  onCopyText,
}: TurnBlockProps): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  const [showDetails, setShowDetails] = useState(false);
  const [copiedTurn, setCopiedTurn] = useState(false);
  const [retryLocked, setRetryLocked] = useState(false);
  const retryLockRef = useRef(false);
  const disableRetryRef = useRef(disableRetry);
  disableRetryRef.current = disableRetry;

  const isRunning = turn.status === "running";
  useEffect(() => {
    if (!disableRetry) {
      retryLockRef.current = false;
      setRetryLocked(false);
    }
  }, [disableRetry]);

  const handleRetryClick = () => {
    if (!onRetryTurn || disableRetry || retryLockRef.current) return;
    retryLockRef.current = true;
    setRetryLocked(true);
    onRetryTurn(turn);
    setTimeout(() => {
      if (!disableRetryRef.current) {
        retryLockRef.current = false;
        setRetryLocked(false);
      }
    }, 800);
  };
  useEffect(() => {
    if (!isRunning) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const userPromptItems = useMemo(
    () =>
      turn.items.filter(
        (i): i is UserMessageTurnItem =>
          i.kind === "user_message" && i.origin !== "steer",
      ),
    [turn.items],
  );

  const timelineItems = useMemo(
    () =>
      turn.items.filter(
        (i) => !(i.kind === "user_message" && i.origin !== "steer"),
      ),
    [turn.items],
  );

  const segments = useMemo(
    () => segmentTurnItemsForDisplay(timelineItems),
    [timelineItems],
  );

  const editedFilesCount = useMemo(() => {
    const paths = new Set<string>();
    for (const item of turn.items) {
      if (item.kind === "tool_call" && item.toolKind === "edit") {
        const p = item.diff?.path ?? (typeof item.args?.path === "string" ? item.args.path : undefined);
        if (p) paths.add(p);
      }
    }
    return paths.size;
  }, [turn.items]);

  const firstEditedPath = useMemo(() => {
    for (const item of turn.items) {
      if (item.kind === "tool_call" && item.toolKind === "edit") {
        return item.diff?.path ?? (typeof item.args?.path === "string" ? item.args.path : undefined);
      }
    }
    return undefined;
  }, [turn.items]);

  const elapsedMs =
    turn.durationMs ??
    (turn.endedAt
      ? Math.max(0, turn.endedAt - turn.startedAt)
      : Math.max(0, now - turn.startedAt));

  const assistantText = useMemo(
    () =>
      turn.items
        .filter((i): i is AgentMessageTurnItem => i.kind === "agent_message")
        .map((i) => i.text)
        .join("\n\n"),
    [turn.items],
  );

  const handleCopyAnswer = () => {
    if (!assistantText) return;
    onCopyText?.(assistantText);
    if (!onCopyText && typeof navigator !== "undefined") {
      void navigator.clipboard?.writeText(assistantText).catch(() => {});
    }
    setCopiedTurn(true);
    setTimeout(() => setCopiedTurn(false), 1400);
  };

  return (
    <article
      className="turn-block"
      data-turn-id={turn.turnId}
      data-turn-status={turn.status}
    >
      {/* User Prompt(s) — subtle filled block with clean attachment chips */}
      {userPromptItems.map((u) => {
        const parsed = parseUserPromptDisplay(u.text);
        return (
          <div key={u.id} className="turn-block is-user" data-item-id={u.id}>
            {parsed.attachedFiles.length > 0 && (
              <div className="turn-user-attachments">
                {parsed.attachedFiles.map((f) => (
                  <button
                    key={f}
                    type="button"
                    className="turn-attachment-pill"
                    onClick={() => onOpenFilePath?.(f)}
                    title={`Open ${f}`}
                  >
                    <Icon icon={FileCode2} size="meta" />
                    <span>{f}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="turn-user-text">{parsed.body}</div>
          </div>
        );
      })}

      {/* Assistant chronological timeline */}
      <div className="turn-block is-assistant">
        {isRunning && timelineItems.length === 0 && (
          <div className="turn-live-header" role="status" aria-live="polite">
            <span className="status-glyph is-running" aria-hidden="true">
              <Icon icon={Sparkles} size="meta" />
            </span>
            <span>
              {pickWorkingVerb(timelineItems, turn.turnId, elapsedMs)}…{" "}
              {formatTurnElapsed(elapsedMs)}
            </span>
          </div>
        )}

        {segments.map((seg) => {
          if (seg.kind === "read_group") {
            return (
              <ToolActivityGroup
                key={seg.id}
                turnItems={seg.items}
                onOpenFilePath={onOpenFilePath}
              />
            );
          }

          const item = seg.item;
          switch (item.kind) {
            case "user_message": {
              // Steer message echoed mid-turn
              return (
                <div key={item.id} className="steer-bubble" data-item-id={item.id}>
                  <span className="steer-bubble-text">{item.text}</span>
                  <span className="steer-bubble-tag">sent while running</span>
                </div>
              );
            }

            case "reasoning":
              return (
                <ThinkingBlock
                  key={item.id}
                  item={item}
                  defaultExpanded={showThinkingByDefault}
                />
              );

            case "agent_message":
              return (
                <AgentProseItem
                  key={item.id}
                  item={item}
                  onCopyText={onCopyText}
                />
              );

            case "tool_call": {
              const awaitingApproval =
                item.status === "awaiting_approval" && item.approval?.requestId;

              if (item.status === "pending" && item.argsJson && !awaitingApproval) {
                return (
                  <div key={item.id} className="tool-pending-row" data-item-id={item.id}>
                    <span className="status-glyph is-running" aria-hidden="true" />
                    <span>
                      Preparing {item.toolName} ({formatByteSize(item.argsJson.length)})…
                    </span>
                  </div>
                );
              }

              if (item.toolName === "spawn_subagent" && !awaitingApproval) {
                const rawResult = item.output || item.resultPreview || "";
                let parsedChildId = "";
                let parsedSummary = "";
                let parsedOk: boolean | undefined;
                if (rawResult) {
                  try {
                    const obj = JSON.parse(rawResult) as Record<string, unknown>;
                    if (typeof obj.childSessionId === "string") {
                      parsedChildId = obj.childSessionId;
                    }
                    if (typeof obj.summary === "string") {
                      parsedSummary = obj.summary;
                    } else if (typeof obj.text === "string") {
                      parsedSummary = obj.text;
                    }
                    if (typeof obj.ok === "boolean") {
                      parsedOk = obj.ok;
                    }
                  } catch {
                    const match = rawResult.match(/"childSessionId"\s*:\s*"([^"]+)"/);
                    if (match?.[1]) parsedChildId = match[1];
                  }
                }
                const alreadyHasSubagentCard =
                  parsedChildId &&
                  timelineItems.some(
                    (ti) =>
                      ti.kind === "subagent" &&
                      (ti as SubagentTurnItem).childSessionId === parsedChildId,
                  );
                if (alreadyHasSubagentCard) {
                  return null;
                }
                if (parsedChildId) {
                  const loadedChildTurns = getSubagentTurns?.(parsedChildId);
                  const latestChildTurn =
                    loadedChildTurns && loadedChildTurns.length > 0
                      ? loadedChildTurns[loadedChildTurns.length - 1]
                      : undefined;
                  const effectiveSubStatus =
                    latestChildTurn?.status === "running"
                      ? "in_progress"
                      : latestChildTurn?.status === "failed"
                        ? "failed"
                        : latestChildTurn?.status === "interrupted" ||
                            turn.status === "interrupted"
                          ? "cancelled"
                          : item.status;
                  const subItem: SubagentTurnItem = {
                    id: `sub-from-${item.id}`,
                    turnId: item.turnId,
                    ordinal: item.ordinal,
                    stepIndex: item.stepIndex,
                    status: effectiveSubStatus,
                    startedAt: item.startedAt,
                    endedAt: item.endedAt,
                    kind: "subagent",
                    taskId: item.id,
                    childSessionId: parsedChildId,
                    depth: 1,
                    role:
                      typeof item.args?.role === "string"
                        ? item.args.role
                        : "Subagent",
                    prompt:
                      typeof item.args?.prompt === "string"
                        ? item.args.prompt
                        : undefined,
                    summary: parsedSummary || undefined,
                    ok: parsedOk,
                    error: item.error,
                  };
                  return (
                    <SubagentCard
                      key={item.id}
                      item={subItem}
                      childTurns={loadedChildTurns}
                      onLoadTurns={onLoadSubagentTurns}
                      onInspect={onInspectSubagent}
                    />
                  );
                }
              }

              return (
                <div key={item.id} className="turn-tool-slot">
                  {item.toolKind === "exec" ? (
                    <CommandCard
                      item={item}
                      onMoveToBackground={onMoveToBackground}
                      onStop={onStopTask}
                      onOpenInTerminal={onOpenInTerminal}
                      onCopy={onCopyText}
                    />
                  ) : item.toolKind === "edit" ? (
                    <EditDiffCard
                      item={item}
                      onOpenDiffPath={onOpenDiffPath}
                      onOpenFilePath={onOpenFilePath}
                    />
                  ) : (
                    <ToolActivityGroup
                      turnItems={[item]}
                      onOpenFilePath={onOpenFilePath}
                    />
                  )}
                  {awaitingApproval && onResolvePermission && (
                    <ApprovalCard
                      requestId={item.approval!.requestId}
                      toolName={item.toolName}
                      args={item.args}
                      reason={item.approval!.reason}
                      onResolve={onResolvePermission}
                    />
                  )}
                </div>
              );
            }

            case "plan": {
              const p = item as PlanTurnItem;
              const done = p.steps.filter((s) => s.status === "done").length;
              return (
                <div key={p.id} className="inline-notice-pill" data-item-id={p.id}>
                  <Icon icon={ListChecks} size="meta" />
                  <span>
                    Plan updated · {done}/{p.steps.length}
                  </span>
                </div>
              );
            }

            case "subagent": {
              const sub = item as SubagentTurnItem;
              return (
                <SubagentCard
                  key={sub.id}
                  item={sub}
                  childTurns={getSubagentTurns?.(sub.childSessionId)}
                  onLoadTurns={onLoadSubagentTurns}
                  onInspect={onInspectSubagent}
                />
              );
            }

            case "compaction": {
              const c = item as CompactionTurnItem;
              return (
                <div key={c.id} className="inline-notice-pill" data-item-id={c.id}>
                  <Icon icon={Layers} size="meta" />
                  <span>
                    Context compacted ({c.tier}) · {c.tokensBefore.toLocaleString()} →{" "}
                    {c.tokensAfter.toLocaleString()} tokens
                  </span>
                </div>
              );
            }

            case "notice": {
              const n = item as NoticeTurnItem;
              return (
                <div
                  key={n.id}
                  className={`inline-notice-pill is-${n.level}`}
                  data-item-id={n.id}
                >
                  <Icon
                    icon={n.level === "warning" || n.level === "error" ? AlertTriangle : Info}
                    size="meta"
                  />
                  <span>
                    {n.retryAttempt !== undefined && n.maxRetries !== undefined
                      ? `Retrying (${n.retryAttempt}/${n.maxRetries}): ${n.message}`
                      : n.message}
                  </span>
                </div>
              );
            }

            case "checkpoint": {
              const cp = item as CheckpointTurnItem;
              return (
                <div key={cp.id} className="inline-notice-pill" data-item-id={cp.id}>
                  <Icon icon={GitCommitHorizontal} size="meta" />
                  <span>
                    Checkpoint saved
                    {cp.filesChanged?.length
                      ? ` · ${cp.filesChanged.length} file${cp.filesChanged.length === 1 ? "" : "s"}`
                      : ""}
                  </span>
                </div>
              );
            }

            case "canvas": {
              const cv = item as CanvasTurnItem;
              return (
                <button
                  key={cv.id}
                  type="button"
                  className="inline-notice-pill is-clickable"
                  data-item-id={cv.id}
                  onClick={() => onOpenCanvas?.(cv.canvasId)}
                >
                  <Icon icon={Sparkles} size="meta" />
                  <span>Artifact: {cv.title}</span>
                </button>
              );
            }

            default:
              return null;
          }
        })}

        {/* Interrupted status banner when no final summary was emitted */}
        {turn.status === "interrupted" && !assistantText && (
            <div className="turn-status-banner" role="status">
              <div className="turn-status-banner-copy">
                <Icon icon={Info} size="meta" />
                <span>
                  Turn {turn.status} after{" "}
                  {turn.items.filter((i) => i.kind === "tool_call").length}{" "}
                  execution
                  {turn.items.filter((i) => i.kind === "tool_call").length === 1
                    ? ""
                    : "s"}{" "}
                  — expand any step above to inspect inputs &amp; outputs.
                </span>
              </div>
              {onRetryTurn && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  disabled={disableRetry || retryLocked}
                  onClick={handleRetryClick}
                >
                  <Icon icon={RotateCcw} size="meta" />
                  <span>{retryLocked ? "Retrying…" : "Retry"}</span>
                </button>
              )}
            </div>
          )}

        {/* Turn-level failure banner (red reserved for user-actionable turn failures) */}
        {turn.status === "failed" && (
          <div className="turn-error-banner" role="alert">
            <span>{turn.error || "Turn failed before completion."}</span>
            {onRetryTurn && (
              <button
                type="button"
                className="btn btn-sm btn-subtle"
                disabled={disableRetry || retryLocked}
                onClick={handleRetryClick}
              >
                <Icon icon={RotateCcw} size="meta" />
                <span>{retryLocked ? "Retrying…" : "Retry"}</span>
              </button>
            )}
          </div>
        )}

        {isRunning && timelineItems.length > 0 && (
          <div className="turn-live-header" role="status" aria-live="polite">
            <span className="status-glyph is-running" aria-hidden="true">
              <Icon icon={Sparkles} size="meta" />
            </span>
            <span>
              {pickWorkingVerb(timelineItems, turn.turnId, elapsedMs)}…{" "}
              {formatTurnElapsed(elapsedMs)}
            </span>
          </div>
        )}

        {/* Hover TurnFooter (hidden telemetry until hovered/clicked) */}
        {!isRunning && (
          <div className="turn-block-footer">
            <div className="turn-block-actions">
              {assistantText && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  onClick={handleCopyAnswer}
                >
                  <Icon icon={copiedTurn ? Check : Copy} size="meta" />
                  <span>{copiedTurn ? "Copied" : "Copy"}</span>
                </button>
              )}
              {onRetryTurn && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  disabled={disableRetry || retryLocked}
                  onClick={handleRetryClick}
                >
                  <Icon icon={RotateCcw} size="meta" />
                  <span>{retryLocked ? "Retrying…" : "Retry"}</span>
                </button>
              )}
              {onRestoreCheckpoint && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  onClick={() => onRestoreCheckpoint(turn)}
                >
                  <span>Undo turn</span>
                </button>
              )}
              {editedFilesCount > 0 && onOpenDiffPath && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  onClick={() => onOpenDiffPath(firstEditedPath ?? "")}
                >
                  <span>
                    Review {editedFilesCount} file
                    {editedFilesCount === 1 ? "" : "s"}
                  </span>
                </button>
              )}
            </div>

            <button
              type="button"
              className="turn-details-trigger"
              aria-expanded={showDetails}
              onClick={() => setShowDetails((prev) => !prev)}
            >
              Worked for {formatTurnElapsed(elapsedMs)}
              {turn.items.filter((i) => i.kind === "tool_call").length > 0
                ? ` · ${turn.items.filter((i) => i.kind === "tool_call").length} step${turn.items.filter((i) => i.kind === "tool_call").length === 1 ? "" : "s"}`
                : ""}
              {turn.usage
                ? ` · ${(turn.usage.inputTokens + turn.usage.outputTokens).toLocaleString()} tok`
                : ""}
              {turn.costUsd !== undefined && turn.costUsd > 0
                ? ` · $${turn.costUsd.toFixed(4)}`
                : ""}
              {turn.status === "interrupted" ? " · interrupted" : ""}
            </button>
          </div>
        )}

        {showDetails && (
          <div className="turn-details-panel">
            {turn.usage && (
              <span>
                {turn.usage.inputTokens.toLocaleString()} in /{" "}
                {turn.usage.outputTokens.toLocaleString()} out
                {turn.usage.cacheReadTokens
                  ? ` (${turn.usage.cacheReadTokens.toLocaleString()} cached)`
                  : ""}
              </span>
            )}
            {turn.costUsd !== undefined && (
              <span>${turn.costUsd.toFixed(4)}</span>
            )}
            {turn.stepCount !== undefined && turn.stepCount > 0 && (
              <span>{turn.stepCount} steps</span>
            )}
            {turn.retryCount !== undefined && turn.retryCount > 0 && (
              <span>{turn.retryCount} retries</span>
            )}
          </div>
        )}
      </div>
    </article>
  );
});
