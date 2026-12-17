import React, { useEffect, useRef, useState } from "react";
import {
  Archive,
  Bot,
  ChevronRight,
  Copy,
  FileDiff,
  FileText,
  GitFork,
  MoreVertical,
  NotebookText,
  Pencil,
  Pin,
  Puzzle,
  Terminal,
} from "lucide-react";
import type {
  CanvasSurfaceItem,
  TaskRecord,
} from "../lib/types";
import { Icon } from "./Icon";

export interface OverviewSubagentEntry {
  childSessionId: string;
  role: string;
  prompt?: string;
  status: string;
}

export interface OverviewArtifactEntry {
  id: string;
  title: string;
  kind: "canvas" | "file";
  canvasId?: string;
  filePath?: string;
}

export interface OverviewMenuProps {
  additions: number;
  deletions: number;
  subagents: readonly OverviewSubagentEntry[];
  backgroundTasks: readonly TaskRecord[];
  artifacts: readonly OverviewArtifactEntry[];
  canvases?: readonly CanvasSurfaceItem[];
  onOpenReview: () => void;
  onOpenFiles: () => void;
  onOpenTerminal: () => void;
  onOpenPlugins: () => void;
  onInspectSubagent: (entry: OverviewSubagentEntry) => void;
  onInspectTask: (task: TaskRecord) => void;
  onOpenArtifact: (artifact: OverviewArtifactEntry) => void;
  onSeeAllTasks: () => void;
}

/**
 * Top-right Overview popover menu matching the flagship workbench pattern:
 * - Review (+additions -deletions), Files, Terminal, Plugins
 * - Subagents (count) + See all
 * - Background Tasks (count) + See all
 * - Artifacts (count)
 */
export function OverviewMenu({
  additions,
  deletions,
  subagents,
  backgroundTasks,
  artifacts,
  onOpenReview,
  onOpenFiles,
  onOpenTerminal,
  onOpenPlugins,
  onInspectSubagent,
  onInspectTask,
  onOpenArtifact,
  onSeeAllTasks,
}: OverviewMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (hostRef.current && !hostRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const visibleSubagents = subagents.slice(0, 4);
  const visibleTasks = backgroundTasks.slice(0, 3);
  const visibleArtifacts = artifacts.slice(0, 14);

  return (
    <div ref={hostRef} className="overview-menu-host">
      <button
        type="button"
        className={`icon-btn ${open ? "is-active" : ""}`.trim()}
        aria-label="Overview"
        aria-expanded={open}
        aria-haspopup="menu"
        title="Overview"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon icon={NotebookText} size="ui" />
      </button>

      {open && (
        <div className="overview-popover" role="menu" aria-label="Overview">
          <div className="overview-popover-header">
            <span className="overview-popover-title">Overview</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="Close overview"
              onClick={() => setOpen(false)}
            >
              <Icon icon={MoreVertical} size="meta" />
            </button>
          </div>

          <div className="overview-section">
            <button
              type="button"
              role="menuitem"
              className="overview-item"
              onClick={() => {
                onOpenReview();
                setOpen(false);
              }}
            >
              <Icon icon={FileDiff} size="meta" />
              <span className="overview-item-label">Review</span>
              {(additions > 0 || deletions > 0) && (
                <span className="overview-diff-counts">
                  <span className="diff-plus">+{additions}</span>
                  <span className="diff-minus">-{deletions}</span>
                </span>
              )}
            </button>
            <button
              type="button"
              role="menuitem"
              className="overview-item"
              onClick={() => {
                onOpenFiles();
                setOpen(false);
              }}
            >
              <Icon icon={FileText} size="meta" />
              <span className="overview-item-label">Files</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="overview-item"
              onClick={() => {
                onOpenTerminal();
                setOpen(false);
              }}
            >
              <Icon icon={Terminal} size="meta" />
              <span className="overview-item-label">Terminal</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="overview-item"
              onClick={() => {
                onOpenPlugins();
                setOpen(false);
              }}
            >
              <Icon icon={Puzzle} size="meta" />
              <span className="overview-item-label">Plugins</span>
              <Icon icon={ChevronRight} size="meta" />
            </button>
          </div>

          <div className="overview-section">
            <div className="overview-section-head">
              <span>Subagents</span>
              <span className="overview-count-pill">{subagents.length}</span>
            </div>
            {visibleSubagents.length === 0 ? (
              <div className="overview-empty">No subagents yet</div>
            ) : (
              visibleSubagents.map((sub) => (
                <button
                  key={sub.childSessionId}
                  type="button"
                  role="menuitem"
                  className="overview-item"
                  onClick={() => {
                    onInspectSubagent(sub);
                    setOpen(false);
                  }}
                >
                  <Icon icon={Bot} size="meta" />
                  <span className="overview-item-label truncate-text">
                    {sub.role}
                  </span>
                </button>
              ))
            )}
            {subagents.length > 0 && (
              <button
                type="button"
                role="menuitem"
                className="overview-see-all"
                onClick={() => {
                  onSeeAllTasks();
                  setOpen(false);
                }}
              >
                See all
              </button>
            )}
          </div>

          <div className="overview-section">
            <div className="overview-section-head">
              <span>Background Tasks</span>
              <span className="overview-count-pill">
                {backgroundTasks.length}
              </span>
            </div>
            {visibleTasks.length === 0 ? (
              <div className="overview-empty">No background tasks</div>
            ) : (
              visibleTasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  role="menuitem"
                  className="overview-item"
                  onClick={() => {
                    onInspectTask(task);
                    setOpen(false);
                  }}
                >
                  <Icon icon={Terminal} size="meta" />
                  <span className="overview-item-label truncate-text">
                    {task.title || task.id}
                  </span>
                </button>
              ))
            )}
            {backgroundTasks.length > 0 && (
              <button
                type="button"
                role="menuitem"
                className="overview-see-all"
                onClick={() => {
                  onSeeAllTasks();
                  setOpen(false);
                }}
              >
                See all
              </button>
            )}
          </div>

          <div className="overview-section">
            <div className="overview-section-head">
              <span>Artifacts</span>
              <span className="overview-count-pill">{artifacts.length}</span>
            </div>
            {visibleArtifacts.length === 0 ? (
              <div className="overview-empty">No artifacts yet</div>
            ) : (
              visibleArtifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  role="menuitem"
                  className="overview-item"
                  onClick={() => {
                    onOpenArtifact(art);
                    setOpen(false);
                  }}
                >
                  <Icon icon={FileText} size="meta" />
                  <span className="overview-item-label truncate-text">
                    {art.title}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export interface ThreadActionsMenuProps {
  canFork?: boolean;
  onPin?: () => void;
  onArchive?: () => void;
  onCopyThread?: () => void;
  onFork?: () => void;
  onPlugins?: () => void;
}

/**
 * Thread actions (`⋮`) popover matching the reference menu:
 * Pin, Archive, Copy, Fork, Plugins.
 */
export function ThreadActionsMenu({
  canFork = false,
  onPin,
  onArchive,
  onCopyThread,
  onFork,
  onPlugins,
}: ThreadActionsMenuProps): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (hostRef.current && !hostRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={hostRef} className="overview-menu-host">
      <button
        type="button"
        className={`icon-btn ${open ? "is-active" : ""}`.trim()}
        aria-label="Thread actions"
        aria-expanded={open}
        aria-haspopup="menu"
        title="Thread actions"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon icon={MoreVertical} size="ui" />
      </button>

      {open && (
        <div
          className="overview-popover thread-actions-popover"
          role="menu"
          aria-label="Thread actions"
        >
          <div className="overview-section">
            {onPin && (
              <button
                type="button"
                role="menuitem"
                className="overview-item"
                onClick={() => {
                  onPin();
                  setOpen(false);
                }}
              >
                <Icon icon={Pin} size="meta" />
                <span className="overview-item-label">Pin</span>
              </button>
            )}
            {onArchive && (
              <button
                type="button"
                role="menuitem"
                className="overview-item"
                onClick={() => {
                  onArchive();
                  setOpen(false);
                }}
              >
                <Icon icon={Archive} size="meta" />
                <span className="overview-item-label">Archive</span>
              </button>
            )}
            {onCopyThread && (
              <button
                type="button"
                role="menuitem"
                className="overview-item"
                onClick={() => {
                  onCopyThread();
                  setOpen(false);
                }}
              >
                <Icon icon={Copy} size="meta" />
                <span className="overview-item-label">Copy</span>
              </button>
            )}
            {canFork && onFork && (
              <button
                type="button"
                role="menuitem"
                className="overview-item"
                onClick={() => {
                  onFork();
                  setOpen(false);
                }}
              >
                <Icon icon={GitFork} size="meta" />
                <span className="overview-item-label">Fork</span>
              </button>
            )}
            {onPlugins && (
              <button
                type="button"
                role="menuitem"
                className="overview-item"
                onClick={() => {
                  onPlugins();
                  setOpen(false);
                }}
              >
                <Icon icon={Puzzle} size="meta" />
                <span className="overview-item-label">Plugins</span>
                <Icon icon={ChevronRight} size="meta" />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
