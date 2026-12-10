import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  FileCode2,
  GitBranch,
  GitCompare,
  GitMerge,
  Loader2,
  Plus,
  Trash2,
} from "lucide-react";
import type {
  ApprovalMode,
  ChatMessageItem,
  ContextTelemetry,
  DesktopSessionRecord,
  EffortLevel,
  PlanMode,
  PlanStepItem,
  ProposedDiffEntry,
  ThreadProgressState,
  WorkspaceTreeNode,
} from "../lib/types";
import { HarnessLogo } from "./HarnessLogo";
import {
  ConversationTurnRail,
  type ConversationTurnDot,
} from "./ConversationTurnRail";
import { PlanProgressCard } from "./PlanProgressCard";
import { SmartComposer } from "./SmartComposer";
import { ToolActivityGroup } from "./ToolActivityGroup";
import { WorkingSetBar } from "./WorkingSetBar";

export interface AgentChatPaneProps {
  session?: DesktopSessionRecord;
  projectName?: string;
  projectSessions?: readonly DesktopSessionRecord[];
  sessionStates?: Record<string, ThreadProgressState>;
  messages: readonly ChatMessageItem[];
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
  isRunning?: boolean;
  contextTelemetry?: ContextTelemetry | null;
  showThinkingTraces?: boolean;
  showTokenUsage?: boolean;
  showWelcomePrompts?: boolean;
  statusNote?: string;
  onSelectSession?: (sessionId: string) => void;
  onNewConversation?: (environment: "local" | "worktree" | "cloud") => void;
  onPromptDraftChange: (value: string) => void;
  onSendPrompt: (overridePrompt?: string) => void;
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
  onOpenCodeRight?: (path: string) => void;
  onKeepAllDiffs?: () => void;
  onUndoAllDiffs?: () => void;
  onReviewWorktree?: () => void;
  onMergeWorktree?: () => void;
  onDiscardWorktree?: () => void;
}

const STARTER_PROMPTS: ReadonlyArray<{
  title: string;
  description: string;
  prompt: string;
  Icon: React.ComponentType<{ size?: number }>;
}> = [
  {
    title: "Map this codebase",
    description: "Trace packages, entrypoints, and module boundaries across the workspace.",
    prompt:
      "Inspect this workspace structure and summarize the key packages, entrypoints, and architecture patterns.",
    Icon: Compass,
  },
  {
    title: "Review uncommitted changes",
    description: "Inspect working tree diffs and surface edge cases or missing tests.",
    prompt:
      "Review the current uncommitted git changes in this repository and flag any bugs, edge cases, or missing tests.",
    Icon: GitCompare,
  },
  {
    title: "Run test suite",
    description: "Execute workspace checks inside the sandbox and summarize failures.",
    prompt:
      "Run the relevant unit tests for this workspace and report the exact pass/fail results.",
    Icon: CheckCircle2,
  },
];

function CodeBlockWithCopy({
  language,
  code,
}: {
  language?: string;
  code: string;
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{language || "text"}</span>
        <button
          type="button"
          className="md-copy-btn"
          onClick={handleCopy}
          title="Copy code"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function ThinkingBlock({ text }: { text: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="thinking-accordion">
      <button
        type="button"
        className="thinking-toggle"
        onClick={() => setOpen((o) => !o)}
      >
        <Brain size={12} />
        <span>Reasoning trace ({text.length} chars)</span>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      </button>
      {open && <pre className="thinking-body">{text}</pre>}
    </div>
  );
}

export function AgentChatPane({
  session,
  messages,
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
  isRunning = false,
  contextTelemetry,
  showThinkingTraces = true,
  showTokenUsage = true,
  showWelcomePrompts = true,
  statusNote,
  onNewConversation,
  onPromptDraftChange,
  onSendPrompt,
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
  onNewThread,
  onOpenFilePath,
  onReviewDiff,
  onOpenCodeRight,
  onKeepAllDiffs,
  onUndoAllDiffs,
  onReviewWorktree,
  onMergeWorktree,
  onDiscardWorktree,
}: AgentChatPaneProps): React.JSX.Element {
  const messagesScrollRef = useRef<HTMLDivElement | null>(null);
  const ignoreScrollSpyUntilRef = useRef(0);

  const turnDots = useMemo<ConversationTurnDot[]>(() => {
    const out: ConversationTurnDot[] = [];
    let userCount = 0;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.role !== "user") continue;
      let hasSystemError = false;
      for (let j = i + 1; j < messages.length; j += 1) {
        const next = messages[j]!;
        if (next.role === "user") break;
        if (next.role === "system") {
          hasSystemError = true;
          break;
        }
      }
      out.push({
        id: msg.id,
        index: userCount,
        prompt: msg.text,
        state: hasSystemError ? "error" : "idle",
      });
      userCount += 1;
    }
    if (out.length > 0 && isRunning && out[out.length - 1]!.state !== "error") {
      const last = out[out.length - 1]!;
      out[out.length - 1] = { ...last, state: "running" };
    }
    return out;
  }, [messages, isRunning]);

  const [activeTurnId, setActiveTurnId] = useState<string>("");

  useEffect(() => {
    const latestTurnId = turnDots[turnDots.length - 1]?.id ?? "";
    setActiveTurnId(latestTurnId);
  }, [session?.id, turnDots.length]);

  useEffect(() => {
    const el = messagesScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length, messages[messages.length - 1]?.text]);

  const handleSelectTurn = useCallback((turnId: string) => {
    setActiveTurnId(turnId);
    ignoreScrollSpyUntilRef.current = Date.now() + 400;
    const el = messagesScrollRef.current;
    if (!el) return;
    const target = Array.from(
      el.querySelectorAll<HTMLElement>("[data-turn-id]"),
    ).find((node) => node.dataset.turnId === turnId);
    if (!target) return;
    el.scrollTo({
      top: Math.max(0, target.offsetTop - 16),
      behavior: "smooth",
    });
  }, []);

  const handleMessagesScroll = useCallback(() => {
    if (Date.now() < ignoreScrollSpyUntilRef.current) return;
    const el = messagesScrollRef.current;
    if (!el) return;
    const turnEls = Array.from(
      el.querySelectorAll<HTMLElement>("[data-turn-id]"),
    );
    if (turnEls.length === 0) return;
    const nearBottom =
      el.scrollTop + el.clientHeight >= el.scrollHeight - 24;
    if (nearBottom) {
      const lastId = turnEls[turnEls.length - 1]?.dataset.turnId ?? "";
      if (lastId) {
        setActiveTurnId((cur) => (cur === lastId ? cur : lastId));
      }
      return;
    }
    let nextActive = turnEls[0]?.dataset.turnId ?? "";
    for (const node of turnEls) {
      if (node.offsetTop <= el.scrollTop + 56) {
        nextActive = node.dataset.turnId ?? nextActive;
      } else {
        break;
      }
    }
    if (nextActive) {
      setActiveTurnId((cur) => (cur === nextActive ? cur : nextActive));
    }
  }, []);

  const branchName =
    typeof session?.metadata?.branchName === "string"
      ? session.metadata.branchName
      : null;
  const isWorktree =
    session?.metadata?.environment === "worktree" ||
    session?.metadata?.worktree === true;

  return (
    <section className="chat-pane" aria-label="Agent HQ Thread">
      <header className="chat-topbar">
        <div className="chat-thread-meta">
          <HarnessLogo size={16} variant="badge" />
          <div>
            <div className="chat-thread-title">
              {session?.title || "New Conversation"}
              {isWorktree && branchName && (
                <span className="worktree-badge">
                  <GitBranch size={10} />
                  <span>{branchName}</span>
                </span>
              )}
            </div>
            <div className="chat-thread-sub">
              {session?.workspaceDir || workspaceDir || "No workspace mounted"}
            </div>
          </div>
        </div>

        <div className="chat-controls">
          {isWorktree && (
            <div className="worktree-action-bar">
              {onReviewWorktree && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={onReviewWorktree}
                >
                  Review Worktree
                </button>
              )}
              {onMergeWorktree && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onMergeWorktree}
                >
                  <GitMerge size={11} />
                  <span>Merge</span>
                </button>
              )}
              {onDiscardWorktree && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={onDiscardWorktree}
                  title="Discard worktree & branch"
                >
                  <Trash2 size={11} />
                </button>
              )}
            </div>
          )}

          {onNewConversation ? (
            <div className="chat-new-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onNewConversation("local")}
                title="New conversation in this project (⌘N)"
              >
                <Plus size={12} />
                <span>New</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onNewConversation("worktree")}
                title="New isolated Git worktree conversation"
              >
                <GitBranch size={11} />
                <span>Worktree</span>
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onNewThread}
              title="New Conversation (⌘N)"
            >
              <Plus size={12} />
              <span>New</span>
            </button>
          )}
        </div>
      </header>

      <div className="chat-messages-stage">
        {turnDots.length > 0 && (
          <ConversationTurnRail
            turns={turnDots}
            activeTurnId={activeTurnId || turnDots[turnDots.length - 1]!.id}
            onSelectTurn={handleSelectTurn}
          />
        )}
        <div
          className={`messages-scroll${turnDots.length > 0 ? " has-turn-rail" : ""}`}
          ref={messagesScrollRef}
          onScroll={handleMessagesScroll}
        >
        {planSteps.length > 0 && (
          <div className="pinned-plan-host">
            <PlanProgressCard
              steps={planSteps}
              planMode={planMode}
              onApproveAndExecute={
                onPlanModeChange ? () => onPlanModeChange("act") : undefined
              }
            />
          </div>
        )}

        {messages.length === 0 ? (
          <div className="welcome-stage">
            <div className="welcome-brand-logo">
              <HarnessLogo size={44} variant="app" />
            </div>
            <h1 className="welcome-title">
              What are we building?
            </h1>
            <p className="welcome-subtitle">
              Run parallel threads across workspaces and isolated Git worktrees, inspect diffs beside source code, and steer execution inline.
            </p>

            {showWelcomePrompts && (
              <div className="starter-list" role="list">
                {STARTER_PROMPTS.map(({ title, description, prompt, Icon }) => (
                  <button
                    key={title}
                    type="button"
                    role="listitem"
                    className="starter-row"
                    onClick={() => onSendPrompt(prompt)}
                  >
                    <span className="starter-icon" aria-hidden="true">
                      <Icon size={14} />
                    </span>
                    <span className="starter-copy">
                      <span className="starter-title">{title}</span>
                      <span className="starter-desc">{description}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}

            <div className="welcome-hints">
              <span>
                <kbd className="kbd-chip">⌘K</kbd> Commands
              </span>
              <span>
                <kbd className="kbd-chip">@</kbd> Attach file
              </span>
              <span>
                <kbd className="kbd-chip">/</kbd> Slash actions
              </span>
              <span>
                <kbd className="kbd-chip">⌘J</kbd> Terminal
              </span>
            </div>
          </div>
        ) : (
          messages.map((msg, idx) => {
            const isStreamingThisMsg =
              isRunning && msg.role === "assistant" && idx === messages.length - 1;
            return (
              <article
                key={msg.id}
                data-turn-id={msg.role === "user" ? msg.id : undefined}
                className={`message-card role-${msg.role}${idx < messages.length - 6 ? " is-deferred" : ""}`}
              >
                <header className="message-head">
                  <span className="message-role">
                    {msg.role === "user"
                      ? "You"
                      : msg.role === "assistant"
                        ? "Harness"
                        : "System"}
                  </span>
                  {showTokenUsage && msg.usage && (
                    <span className="message-usage">
                      {msg.usage.inputTokens ?? 0} in / {msg.usage.outputTokens ?? 0} out
                    </span>
                  )}
                </header>

                {msg.attachedFiles && msg.attachedFiles.length > 0 && (
                  <div className="msg-attachments">
                    {msg.attachedFiles.map((filePath) => (
                      <button
                        key={filePath}
                        type="button"
                        className="attachment-chip"
                        onClick={() => onOpenFilePath?.(filePath)}
                      >
                        <FileCode2 size={11} />
                        <span>{filePath}</span>
                      </button>
                    ))}
                  </div>
                )}

                {showThinkingTraces && msg.thinking && (
                  <ThinkingBlock text={msg.thinking} />
                )}

                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <ToolActivityGroup
                    toolCalls={msg.toolCalls}
                    onOpenFilePath={onOpenFilePath}
                  />
                )}

                {(msg.text || isStreamingThisMsg) && (
                  <div className="message-markdown">
                    {msg.text ? (
                      <ReactMarkdown
                        remarkPlugins={[remarkGfm]}
                        components={{
                          code({ className, children, ...props }) {
                            const match = /language-(\w+)/.exec(className || "");
                            const raw = String(children).replace(/\n$/, "");
                            if (match || raw.includes("\n")) {
                              return (
                                <CodeBlockWithCopy
                                  language={match?.[1]}
                                  code={raw}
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
                        {msg.text}
                      </ReactMarkdown>
                    ) : (
                      <span className="streaming-placeholder">
                        <Loader2 size={13} className="spin" /> Working…
                      </span>
                    )}
                  </div>
                )}
              </article>
            );
          })
        )}
        </div>
      </div>

      <div className="composer-region">
        {onReviewDiff && (
          <WorkingSetBar
            diffs={diffs}
            onReviewDiff={onReviewDiff}
            onOpenCode={onOpenCodeRight}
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
          statusNote={statusNote}
          modelId={modelId}
          availableModels={availableModels}
          mode={mode}
          approvalModes={approvalModes}
          effort={effort}
          planMode={planMode}
          queueMode={queueMode}
          contextTelemetry={contextTelemetry}
          onPromptDraftChange={onPromptDraftChange}
          onSendPrompt={onSendPrompt}
          onCancelTurn={onCancelTurn}
          onAttachFile={onAttachFile}
          onAttachActiveFile={onAttachActiveFile}
          onRemoveAttachment={onRemoveAttachment}
          onModelChange={onModelChange}
          onModeChange={onModeChange}
          onEffortChange={onEffortChange}
          onPlanModeChange={onPlanModeChange}
          onQueueModeChange={onQueueModeChange}
          onCompactContext={onCompactContext}
          onSlashCommand={onSlashCommand}
        />
      </div>
    </section>
  );
}
