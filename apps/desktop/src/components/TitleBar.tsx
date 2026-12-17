import React from "react";
import {
  PanelLeft,
  PanelRight,
} from "lucide-react";
import type { ConnectionState } from "../lib/daemon-client";
import type { GitStatusInfo, LayoutPreset } from "../lib/types";
import { Icon } from "./Icon";

export interface TitleBarProps {
  isMac: boolean;
  workspaceDir: string | null;
  threadTitle?: string | null;
  gitStatus: GitStatusInfo;
  connectionState: ConnectionState;
  daemonUrl?: string;
  layoutPreset?: LayoutPreset;
  sidebarVisible: boolean;
  bottomVisible?: boolean;
  inspectorVisible: boolean;
  inspectorWidthPx?: number;
  previewActive?: boolean;
  tasksPill?: React.ReactNode;
  overviewSlot?: React.ReactNode;
  paletteShortcutHint?: string;
  onPickWorkspace: () => void;
  onOpenCommandPalette: () => void;
  onSelectLayout?: (preset: LayoutPreset) => void;
  onToggleSidebar: () => void;
  onToggleBottom?: () => void;
  onToggleInspector: () => void;
  onTogglePreview?: () => void;
  onSwitchDaemonTarget?: (url: string) => void;
  onControlWindow?: (action: "minimize" | "maximize" | "close") => void;
}

/**
 * Simplified 4-control flagship TitleBar (E09-S01 / E09-S02):
 * 1. Sidebar toggle (`⌘B`)
 * 2. Unified breadcrumb: `project / branch ● / thread` (no daemon URL pill; unhealthy dot only on disconnect)
 * 3. Centered `⌘K` search / command trigger
 * 4. Inspector toggle (`⌘⌥B`)
 */
export const TitleBar = React.memo(function TitleBar({
  isMac,
  workspaceDir,
  threadTitle,
  gitStatus,
  connectionState,
  sidebarVisible,
  inspectorVisible,
  inspectorWidthPx = 0,
  tasksPill,
  overviewSlot,
  paletteShortcutHint = "⌘K",
  onPickWorkspace,
  onOpenCommandPalette,
  onToggleSidebar,
  onToggleInspector,
}: TitleBarProps): React.JSX.Element {
  const projectName = workspaceDir
    ? workspaceDir.split("/").filter(Boolean).pop() ?? workspaceDir
    : "Workspace";
  const dirtyCount = gitStatus.files?.length ?? gitStatus.dirty ?? 0;
  const isUnhealthy = connectionState !== "connected";

  return (
    <header
      className={`titlebar ${isMac ? "is-mac" : ""}`}
      aria-label="Window Title Bar"
    >
      {/* Left: Control 1 (Sidebar) + Control 2 (Unified Breadcrumb) */}
      <div className="titlebar-left no-drag">
        <button
          type="button"
          className={`icon-btn ${sidebarVisible ? "is-active" : ""}`.trim()}
          onClick={onToggleSidebar}
          aria-label="Toggle sidebar"
          aria-pressed={sidebarVisible}
          title="Toggle Sidebar (⌘B)"
        >
          <Icon icon={PanelLeft} size="ui" />
        </button>

        <nav className="titlebar-breadcrumb" aria-label="Workspace breadcrumb">
          <button
            type="button"
            className="breadcrumb-project-btn"
            onClick={onPickWorkspace}
            title={workspaceDir ?? "Select workspace folder"}
          >
            <span className="breadcrumb-project-name">{projectName}</span>
          </button>

          {gitStatus.isGitRepo && gitStatus.branch && (
            <span
              className="titlebar-breadcrumb-secondary breadcrumb-branch"
              title={
                dirtyCount > 0
                  ? `${gitStatus.branch} · ${dirtyCount} uncommitted change${dirtyCount === 1 ? "" : "s"}`
                  : gitStatus.branch
              }
            >
              <span className="breadcrumb-sep" aria-hidden="true">
                /
              </span>
              <span>{gitStatus.branch}</span>
              {dirtyCount > 0 && (
                <span
                  className="breadcrumb-dirty-dot"
                  aria-label={`${dirtyCount} uncommitted changes`}
                />
              )}
            </span>
          )}

          {threadTitle && (
            <span className="breadcrumb-thread" title={threadTitle}>
              <span className="breadcrumb-sep titlebar-breadcrumb-secondary" aria-hidden="true">
                /
              </span>
              <span className="breadcrumb-thread-title">{threadTitle}</span>
            </span>
          )}

          {isUnhealthy && (
            <span
              className={`titlebar-conn-dot is-${connectionState}`}
              role="status"
              title={`Daemon ${connectionState}`}
              aria-label={`Daemon ${connectionState}`}
            />
          )}
        </nav>
      </div>

      {/* Agent-panel-aligned Overview + Thread actions */}
      {overviewSlot && (
        <div className="titlebar-agent-actions no-drag">{overviewSlot}</div>
      )}

      {/* Right: Control 4 (Inspector) */}
      <div
        className="titlebar-right no-drag"
        style={
          inspectorVisible && inspectorWidthPx > 0
            ? { width: `${Math.max(36, inspectorWidthPx - 12)}px` }
            : undefined
        }
      >
        <button
          type="button"
          className={`icon-btn ${inspectorVisible ? "is-active" : ""}`.trim()}
          onClick={onToggleInspector}
          aria-label="Toggle inspector"
          aria-pressed={inspectorVisible}
          title="Toggle Inspector (⌘⌥B)"
        >
          <Icon icon={PanelRight} size="ui" />
        </button>
      </div>
    </header>
  );
});
