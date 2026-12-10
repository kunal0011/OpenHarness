import React, { useDeferredValue, useMemo, useState } from "react";
import {
  Brain,
  ClipboardList,
  Cpu,
  FileCode2,
  Paperclip,
  Send,
  Shield,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type {
  ApprovalMode,
  ContextTelemetry,
  EffortLevel,
  PlanMode,
  WorkspaceTreeNode,
} from "../lib/types";
import { PopoverMenu } from "./PopoverMenu";

export const SLASH_COMMANDS: ReadonlyArray<{
  command: string;
  label: string;
  description: string;
}> = [
  { command: "/plan", label: "/plan", description: "Switch to read-only Planning mode" },
  { command: "/act", label: "/act", description: "Switch to full Execution (Act) mode" },
  { command: "/compact", label: "/compact", description: "Compact conversation context now" },
  { command: "/diff", label: "/diff", description: "Open Right-Side Diff & Review inspector" },
  { command: "/worktree", label: "/worktree", description: "Create isolated Git worktree thread" },
  { command: "/rewind", label: "/rewind", description: "Open ShadowGit Rewind Checkpoints" },
];

const EFFORT_ITEMS = [
  { id: "low", label: "Low Effort", badge: "fast" },
  { id: "medium", label: "Medium Effort", badge: "balanced" },
  { id: "high", label: "High Effort", badge: "deep" },
  { id: "max", label: "Max Reasoning", badge: "opus" },
] as const;

const QUEUE_MODE_ITEMS = [
  { id: "followUp", label: "Queue: followUp", description: "Wait for current turn to finish" },
  { id: "steer", label: "Queue: steer", description: "Inject into next tool step mid-turn" },
] as const;

function flattenWorkspacePaths(
  nodes: readonly WorkspaceTreeNode[],
  acc: string[] = [],
): string[] {
  for (const node of nodes) {
    if (node.type === "file") {
      acc.push(node.path);
    } else if (node.children) {
      flattenWorkspacePaths(node.children, acc);
    }
    if (acc.length >= 200) break;
  }
  return acc;
}

export interface SmartComposerProps {
  promptDraft: string;
  attachedFiles: readonly string[];
  activeEditorPath?: string;
  files?: readonly WorkspaceTreeNode[];
  isRunning?: boolean;
  statusNote?: string;
  modelId: string;
  availableModels: readonly string[];
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  effort?: EffortLevel;
  planMode?: PlanMode;
  queueMode: "followUp" | "steer";
  contextTelemetry?: ContextTelemetry | null;
  onPromptDraftChange: (value: string) => void;
  onSendPrompt: (overridePrompt?: string) => void;
  onCancelTurn?: () => void;
  onAttachFile?: (path: string) => void;
  onAttachActiveFile?: () => void;
  onRemoveAttachment: (path: string) => void;
  onModelChange: (modelId: string) => void;
  onModeChange: (mode: ApprovalMode) => void;
  onEffortChange?: (effort: EffortLevel) => void;
  onPlanModeChange?: (mode: PlanMode) => void;
  onQueueModeChange: (queueMode: "followUp" | "steer") => void;
  onCompactContext?: () => void;
  onSlashCommand?: (command: string) => void;
}

export function SmartComposer({
  promptDraft,
  attachedFiles,
  activeEditorPath,
  files = [],
  isRunning = false,
  statusNote,
  modelId,
  availableModels,
  mode,
  approvalModes,
  effort = "medium",
  planMode = "act",
  queueMode,
  contextTelemetry,
  onPromptDraftChange,
  onSendPrompt,
  onCancelTurn,
  onAttachFile,
  onAttachActiveFile,
  onRemoveAttachment,
  onModelChange,
  onModeChange,
  onEffortChange,
  onPlanModeChange,
  onQueueModeChange,
  onCompactContext,
  onSlashCommand,
}: SmartComposerProps): React.JSX.Element {
  const [completionIndex, setCompletionIndex] = useState(0);

  const flatFiles = useMemo(() => flattenWorkspacePaths(files), [files]);

  const mentionMatch = useMemo(() => {
    const match = promptDraft.match(/(?:^|\s)@([^\s@]*)$/);
    return match ? match[1] ?? "" : null;
  }, [promptDraft]);

  const slashMatch = useMemo(() => {
    if (!promptDraft.startsWith("/")) return null;
    if (promptDraft.includes(" ")) return null;
    return promptDraft.slice(1).toLowerCase();
  }, [promptDraft]);

  const deferredMention = useDeferredValue(mentionMatch);
  const deferredSlash = useDeferredValue(slashMatch);

  const fileSuggestions = useMemo(() => {
    if (deferredMention === null) return [];
    const q = deferredMention.toLowerCase();
    return flatFiles
      .filter((p) => !q || p.toLowerCase().includes(q))
      .slice(0, 8);
  }, [deferredMention, flatFiles]);

  const slashSuggestions = useMemo(() => {
    if (deferredSlash === null) return [];
    return SLASH_COMMANDS.filter(
      (c) =>
        !deferredSlash ||
        c.command.slice(1).startsWith(deferredSlash) ||
        c.description.toLowerCase().includes(deferredSlash),
    );
  }, [deferredSlash]);

  const applyFileMention = (filePath: string) => {
    onAttachFile?.(filePath);
    const replaced = promptDraft.replace(/@([^\s@]*)$/, "");
    onPromptDraftChange(replaced);
    setCompletionIndex(0);
  };

  const applySlashCommand = (command: string) => {
    onPromptDraftChange("");
    setCompletionIndex(0);
    onSlashCommand?.(command);
  };

  const modelItems = useMemo(
    () =>
      availableModels.map((id) => ({
        id,
        label: id,
        badge: id.startsWith("ollama/") ? "Local" : undefined,
      })),
    [availableModels],
  );

  const modeItems = useMemo(
    () =>
      approvalModes.map((m) => ({
        id: m,
        label:
          m === "manual"
            ? "Manual Approval"
            : m === "agent_auto"
              ? "Agent Auto"
              : m === "classifier_auto"
                ? "Safety Classifier"
                : "Full Auto",
        badge: m,
      })),
    [approvalModes],
  );

  const utilPct = contextTelemetry?.utilizationPct ?? 0;
  const ringCircumference = 2 * Math.PI * 6;
  const ringOffset =
    ringCircumference - (Math.min(100, Math.max(0, utilPct)) / 100) * ringCircumference;

  return (
    <form
      className={`smart-composer ${isRunning ? "is-running" : ""} ${planMode === "plan" ? "is-plan-mode" : ""}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (slashMatch !== null && slashSuggestions.length > 0) {
          applySlashCommand(slashSuggestions[0]!.command);
          return;
        }
        onSendPrompt();
      }}
    >
      {statusNote && (
        <div className="composer-status-banner" role="status" aria-live="polite">
          {statusNote}
        </div>
      )}

      {fileSuggestions.length > 0 && (
        <div className="composer-inline-popover" role="listbox" aria-label="Attach File">
          {fileSuggestions.map((filePath, idx) => (
            <button
              key={filePath}
              type="button"
              className={`popover-item ${idx === completionIndex ? "is-focused" : ""}`}
              onClick={() => applyFileMention(filePath)}
            >
              <span className="popover-item-left">
                <FileCode2 size={12} className="accent-icon" />
                <span className="popover-item-label">{filePath}</span>
              </span>
              <span className="popover-item-badge">@attach</span>
            </button>
          ))}
        </div>
      )}

      {slashSuggestions.length > 0 && (
        <div className="composer-inline-popover" role="listbox" aria-label="Slash Commands">
          {slashSuggestions.map((cmd, idx) => (
            <button
              key={cmd.command}
              type="button"
              className={`popover-item ${idx === completionIndex ? "is-focused" : ""}`}
              onClick={() => applySlashCommand(cmd.command)}
            >
              <span className="popover-item-left">
                <Sparkles size={12} className="accent-icon" />
                <span className="popover-item-text">
                  <span className="popover-item-label">{cmd.label}</span>
                  <span className="popover-item-desc">{cmd.description}</span>
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      {attachedFiles.length > 0 && (
        <div className="composer-attachments">
          {attachedFiles.map((filePath) => (
            <span key={filePath} className="attachment-chip">
              <FileCode2 size={11} />
              <span>{filePath}</span>
              <button
                type="button"
                className="chip-remove"
                onClick={() => onRemoveAttachment(filePath)}
                aria-label={`Remove ${filePath}`}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      <textarea
        className="composer-textarea"
        value={promptDraft}
        onChange={(e) => {
          setCompletionIndex(0);
          onPromptDraftChange(e.target.value);
        }}
        onKeyDown={(e) => {
          if (fileSuggestions.length > 0 || slashSuggestions.length > 0) {
            const count = fileSuggestions.length || slashSuggestions.length;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setCompletionIndex((i) => Math.min(count - 1, i + 1));
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setCompletionIndex((i) => Math.max(0, i - 1));
              return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              if (fileSuggestions.length > 0 && fileSuggestions[completionIndex]) {
                applyFileMention(fileSuggestions[completionIndex]!);
              } else if (slashSuggestions[completionIndex]) {
                applySlashCommand(slashSuggestions[completionIndex]!.command);
              }
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onSendPrompt();
          }
        }}
        placeholder={
          planMode === "plan"
            ? "Plan mode: explore repo & draft execution plan… (@ to attach file, / for commands)"
            : isRunning
              ? "Agent running — type steering instruction (Enter) or Stop…"
              : "Ask Harness anything… (@ to attach files, / for commands, Shift+Enter newline)"
        }
        rows={3}
      />

      <div className="composer-footer">
        <div className="composer-footer-left">
          <PopoverMenu
            value={modelId}
            items={modelItems}
            onSelect={onModelChange}
            triggerIcon={<Cpu size={12} />}
            triggerLabel={modelId}
            searchable
            searchPlaceholder="Switch model…"
            placement="top-left"
            width={280}
            ariaLabel="Model Selector"
          />

          {onPlanModeChange && (
            <button
              type="button"
              className={`composer-pill-btn ${planMode === "plan" ? "is-plan" : ""}`}
              onClick={() =>
                onPlanModeChange(planMode === "plan" ? "act" : "plan")
              }
              title="Toggle Plan Mode (read-only exploration) vs Act Mode"
            >
              <ClipboardList size={11} />
              <span>{planMode === "plan" ? "Plan" : "Act"}</span>
            </button>
          )}

          {onEffortChange && (
            <PopoverMenu
              value={effort}
              items={EFFORT_ITEMS}
              onSelect={(v) => onEffortChange(v as EffortLevel)}
              triggerIcon={<Brain size={11} />}
              triggerLabel={effort}
              placement="top-left"
              width={210}
              ariaLabel="Reasoning Effort"
            />
          )}

          <PopoverMenu
            value={mode}
            items={modeItems}
            onSelect={(v) => onModeChange(v as ApprovalMode)}
            triggerIcon={<Shield size={11} />}
            triggerLabel={mode}
            placement="top-left"
            width={230}
            ariaLabel="Approval Posture"
          />

          {activeEditorPath && onAttachActiveFile && (
            <button
              type="button"
              className="composer-pill-btn"
              onClick={onAttachActiveFile}
              title={`Attach ${activeEditorPath}`}
            >
              <Paperclip size={11} />
              <span>{activeEditorPath.split("/").pop()}</span>
            </button>
          )}
        </div>

        <div className="composer-footer-right">
          {contextTelemetry && (
            <button
              type="button"
              className="context-ring-btn"
              onClick={onCompactContext}
              title={`${contextTelemetry.inputTokens.toLocaleString()} / ${contextTelemetry.contextWindow.toLocaleString()} tokens ($${contextTelemetry.costUsd.toFixed(4)}) — Click to /compact`}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <circle
                  cx="8"
                  cy="8"
                  r="6"
                  fill="none"
                  stroke="var(--border-strong)"
                  strokeWidth="2"
                />
                <circle
                  cx="8"
                  cy="8"
                  r="6"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeDasharray={ringCircumference}
                  strokeDashoffset={ringOffset}
                  transform="rotate(-90 8 8)"
                />
              </svg>
              <span>{Math.round(utilPct)}%</span>
            </button>
          )}

          <PopoverMenu
            value={queueMode}
            items={QUEUE_MODE_ITEMS}
            onSelect={(v) => onQueueModeChange(v as "followUp" | "steer")}
            triggerLabel={queueMode === "steer" ? "Steer" : "FollowUp"}
            placement="top-right"
            width={230}
            ariaLabel="Turn Queue Mode"
          />

          {isRunning && onCancelTurn && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              onClick={onCancelTurn}
              title="Stop active agent turn"
            >
              <Square size={11} />
              <span>Stop</span>
            </button>
          )}

          <button
            type="submit"
            className="btn btn-primary btn-send"
            disabled={!promptDraft.trim()}
          >
            <Send size={12} />
            <span>{isRunning && queueMode === "steer" ? "Steer" : "Send"}</span>
          </button>
        </div>
      </div>
    </form>
  );
}
