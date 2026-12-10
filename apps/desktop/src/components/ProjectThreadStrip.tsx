import React, { useEffect, useRef } from "react";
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
  const railDotsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const rail = railDotsRef.current;
    if (!rail) return;
    const activeBtn = rail.querySelector<HTMLElement>(".thread-dot-btn.is-active");
    if (!activeBtn) return;
    const top = activeBtn.offsetTop;
    const bottom = top + activeBtn.offsetHeight;
    if (top < rail.scrollTop || bottom > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = Math.max(
        0,
        top - rail.clientHeight / 2 + activeBtn.offsetHeight / 2,
      );
    }
  }, [activeSessionId, sessions.length]);

  return (
    <nav
      className="chat-thread-rail"
      role="tablist"
      aria-orientation="vertical"
      aria-label={`Conversations in ${projectName}`}
    >
      <div className="chat-thread-rail-dots" ref={railDotsRef}>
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
    </nav>
  );
});
