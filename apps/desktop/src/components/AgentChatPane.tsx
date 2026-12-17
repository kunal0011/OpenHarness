import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  CheckCircle2,
  Compass,
  GitBranch,
  GitCompare,
  GitMerge,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { WorkspaceSearchResult } from "../lib/daemon-client";
import type {
  ApprovalMode,
  ChatMessageItem,
  ContextTelemetry,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  EffortLevel,
  GitStatusInfo,
  PermissionDecision,
  PlanMode,
  PlanStepItem,
  ProposedDiffEntry,
  RewindScope,
  SlashCommandEntry,
  ThreadProgressState,
  ToolCallTurnItem,
  TurnView,
  WorkspaceTreeNode,
} from "../lib/types";
import { hydrateSessionFromLegacyMessages, createEmptyTimelineStore } from "../lib/turn-items-reducer";
import { HarnessLogo } from "./HarnessLogo";
import { Icon } from "./Icon";
import {
  ConversationTurnRail,
  type ConversationTurnDot,
} from "./ConversationTurnRail";
import { PlanProgressCard } from "./PlanProgressCard";
import { SmartComposer } from "./SmartComposer";
import { TurnBlock } from "./TurnBlock";
import { WorkingSetBar } from "./WorkingSetBar";
import { EmptyState } from "./EmptyState";

export interface AgentChatPaneProps {
  session?: DesktopSessionRecord;
  projectName?: string;
  projectSessions?: readonly DesktopSessionRecord[];
  sessionStates?: Record<string, ThreadProgressState>;
  /** Canonical Turn Items v2 timeline (preferred). */
  turns?: readonly TurnView[];
  /** Legacy messages fallback (auto-projected into turns if `turns` is omitted). */
  messages?: readonly ChatMessageItem[];
  checkpoints?: readonly DesktopCheckpointRecord[];
  gitStatus?: GitStatusInfo | null;
  promptDraft: string;
  attachedFiles: readonly string[];
  activeEditorPath?: string;
  workspaceDir: string | null;
  files?: readonly WorkspaceTreeNode[];
  diffs?: readonly ProposedDiffEntry[];
  planSteps?: readonly PlanStepItem[];
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  modelId: string;
  availableModels: readonly string[];
  effort?: EffortLevel;
  planMode?: PlanMode;
  queueMode: "followUp" | "steer";
  environment?: "local" | "worktree" | "cloud";
  cloudSpacesAvailable?: boolean;
  isRunning?: boolean;
  contextTelemetry?: ContextTelemetry | null;
  slashCommands?: readonly SlashCommandEntry[];
  showThinkingTraces?: boolean;
  showTokenUsage?: boolean;
  showWelcomePrompts?: boolean;
  statusNote?: string;
  activeApprovalAnnouncement?: string;
  onSelectSession?: (sessionId: string) => void;
  onNewConversation?: (environment: "local" | "worktree" | "cloud") => void;
  onEnvironmentChange?: (environment: "local" | "worktree" | "cloud") => void;
  onPromptDraftChange: (value: string) => void;
  onSendPrompt: (
    overridePrompt?: string,
    overrideQueueMode?: "followUp" | "steer",
  ) => void;
  onRunUserCommand?: (command: string) => void;
  onCancelTurn?: () => void;
  onAttachFile?: (path: string) => void;
  onRemoveAttachment: (path: string) => void;
  onAttachActiveFile?: () => void;
  onModeChange: (mode: ApprovalMode) => void;
  onModelChange: (modelId: string) => void;
  onEffortChange?: (effort: EffortLevel) => void;
  onPlanModeChange?: (mode: PlanMode) => void;
  onQueueModeChange: (queueMode: "followUp" | "steer") => void;
  onCompactContext?: () => void;
  onSlashCommand?: (command: string) => void;
  onNewThread: () => void;
  onOpenFilePath?: (path: string) => void;
  onReviewDiff?: (path?: string) => void;
  onOpenCanvas?: (canvasId: string) => void;
  onOpenCodeRight?: (path: string) => void;
  onKeepAllDiffs?: () => void;
  onUndoAllDiffs?: () => void;
  onReviewWorktree?: () => void;
  onMergeWorktree?: () => void;
  onDiscardWorktree?: () => void;
  onResolvePermission?: (
    requestId: string,
    decision: PermissionDecision,
    scope?: string,
  ) => void;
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
  onRewindCheckpoint?: (checkpointId: string, scope: RewindScope) => void;
  onForkCheckpoint?: (checkpointId: string) => void;
  onCopyText?: (text: string) => void;
  onSearchWorkspace?: (
    query: string,
    kind?: "files" | "symbols",
  ) => Promise<WorkspaceSearchResult>;
}

export function AgentChatPane({
  session,
  projectName,
  turns: turnsProp,
  messages = [],
  checkpoints = [],
  gitStatus,
  promptDraft,
  attachedFiles,
  activeEditorPath,
  workspaceDir,
  files = [],
  diffs = [],
  planSteps = [],
  mode,
  approvalModes,
  modelId,
  availableModels,
  effort = "medium",
  planMode = "act",
  queueMode,
  environment = "local",
  cloudSpacesAvailable = false,
  isRunning = false,
  contextTelemetry,
  slashCommands,
  showThinkingTraces = false,
  showWelcomePrompts = true,
  statusNote,
  activeApprovalAnnouncement,
  onEnvironmentChange,
  onPromptDraftChange,
  onSendPrompt,
  onRunUserCommand,
  onCancelTurn,
  onAttachFile,
  onRemoveAttachment,
  onAttachActiveFile,
  onModeChange,
  onModelChange,
  onEffortChange,
  onPlanModeChange,
  onQueueModeChange,
  onCompactContext,
  onSlashCommand,
  onOpenFilePath,
  onReviewDiff,
  onOpenCanvas,
  onReviewWorktree,
  onMergeWorktree,
  onDiscardWorktree,
  onResolvePermission,
  onOpenInTerminal,
  onMoveToBackground,
  onStopTask,
  getSubagentTurns,
  onLoadSubagentTurns,
  onInspectSubagent,
  onRewindCheckpoint,
  onForkCheckpoint,
  onCopyText,
  onSearchWorkspace,
  onOpenCodeRight,
  onKeepAllDiffs,
  onUndoAllDiffs,
}: AgentChatPaneProps): React.JSX.Element {
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const contentHostRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const ignoreScrollSpyUntilRef = useRef(0);
  const [hasNewActivityBelow, setHasNewActivityBelow] = useState(false);

  // Normalize timeline: prefer Turn Items v2 `turns`, fallback seamlessly to `messages`
  const turns = useMemo<readonly TurnView[]>(() => {
    if (turnsProp !== undefined) return turnsProp;
    if (messages.length === 0) return [];
    const hydrated = hydrateSessionFromLegacyMessages(
      createEmptyTimelineStore(),
      session?.id ?? "default",
      messages,
    );
    return hydrated.get(session?.id ?? "default")?.turns ?? [];
  }, [turnsProp, messages, session?.id]);

  // Virtualizer for smooth 500+ turn timelines (`V4-E07-S03`), with SSR/static markup fallback
  const turnVirtualizer = useVirtualizer({
    count: turns.length,
    getScrollElement: () => messagesScrollRef.current,
    estimateSize: () => 220,
    overscan: 6,
  });
  const virtualItems = turnVirtualizer.getVirtualItems();
  const useVirtualizedRows =
    typeof window !== "undefined" &&
    Boolean(messagesScrollRef.current) &&
    virtualItems.length > 0;

  // Reset scroll state on session switch
  useEffect(() => {
    stickToBottomRef.current = true;
    setHasNewActivityBelow(false);
  }, [session?.id]);

  // Build hover-revealed right-gutter turn dots (shown when >= 4 turns)
  const turnDots = useMemo<ConversationTurnDot[]>(() => {
    return turns.map((t, index) => {
      const userItem = t.items.find((i) => i.kind === "user_message");
      const prompt =
        userItem && userItem.kind === "user_message"
          ? userItem.text
          : `Turn ${index + 1}`;
      const matchedCheckpoint = checkpoints[index];
      return {
        id: t.turnId,
        index,
        prompt,
        checkpointId: matchedCheckpoint?.id,
        state:
          t.status === "running"
            ? "running"
            : t.status === "failed"
              ? "error"
              : "idle",
      };
    });
  }, [turns, checkpoints]);

  const [activeTurnId, setActiveTurnId] = useState<string>("");

  useEffect(() => {
    setActiveTurnId(turnDots[turnDots.length - 1]?.id ?? "");
  }, [session?.id, turnDots.length]);

  // ResizeObserver sticky-bottom autoscroll (never scrollIntoView — preserves Allotment invariant)
  const scrollToBottom = useCallback(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stickToBottomRef.current = true;
    setHasNewActivityBelow(false);
  }, []);

  useEffect(() => {
    const scrollEl = messagesScrollRef.current;
    const hostEl = contentHostRef.current;
    if (!scrollEl || !hostEl || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      } else {
        setHasNewActivityBelow(true);
      }
    });
    observer.observe(hostEl);
    return () => observer.disconnect();
  }, [turns.length > 0]);

  const handleScroll = useCallback(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 48;
    stickToBottomRef.current = nearBottom;
    if (nearBottom) {
      setHasNewActivityBelow(false);
    }

    if (Date.now() < ignoreScrollSpyUntilRef.current) return;
    let current = "";
    if (useVirtualizedRows) {
      const vItems = turnVirtualizer.getVirtualItems();
      for (const vRow of vItems) {
        if (vRow.start <= el.scrollTop + 120 && vRow.end > el.scrollTop) {
          const turn = turns[vRow.index];
          if (turn) {
            current = turn.turnId;
          }
        }
      }
      if (!current && vItems.length > 0) {
        const first = vItems[0];
        if (first) {
          current = turns[first.index]?.turnId ?? "";
        }
      }
    } else {
      const nodes = el.querySelectorAll<HTMLElement>("[data-turn-id]");
      for (const node of nodes) {
        if (node.offsetTop - el.scrollTop <= 120) {
          current = node.dataset.turnId ?? "";
        }
      }
    }
    if (current) setActiveTurnId(current);
  }, [useVirtualizedRows, turnVirtualizer, turns]);

  const handleSelectTurn = useCallback(
    (turnId: string) => {
      setActiveTurnId(turnId);
      ignoreScrollSpyUntilRef.current = Date.now() + 400;
      const idx = turns.findIndex((t) => t.turnId === turnId);
      const el = messagesScrollRef.current;
      if (!el || idx < 0) return;
      stickToBottomRef.current = false;
      if (useVirtualizedRows) {
        turnVirtualizer.scrollToIndex(idx, { align: "start" });
        return;
      }
      const target = Array.from(
        el.querySelectorAll<HTMLElement>("[data-turn-id]"),
      ).find((node) => node.dataset.turnId === turnId);
      if (!target) return;
      el.scrollTop = Math.max(0, target.offsetTop - 16);
    },
    [turns, useVirtualizedRows, turnVirtualizer],
  );

  const isWorktree =
    session?.metadata?.environment === "worktree" ||
    session?.metadata?.worktree === true;
  const worktreeBranch =
    typeof session?.metadata?.branchName === "string"
      ? session.metadata.branchName
      : "worktree";

  const repoDisplayName =
    projectName ||
    (workspaceDir ? workspaceDir.split("/").filter(Boolean).pop() : undefined) ||
    "this workspace";

  const dirtyCount = gitStatus?.files?.length ?? 0;

  // 3 repo-aware starter chips for calm Welcome screen (04-§3.5)
  const starterChips = useMemo(
    () => [
      {
        label:
          dirtyCount > 0
            ? `Review ${dirtyCount} uncommitted change${dirtyCount === 1 ? "" : "s"}`
            : "Review recent changes",
        icon: GitCompare,
        prompt:
          "Review the current uncommitted git changes in this repository and flag any bugs, edge cases, or missing tests.",
      },
      {
        label: "Map this codebase",
        icon: Compass,
        prompt:
          "Inspect this workspace structure and summarize the key packages, entrypoints, and architecture patterns.",
      },
      {
        label: "Run test suite",
        icon: CheckCircle2,
        prompt:
          "Run the relevant unit tests for this workspace and report the exact pass/fail results.",
      },
    ],
    [dirtyCount],
  );

  const isWelcome = turns.length === 0;

  const composerElement = (
    <div className="composer-column">
      {planSteps.length > 0 && (
        <PlanProgressCard
          steps={planSteps}
          planMode={planMode}
          onApproveAndExecute={
            planMode === "plan"
              ? () => {
                  onPlanModeChange?.("act");
                  onSendPrompt("Plan approved. Proceed with execution.");
                }
              : undefined
          }
        />
      )}

      {diffs.length > 0 && onReviewDiff && (
        <WorkingSetBar
          diffs={diffs}
          onReviewDiff={onReviewDiff}
          onOpenCode={onOpenCodeRight ?? onOpenFilePath}
          onKeepAll={onKeepAllDiffs}
          onUndoAll={onUndoAllDiffs}
        />
      )}

      <SmartComposer
        promptDraft={promptDraft}
        attachedFiles={attachedFiles}
        activeEditorPath={activeEditorPath}
        files={files}
        isRunning={isRunning}
        isFirstTurn={isWelcome}
        modelId={modelId}
        availableModels={availableModels}
        mode={mode}
        approvalModes={approvalModes}
        effort={effort}
        planMode={planMode}
        queueMode={queueMode}
        environment={environment}
        cloudSpacesAvailable={cloudSpacesAvailable}
        contextTelemetry={contextTelemetry}
        slashCommands={slashCommands}
        statusNote={statusNote}
        onSearchWorkspace={onSearchWorkspace}
        onPromptDraftChange={onPromptDraftChange}
        onSendPrompt={onSendPrompt}
        onRunUserCommand={onRunUserCommand}
        onCancelTurn={onCancelTurn}
        onAttachFile={onAttachFile}
        onRemoveAttachment={onRemoveAttachment}
        onAttachActiveFile={onAttachActiveFile}
        onModelChange={onModelChange}
        onModeChange={onModeChange}
        onEffortChange={onEffortChange}
        onPlanModeChange={onPlanModeChange}
        onQueueModeChange={onQueueModeChange}
        onEnvironmentChange={onEnvironmentChange}
        onCompactContext={onCompactContext}
        onSlashCommand={onSlashCommand}
      />
    </div>
  );

  return (
    <section className="chat-pane" aria-label="Agent Conversation">
      {/* Dedicated assertive screen-reader live slot strictly for approval prompts */}
      <div className="sr-only" role="status" aria-live="assertive" aria-atomic="true">
        {activeApprovalAnnouncement || ""}
      </div>

      {/* Worktree contextual chip ONLY when thread is running in an isolated git worktree */}
      {isWorktree && (
        <div className="worktree-strip">
          <span className="worktree-chip">
            <Icon icon={GitBranch} size="meta" />
            <span>worktree: {worktreeBranch}</span>
          </span>
          <div className="worktree-strip-actions">
            {onReviewWorktree && (
              <button
                type="button"
                className="btn btn-sm btn-subtle"
                onClick={onReviewWorktree}
              >
                <Icon icon={GitCompare} size="meta" />
                <span>Review</span>
              </button>
            )}
            {onMergeWorktree && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={onMergeWorktree}
              >
                <Icon icon={GitMerge} size="meta" />
                <span>Merge</span>
              </button>
            )}
            {onDiscardWorktree && (
              <button
                type="button"
                className="btn btn-sm btn-subtle"
                onClick={onDiscardWorktree}
              >
                <Icon icon={Trash2} size="meta" />
                <span>Discard</span>
              </button>
            )}
          </div>
        </div>
      )}

      {isWelcome ? (
        <main className="welcome-center-shell" aria-label="New conversation">
          <div className="welcome-center-inner">
            <div className="welcome-greeting-row">
              <HarnessLogo size={24} variant="mark" className="welcome-mark-muted" />
              <h1 className="welcome-greeting-title">
                What should we build in <span>{repoDisplayName}</span>?
              </h1>
            </div>

            {composerElement}

            {showWelcomePrompts ? (
              <div className="welcome-chip-row">
                {starterChips.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    className="welcome-suggestion-chip"
                    onClick={() => onSendPrompt(chip.prompt)}
                  >
                    <Icon icon={chip.icon} size="meta" />
                    <span>{chip.label}</span>
                  </button>
                ))}
              </div>
            ) : (
              <EmptyState
                icon={Sparkles}
                message={`Start a new turn in ${repoDisplayName}.`}
              />
            )}
          </div>
        </main>
      ) : (
        <>
          <div className="chat-messages-stage">
            <main
              ref={messagesScrollRef}
              className={`messages-scroll ${turnDots.length > 0 ? "has-turn-rail" : ""}`.trim()}
              role="log"
              aria-live="polite"
              aria-relevant="additions"
              onScroll={handleScroll}
            >
              <div ref={contentHostRef} className="turn-stream">
                {useVirtualizedRows ? (
                  <div
                    style={{
                      height: `${turnVirtualizer.getTotalSize()}px`,
                      width: "100%",
                      position: "relative",
                    }}
                  >
                    {virtualItems.map((vRow) => {
                      const turn = turns[vRow.index];
                      if (!turn) return null;
                      const matchingCp = checkpoints[vRow.index];
                      return (
                        <div
                          key={turn.turnId}
                          data-index={vRow.index}
                          ref={turnVirtualizer.measureElement}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            transform: `translateY(${vRow.start}px)`,
                          }}
                        >
                          <TurnBlock
                            turn={turn}
                            showThinkingByDefault={showThinkingTraces}
                            onResolvePermission={onResolvePermission}
                            onOpenFilePath={onOpenFilePath}
                            onOpenDiffPath={onReviewDiff}
                            onOpenCanvas={onOpenCanvas}
                            onOpenInTerminal={onOpenInTerminal}
                            onMoveToBackground={onMoveToBackground}
                            onStopTask={onStopTask}
                            getSubagentTurns={getSubagentTurns}
                            onLoadSubagentTurns={onLoadSubagentTurns}
                            onInspectSubagent={onInspectSubagent}
                            onCopyText={onCopyText}
                            disableRetry={isRunning}
                            onRetryTurn={(t) => {
                              if (isRunning) return;
                              const userMsg = t.items.find(
                                (i) => i.kind === "user_message",
                              );
                              if (userMsg && userMsg.kind === "user_message") {
                                onSendPrompt(userMsg.text);
                              }
                            }}
                            onRestoreCheckpoint={
                              matchingCp && onRewindCheckpoint
                                ? () => onRewindCheckpoint(matchingCp.id, "both")
                                : undefined
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  turns.map((turn, idx) => {
                    const matchingCp = checkpoints[idx];
                    return (
                      <TurnBlock
                        key={turn.turnId}
                        turn={turn}
                        showThinkingByDefault={showThinkingTraces}
                        onResolvePermission={onResolvePermission}
                        onOpenFilePath={onOpenFilePath}
                        onOpenDiffPath={onReviewDiff}
                        onOpenCanvas={onOpenCanvas}
                        onOpenInTerminal={onOpenInTerminal}
                        onMoveToBackground={onMoveToBackground}
                        onStopTask={onStopTask}
                        getSubagentTurns={getSubagentTurns}
                        onLoadSubagentTurns={onLoadSubagentTurns}
                        onInspectSubagent={onInspectSubagent}
                        onCopyText={onCopyText}
                        disableRetry={isRunning}
                        onRetryTurn={(t) => {
                          if (isRunning) return;
                          const userMsg = t.items.find(
                            (i) => i.kind === "user_message",
                          );
                          if (userMsg && userMsg.kind === "user_message") {
                            onSendPrompt(userMsg.text);
                          }
                        }}
                        onRestoreCheckpoint={
                          matchingCp && onRewindCheckpoint
                            ? () => onRewindCheckpoint(matchingCp.id, "both")
                            : undefined
                        }
                      />
                    );
                  })
                )}
              </div>
            </main>

            {hasNewActivityBelow && (
              <button
                type="button"
                className="new-activity-pill"
                onClick={scrollToBottom}
              >
                <Icon icon={ArrowDown} size="meta" />
                <span>New activity</span>
              </button>
            )}

            {/* Hover-revealed right-gutter minimap when >= 4 turns */}
            <ConversationTurnRail
              turns={turnDots}
              activeTurnId={activeTurnId}
              onSelectTurn={handleSelectTurn}
              onRestoreBoth={
                onRewindCheckpoint
                  ? (cpId) => onRewindCheckpoint(cpId, "both")
                  : undefined
              }
              onRestoreCodeOnly={
                onRewindCheckpoint
                  ? (cpId) => onRewindCheckpoint(cpId, "workspace")
                  : undefined
              }
              onFork={onForkCheckpoint}
              onEditAndResubmit={(prompt) => {
                onPromptDraftChange(prompt);
              }}
            />
          </div>

          <div className="composer-region">{composerElement}</div>
        </>
      )}
    </section>
  );
}
