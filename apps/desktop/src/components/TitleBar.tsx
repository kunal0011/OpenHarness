import React from "react";
import {
  Bot,
  Columns2,
  FolderOpen,
  GitBranch,
  GitCompare,
  Globe,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Search,
  Wifi,
  WifiOff,
} from "lucide-react";
import type { ConnectionState } from "../lib/daemon-client";
import type { GitStatusInfo, LayoutPreset } from "../lib/types";

export interface TitleBarProps {
  isMac: boolean;
  workspaceDir: string | null;
  gitStatus: GitStatusInfo;
  connectionState: ConnectionState;
  daemonUrl: string;
  layoutPreset: LayoutPreset;
  sidebarVisible: boolean;
  bottomVisible: boolean;
  inspectorVisible: boolean;
  previewActive?: boolean;
  onPickWorkspace: () => void;
  onOpenCommandPalette: () => void;
  onSelectLayout: (preset: LayoutPreset) => void;
  onToggleSidebar: () => void;
  onToggleBottom: () => void;
  onToggleInspector: () => void;
  onTogglePreview?: () => void;
}

function basename(dirPath: string | null): string {
  if (!dirPath) return "No Workspace";
  const parts = dirPath.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || dirPath;
}

export function TitleBar({
  isMac,
  workspaceDir,
  gitStatus,
  connectionState,
  daemonUrl,
  layoutPreset,
  sidebarVisible,
  bottomVisible,
  inspectorVisible,
  previewActive = false,
  onPickWorkspace,
  onOpenCommandPalette,
  onSelectLayout,
  onToggleSidebar,
  onToggleBottom,
  onToggleInspector,
  onTogglePreview,
}: TitleBarProps): React.JSX.Element {
  const dirtyCount = gitStatus.files.length;
  let hostLabel = "offline";
  try {
    const parsed = new URL(daemonUrl);
    hostLabel = `${parsed.hostname}:${parsed.port || (parsed.protocol === "https:" ? "443" : "80")}`;
  } catch {
    hostLabel = daemonUrl;
  }

  return (
    <header
      className={`titlebar ${isMac ? "is-mac" : ""}`}
      aria-label="Application Title Bar"
    >
      <div className="titlebar-left no-drag">
        <div className="titlebar-brand">
          <span className="titlebar-logo">H</span>
          <span className="titlebar-name">Harness</span>
        </div>

        <button
          type="button"
          className="titlebar-pill"
          onClick={onPickWorkspace}
          title={workspaceDir ?? "Choose workspace folder (⌘O)"}
        >
          <FolderOpen size={13} />
          <span className="truncate-text">{basename(workspaceDir)}</span>
        </button>

        {gitStatus.isGitRepo && gitStatus.branch && (
          <span
            className="titlebar-git-pill"
            title={`${gitStatus.branch} (${dirtyCount} uncommitted changes)`}
          >
            <GitBranch size={12} />
            <span>{gitStatus.branch}</span>
            {dirtyCount > 0 && (
              <span className="git-dirty-count">{dirtyCount}</span>
            )}
          </span>
        )}
      </div>

      <div className="titlebar-center no-drag">
        <button
          type="button"
          className="command-trigger"
          onClick={onOpenCommandPalette}
          title="Open Command Palette (⌘K)"
        >
          <Search size={13} />
          <span>Search files, threads, commands…</span>
          <kbd className="kbd-chip">⌘K</kbd>
        </button>
      </div>

      <div className="titlebar-right no-drag">
        <div className="layout-switcher" role="group" aria-label="Layout Preset">
          <button
            type="button"
            className={`layout-btn ${layoutPreset === "agent" ? "is-active" : ""}`}
            onClick={() => onSelectLayout("agent")}
            title="Agent HQ Layout (⌘1)"
          >
            <Bot size={12} />
            <span>Agent</span>
          </button>
          <button
            type="button"
            className={`layout-btn ${layoutPreset === "ide" ? "is-active" : ""}`}
            onClick={() => onSelectLayout("ide")}
            title="IDE Split Layout (⌘2)"
          >
            <Columns2 size={12} />
            <span>IDE</span>
          </button>
          <button
            type="button"
            className={`layout-btn ${layoutPreset === "review" ? "is-active" : ""}`}
            onClick={() => onSelectLayout("review")}
            title="Diff & Review Layout (⌘3)"
          >
            <GitCompare size={12} />
            <span>Review</span>
          </button>
        </div>

        <div className="panel-toggles">
          <button
            type="button"
            className={`icon-toggle ${sidebarVisible ? "is-active" : ""}`}
            onClick={onToggleSidebar}
            title="Toggle Sidebar (⌘B)"
            aria-label="Toggle Sidebar"
          >
            <PanelLeft size={14} />
          </button>
          <button
            type="button"
            className={`icon-toggle ${bottomVisible ? "is-active" : ""}`}
            onClick={onToggleBottom}
            title="Toggle Terminal Panel (⌘J)"
            aria-label="Toggle Terminal Panel"
          >
            <PanelBottom size={14} />
          </button>
          <button
            type="button"
            className={`icon-toggle ${inspectorVisible ? "is-active" : ""}`}
            onClick={onToggleInspector}
            title="Toggle Inspector (⌘⇧I)"
            aria-label="Toggle Inspector"
          >
            <PanelRight size={14} />
          </button>
          {onTogglePreview && (
            <button
              type="button"
              className={`icon-toggle ${previewActive ? "is-active" : ""}`}
              onClick={onTogglePreview}
              title="Toggle Live Browser Preview (⌘⇧P)"
              aria-label="Toggle Live Browser Preview"
            >
              <Globe size={14} />
            </button>
          )}
        </div>

        <span
          className={`conn-pill is-${connectionState}`}
          title={`Daemon: ${daemonUrl}`}
        >
          {connectionState === "connected" ? (
            <Wifi size={12} />
          ) : (
            <WifiOff size={12} />
          )}
          <span>{connectionState === "connected" ? hostLabel : connectionState}</span>
        </span>
      </div>
    </header>
  );
}
