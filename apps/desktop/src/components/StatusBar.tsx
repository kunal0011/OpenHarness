import React from "react";
import { GitBranch, Shield, TerminalSquare } from "lucide-react";
import type { ConnectionState } from "../lib/daemon-client";
import type { ApprovalMode, GitStatusInfo } from "../lib/types";

export interface StatusBarProps {
  connectionState: ConnectionState;
  gitStatus: GitStatusInfo;
  modelId: string;
  mode: ApprovalMode;
  activeFilePath?: string;
  activeLanguage?: string;
  cursor?: { line: number; column: number };
  onToggleTerminal: () => void;
  onOpenPalette: () => void;
}

export const StatusBar = React.memo(function StatusBar({
  connectionState,
  gitStatus,
  modelId,
  mode,
  activeFilePath,
  activeLanguage,
  cursor,
  onToggleTerminal,
  onOpenPalette,
}: StatusBarProps): React.JSX.Element {
  return (
    <footer className="statusbar" aria-label="Workbench Status Bar">
      <div className="statusbar-left">
        <span className={`statusbar-item status-conn is-${connectionState}`}>
          ● {connectionState === "connected" ? "Harness Daemon Ready" : connectionState}
        </span>

        {gitStatus.isGitRepo && gitStatus.branch && (
          <span className="statusbar-item">
            <GitBranch size={11} />
            <span>{gitStatus.branch}*</span>
            {gitStatus.files.length > 0 && (
              <span>({gitStatus.files.length})</span>
            )}
          </span>
        )}

        <button
          type="button"
          className="statusbar-btn"
          onClick={onToggleTerminal}
        >
          <TerminalSquare size={11} />
          <span>Terminal</span>
        </button>
      </div>

      <div className="statusbar-right">
        {activeFilePath && cursor && (
          <span className="statusbar-item">
            Ln {cursor.line}, Col {cursor.column}
          </span>
        )}
        {activeLanguage && (
          <span className="statusbar-item">{activeLanguage}</span>
        )}
        <button
          type="button"
          className="statusbar-btn"
          onClick={onOpenPalette}
        >
          <Shield size={11} />
          <span>{mode}</span>
        </button>
        <button
          type="button"
          className="statusbar-btn"
          onClick={onOpenPalette}
        >
          <span>{modelId}</span>
        </button>
      </div>
    </footer>
  );
});
