import React, { useState } from "react";
import { ShieldAlert } from "lucide-react";
import type { PermissionDecision } from "../lib/types";
import { Icon } from "./Icon";

export interface ApprovalCardProps {
  requestId: string;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
  cwd?: string;
  onResolve: (
    requestId: string,
    decision: PermissionDecision,
    scope?: string,
  ) => void;
}

function deriveApprovalPresentation(
  toolName: string,
  args: Record<string, unknown>,
): { title: string; commandText: string; scopePrefix: string } {
  const lower = toolName.toLowerCase();
  if (lower === "bash" || lower === "exec" || lower === "shell") {
    const cmd = String(args.command ?? args.cmd ?? "").trim() || toolName;
    const tokens = cmd.split(/\s+/).filter(Boolean);
    const prefix = tokens.slice(0, 2).join(" ") || toolName;
    return {
      title: "Run command?",
      commandText: cmd,
      scopePrefix: `bash:${prefix}`,
    };
  }
  if (lower === "write" || lower === "edit" || lower === "hashline_edit") {
    const targetPath = String(args.path ?? args.file_path ?? "workspace file");
    return {
      title: `Modify ${targetPath}?`,
      commandText: `${toolName} ${targetPath}`,
      scopePrefix: `${toolName}:${targetPath}`,
    };
  }
  return {
    title: `Allow ${toolName}?`,
    commandText: `${toolName} ${JSON.stringify(args)}`,
    scopePrefix: toolName,
  };
}

/**
 * Inline ApprovalCard rendered directly at the awaiting tool item in the active thread (E05-S02):
 * - Keyboard parity: Enter approves, Escape denies when focused
 * - Optional `"Always allow <prefix>"` session scope checkbox
 */
export function ApprovalCard({
  requestId,
  toolName,
  args,
  reason,
  cwd,
  onResolve,
}: ApprovalCardProps): React.JSX.Element {
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const { title, commandText, scopePrefix } = deriveApprovalPresentation(
    toolName,
    args,
  );
  const effectiveCwd =
    cwd ?? (typeof args.cwd === "string" ? args.cwd : undefined);

  const handleApprove = () => {
    onResolve(requestId, "allow", alwaysAllow ? scopePrefix : undefined);
  };

  const handleDeny = () => {
    onResolve(requestId, "deny");
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      handleApprove();
    } else if (event.key === "Escape") {
      event.preventDefault();
      handleDeny();
    }
  };

  return (
    <div
      className="approval-card"
      role="region"
      aria-label={`Approval required: ${title}`}
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div className="approval-card-header">
        <h4 className="approval-card-title">
          <Icon icon={ShieldAlert} size="ui" />
          <span>{title}</span>
        </h4>
        {reason && <span className="type-meta">{reason}</span>}
      </div>

      <pre className="approval-card-cmd">{commandText}</pre>

      {effectiveCwd && (
        <div className="approval-card-cwd" title={effectiveCwd}>
          cwd: {effectiveCwd}
        </div>
      )}

      <div className="approval-card-footer">
        <label className="approval-card-allow-always">
          <input
            type="checkbox"
            checked={alwaysAllow}
            onChange={(e) => setAlwaysAllow(e.target.checked)}
          />
          <span>
            Always allow <code>{scopePrefix}</code>
          </span>
        </label>

        <div className="approval-card-actions">
          <button
            type="button"
            className="btn btn-sm btn-subtle"
            onClick={handleDeny}
          >
            <span>Deny</span>
            <kbd className="approval-kbd">esc</kbd>
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={handleApprove}
          >
            <span>Approve</span>
            <kbd className="approval-kbd">↵</kbd>
          </button>
        </div>
      </div>
    </div>
  );
}
