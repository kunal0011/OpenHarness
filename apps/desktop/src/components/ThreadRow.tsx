import React, { useEffect, useRef, useState } from "react";
import {
  Archive,
  Check,
  GitBranch,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  Trash2,
  XCircle,
} from "lucide-react";
import type { DesktopSessionRecord, ThreadProgressState } from "../lib/types";
import { Icon } from "./Icon";

export interface ThreadRowProps {
  session: DesktopSessionRecord;
  active: boolean;
  pinned?: boolean;
  state?: ThreadProgressState;
  diffCounts?: { additions: number; deletions: number };
  onSelect: (sessionId: string) => void;
  onPin?: (sessionId: string) => void;
  onArchive?: (sessionId: string) => void;
  onDelete?: (sessionId: string) => void;
  onRename?: (sessionId: string, nextTitle: string) => void;
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "now";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

/**
 * Single-line 32px ThreadRow with live status glyph slot, hover time & actions menu (E09-S02).
 */
export const ThreadRow = React.memo(function ThreadRow({
  session,
  active,
  pinned = false,
  state = "idle",
  diffCounts,
  onSelect,
  onPin,
  onArchive,
  onDelete,
  onRename,
}: ThreadRowProps): React.JSX.Element {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuHostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (
        menuHostRef.current &&
        !menuHostRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);
  const title = session.title?.trim() || "New thread";
  const isWorktree =
    session.metadata?.environment === "worktree" ||
    session.metadata?.worktree === true;
  const isUnread = state === "unread_done" || state === "approval";

  const statusGlyph = (() => {
    switch (state) {
      case "running":
        return (
          <span className="status-glyph is-running" aria-label="Running">
            <Icon icon={Loader2} size="meta" />
          </span>
        );
      case "approval":
        return (
          <span
            className="status-glyph is-needs-input"
            aria-label="Needs approval"
          />
        );
      case "unread_done":
        return (
          <span className="status-glyph is-done" aria-label="Completed">
            <Icon icon={Check} size="meta" />
          </span>
        );
      case "error":
        return (
          <span className="status-glyph is-failed" aria-label="Failed">
            <Icon icon={XCircle} size="meta" />
          </span>
        );
      case "idle":
      default:
        return isWorktree ? (
          <span className="status-glyph" aria-label="Worktree thread">
            <Icon icon={GitBranch} size="meta" />
          </span>
        ) : pinned ? (
          <span className="status-glyph" aria-label="Pinned thread">
            <Icon icon={Pin} size="meta" />
          </span>
        ) : (
          <span className="status-glyph" aria-hidden="true" />
        );
    }
  })();

  return (
    <div
      className={`thread-row-wrap state-${state} ${active ? "is-active" : ""}`.trim()}
    >
      <button
        type="button"
        className={`thread-row ${active ? "is-active" : ""} ${isUnread ? "is-unread" : ""}`.trim()}
        aria-current={active ? "page" : undefined}
        title={title}
        onClick={() => onSelect(session.id)}
      >
        <span className="thread-row-glyph">{statusGlyph}</span>
        <span className="thread-row-title">{title}</span>
        {pinned && (
          <span className="status-glyph" aria-label="Pinned thread" title="Pinned">
            <Icon icon={Pin} size="meta" />
          </span>
        )}
        {diffCounts && (diffCounts.additions > 0 || diffCounts.deletions > 0) && (
          <span className="session-diff-counts">
            {diffCounts.additions > 0 && (
              <span className="diff-plus">+{diffCounts.additions}</span>
            )}
            {diffCounts.deletions > 0 && (
              <span className="diff-minus">-{diffCounts.deletions}</span>
            )}
          </span>
        )}
        <span className="thread-row-meta">
          {formatRelativeTime(session.updatedAt || session.createdAt)}
        </span>
      </button>

      {(onRename || onPin || onArchive || onDelete) && (
        <div ref={menuHostRef} className="thread-row-menu-host">
          <button
            type="button"
            className="icon-btn thread-row-more-btn"
            aria-label={`Actions for ${title}`}
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              setMenuOpen((prev) => !prev);
            }}
          >
            <Icon icon={MoreHorizontal} size="meta" />
          </button>
          {menuOpen && (
            <div className="thread-row-popover" role="menu">
              {onRename && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-row-menu-item"
                  onClick={() => {
                    setMenuOpen(false);
                    const next = window.prompt("Rename thread", title);
                    if (next && next.trim() && next.trim() !== title) {
                      onRename(session.id, next.trim());
                    }
                  }}
                >
                  <Icon icon={Pencil} size="meta" />
                  <span>Rename</span>
                </button>
              )}
              {onPin && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-row-menu-item"
                  onClick={() => {
                    onPin(session.id);
                    setMenuOpen(false);
                  }}
                >
                  <Icon icon={Pin} size="meta" />
                  <span>{pinned ? "Unpin" : "Pin"}</span>
                </button>
              )}
              {onArchive && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-row-menu-item"
                  onClick={() => {
                    onArchive(session.id);
                    setMenuOpen(false);
                  }}
                >
                  <Icon icon={Archive} size="meta" />
                  <span>Archive</span>
                </button>
              )}
              {onDelete && (
                <button
                  type="button"
                  role="menuitem"
                  className="thread-row-menu-item is-danger"
                  onClick={() => {
                    onDelete(session.id);
                    setMenuOpen(false);
                  }}
                >
                  <Icon icon={Trash2} size="meta" />
                  <span>Delete</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
