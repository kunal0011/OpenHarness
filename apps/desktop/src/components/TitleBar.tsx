import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Code2,
  Columns2,
  FolderOpen,
  GitBranch,
  GitCompare,
  Globe,
  PanelBottom,
  PanelLeft,
  PanelRight,
  RotateCcw,
  Search,
  Server,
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
  codeRightActive?: boolean;
  onPickWorkspace: () => void;
  onOpenCommandPalette: () => void;
  onSelectLayout: (preset: LayoutPreset) => void;
  onToggleSidebar: () => void;
  onToggleBottom: () => void;
  onToggleInspector: () => void;
  onTogglePreview?: () => void;
  onToggleCodeRight?: () => void;
  onSwitchDaemonUrl?: (url: string) => void;
  onRestartDaemon?: () => void;
  onResetLayout?: () => void;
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
  codeRightActive = false,
  onPickWorkspace,
  onOpenCommandPalette,
  onSelectLayout,
  onToggleSidebar,
  onToggleBottom,
  onToggleInspector,
  onTogglePreview,
  onToggleCodeRight,
  onSwitchDaemonUrl,
  onRestartDaemon,
  onResetLayout,
}: TitleBarProps): React.JSX.Element {
  const [connMenuOpen, setConnMenuOpen] = useState(false);
  const [targetDraft, setTargetDraft] = useState(daemonUrl);
  const connRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setTargetDraft(daemonUrl);
  }, [daemonUrl]);

  useEffect(() => {
    if (!connMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (connRef.current && !connRef.current.contains(e.target as Node)) {
        setConnMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setConnMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [connMenuOpen]);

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
          <span className="titlebar-logo" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path
                d="M4 2.5V13.5M12 2.5V13.5M4 8.5L12 5.5"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
              />
            </svg>
          </span>
          <span className="titlebar-name">Harness</span>
        </div>

        <button
          type="button"
          className="titlebar-pill"
          onClick={onPickWorkspace}
          title={workspaceDir ?? "Choose workspace folder (⌘O)"}
        >
          <FolderOpen size={12} />
          <span className="truncate-text">{basename(workspaceDir)}</span>
        </button>

        {gitStatus.isGitRepo && gitStatus.branch && (
          <span
            className="titlebar-git-pill"
            title={`${gitStatus.branch} (${dirtyCount} uncommitted changes)`}
          >
            <GitBranch size={11} />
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
          <Search size={12} />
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
            title="Toggle Left Projects & Threads (⌘B)"
            aria-label="Toggle Sidebar"
          >
            <PanelLeft size={14} />
          </button>
          <button
            type="button"
            className={`icon-toggle ${bottomVisible ? "is-active" : ""}`}
            onClick={onToggleBottom}
            title="Toggle Bottom Terminal Panel (⌘J)"
            aria-label="Toggle Terminal Panel"
          >
            <PanelBottom size={14} />
          </button>
          <button
            type="button"
            className={`icon-toggle ${inspectorVisible ? "is-active" : ""}`}
            onClick={onToggleInspector}
            title="Toggle Right Code & Diff Inspector (⌘⇧I)"
            aria-label="Toggle Inspector"
          >
            <PanelRight size={14} />
          </button>
          {onToggleCodeRight && (
            <button
              type="button"
              className={`icon-toggle ${codeRightActive ? "is-active" : ""}`}
              onClick={onToggleCodeRight}
              title="Open Source Code in Right Pane"
              aria-label="Open Source Code in Right Pane"
            >
              <Code2 size={14} />
            </button>
          )}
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
          {onResetLayout && (
            <button
              type="button"
              className="icon-toggle"
              onClick={onResetLayout}
              title="Reset pane widths to balanced layout"
              aria-label="Reset Layout"
            >
              <RotateCcw size={13} />
            </button>
          )}
        </div>

        <div ref={connRef} className="popover-anchor">
          <button
            type="button"
            className={`conn-pill is-${connectionState}`}
            onClick={() => setConnMenuOpen((v) => !v)}
            title={`Target Daemon: ${daemonUrl}`}
          >
            {connectionState === "connected" ? (
              <Wifi size={12} />
            ) : (
              <WifiOff size={12} />
            )}
            <span>
              {connectionState === "connected" ? hostLabel : connectionState}
            </span>
          </button>

          {connMenuOpen && (
            <div className="popover-surface is-bottom-right conn-popover">
              <div className="conn-popover-head">
                <Server size={13} className="accent-icon" />
                <span>Daemon / Cloud Space Endpoint</span>
              </div>
              <form
                className="conn-popover-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  onSwitchDaemonUrl?.(targetDraft);
                  setConnMenuOpen(false);
                }}
              >
                <input
                  type="text"
                  className="text-input text-input-sm"
                  value={targetDraft}
                  onChange={(e) => setTargetDraft(e.target.value)}
                  placeholder="http://127.0.0.1:18790"
                />
                <div className="conn-popover-actions">
                  <button type="submit" className="btn btn-primary btn-sm">
                    Connect
                  </button>
                  {onRestartDaemon && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        onRestartDaemon();
                        setConnMenuOpen(false);
                      }}
                    >
                      Restart Local
                    </button>
                  )}
                </div>
              </form>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
