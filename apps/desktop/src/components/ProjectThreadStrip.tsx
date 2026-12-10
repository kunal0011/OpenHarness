import React from "react";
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

export const ProjectThreadStrip = React.memo(function ProjectThreadStrip({
  projectName,
  sessions,
  activeSessionId,
  sessionStates = {},
  onSelectSession,
}: ProjectThreadStripProps): React.JSX.Element {
  return (
    <div
      className="sidebar-thread-dots"
      role="tablist"
      aria-label={`Conversations in ${projectName}`}
    >
      {sessions.map((session, idx) => {
        const active = session.id === activeSessionId;
        const state: ThreadProgressState = sessionStates[session.id] ?? "idle";
        const title = session.title || `Thread ${idx + 1}`;
        return (
          <button
            key={session.id}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={`${title} — ${progressStateLabel(state)}`}
            className={`thread-dot-btn is-${state}${active ? " is-active" : ""}`}
            onClick={() => onSelectSession(session.id)}
            title={`${title} · ${progressStateLabel(state)}`}
          >
            <span
              className={`progress-dot state-${state}${active ? " is-active" : ""}`}
              aria-hidden="true"
            />
            <span className="sr-only">
              {title} ({progressStateLabel(state)})
            </span>
          </button>
        );
      })}
    </div>
  );
});
