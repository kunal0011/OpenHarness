import React from "react";
import { Activity, TerminalSquare } from "lucide-react";
import type { ConnectionState } from "../lib/daemon-client";
import type { ApprovalMode, GitStatusInfo } from "../lib/types";
import { Icon } from "./Icon";

export interface StatusBarProps {
  visible?: boolean;
  connectionState: ConnectionState;
  gitStatus?: GitStatusInfo;
  modelId?: string;
  mode?: ApprovalMode;
  runningTasksCount?: number;
  activeFilePath?: string;
  activeLanguage?: string;
  cursor?: { line: number; column: number };
  onToggleTerminal: () => void;
  onOpenTasks?: () => void;
  onOpenPalette?: () => void;
}

/**
 * Developer-mode StatusBar (E09-S01):
 * Hidden by default (`visible === false`); when enabled in Settings -> Advanced,
 * shows only non-duplicated facts: unhealthy connection indicator, running task count,
 * and terminal toggle.
 */
export const StatusBar = React.memo(function StatusBar({
  visible = true,
  connectionState,
  runningTasksCount = 0,
  onToggleTerminal,
  onOpenTasks,
}: StatusBarProps): React.JSX.Element | null {
  if (!visible) return null;

  return (
    <footer className="statusbar" aria-label="Developer Status Bar">
      <div className="statusbar-left">
        {connectionState !== "connected" && (
          <span className={`statusbar-item status-conn is-${connectionState}`}>
            ● Daemon {connectionState}
          </span>
        )}
        <button
          type="button"
          className="statusbar-btn"
          onClick={onToggleTerminal}
        >
          <Icon icon={TerminalSquare} size="meta" />
          <span>Terminal</span>
        </button>
      </div>

      <div className="statusbar-right">
        {runningTasksCount > 0 && onOpenTasks && (
          <button
            type="button"
            className="statusbar-btn"
            onClick={onOpenTasks}
          >
            <Icon icon={Activity} size="meta" />
            <span>{runningTasksCount} running</span>
          </button>
        )}
      </div>
    </footer>
  );
});
