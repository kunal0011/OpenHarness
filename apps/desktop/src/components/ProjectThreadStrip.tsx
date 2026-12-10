import React from "react";
import { AlertTriangle, Check, GitBranch, Plus, ShieldAlert } from "lucide-react";
import type { DesktopSessionRecord, ThreadProgressState } from "../lib/types";

export interface ProjectThreadStripProps {
  projectName: string;
  sessions: readonly DesktopSessionRecord[];
  activeSessionId: string;
  sessionStates?: Record<string, ThreadProgressState>;
  onSelectSession: (sessionId: string) => void;
  onNewConversation?: (environment: "local" | "worktree" | "cloud") => void;
}

function progressStateLabel(state: ThreadProgressState): string {
  switch (state) {
    case "running":
      return "Running";
    case "approval":
      return "Waiting approval";
    case "unread_done":
      return "Completed";
    case "error":
      return "Failed";
    default:
      return "Idle";
  }
}

function isWorktreeSession(session: DesktopSessionRecord): boolean {
  const meta = session.metadata ?? {};
  return meta.environment === "worktree" || meta.worktree === true;
}

export const ProjectThreadStrip = React.memo(function ProjectThreadStrip({
  projectName,
  sessions,
  activeSessionId,
  sessionStates = {},
  onSelectSession,
  onNewConversation,
}: ProjectThreadStripProps): React.JSX.Element {
  return (
    <div
      className="thread-progress-strip"
      aria-label={`Conversations in ${projectName}`}
    >
      <div className="thread-strip-project">
        <span className="thread-strip-label">{projectName}</span>
        <span className="thread-strip-count">{sessions.length}</span>
      </div>

      <div className="thread-strip-dots" role="tablist">
        {sessions.map((session, idx) => {
          const active = session.id === activeSessionId;
          const state: ThreadProgressState = sessionStates[session.id] ?? "idle";
          const title = session.title || `Thread ${idx + 1}`;
          const wt = isWorktreeSession(session);
          if (!active) {
            return (
              <button
                key={session.id}
                type="button"
                role="tab"
                aria-selected={false}
                aria-label={`${title} — ${progressStateLabel(state)}`}
                className={`thread-dot-btn is-${state}`}
                onClick={() => onSelectSession(session.id)}
                title={`${title} · ${progressStateLabel(state)}`}
              >
                <span className={`progress-dot state-${state}`} aria-hidden="true" />
                {state === "approval" && (
                  <ShieldAlert size={10} className="accent-icon" aria-hidden="true" />
                )}
                {state === "error" && (
                  <AlertTriangle size={10} className="tool-icon-fail" aria-hidden="true" />
                )}
                <span className="sr-only">
                  {title} ({progressStateLabel(state)})
                </span>
              </button>
            );
          }

          return (
            <button
              key={session.id}
              type="button"
              role="tab"
              aria-selected={true}
              className={`thread-dot-pill is-${state} is-active`}
              onClick={() => onSelectSession(session.id)}
              title={`${title} · ${progressStateLabel(state)}`}
            >
              <span className={`progress-dot state-${state}`} aria-hidden="true" />
              {state === "approval" && (
                <ShieldAlert size={11} className="accent-icon" aria-hidden="true" />
              )}
              {state === "error" && (
                <AlertTriangle size={11} className="tool-icon-fail" aria-hidden="true" />
              )}
              {state === "unread_done" && (
                <Check size={10} className="tool-icon-ok" aria-hidden="true" />
              )}
              <span className="sr-only">{progressStateLabel(state)}: </span>
              <span className="thread-dot-title">{title}</span>
              {wt && <GitBranch size={10} className="thread-dot-wt" aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      {onNewConversation && (
        <div className="thread-strip-actions">
          <button
            type="button"
            className="thread-strip-add"
            onClick={() => onNewConversation("local")}
            title="New conversation in this project (⌘N)"
          >
            <Plus size={12} />
            <span>New</span>
          </button>
          <button
            type="button"
            className="thread-strip-add is-wt"
            onClick={() => onNewConversation("worktree")}
            title="New isolated Git worktree conversation"
          >
            <GitBranch size={11} />
            <span>Worktree</span>
          </button>
        </div>
      )}
    </div>
  );
});
