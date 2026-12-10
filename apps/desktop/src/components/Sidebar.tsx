import React, { useEffect, useState } from "react";
import { Plus } from "lucide-react";
import type { DesktopSessionRecord, SubagentInboxItem } from "../lib/types";

export type SessionEnvironment = "local" | "worktree" | "cloud";

export interface GroupedSessions {
  local: DesktopSessionRecord[];
  worktree: DesktopSessionRecord[];
  cloud: DesktopSessionRecord[];
}

export function classifySessionEnvironment(
  session: DesktopSessionRecord,
): SessionEnvironment {
  const meta = session.metadata ?? {};
  const env = typeof meta.environment === "string" ? meta.environment : "";
  if (
    env === "cloud" ||
    env === "cloud_space" ||
    typeof meta.remoteUrl === "string"
  ) {
    return "cloud";
  }
  if (
    env === "worktree" ||
    meta.worktree === true ||
    (typeof session.workspaceDir === "string" &&
      (session.workspaceDir.includes(".worktrees") ||
        session.workspaceDir.includes("/worktrees/")))
  ) {
    return "worktree";
  }
  return "local";
}

export function groupSessionsByEnvironment(
  sessions: readonly DesktopSessionRecord[],
): GroupedSessions {
  const grouped: GroupedSessions = {
    local: [],
    worktree: [],
    cloud: [],
  };
  for (const session of sessions) {
    grouped[classifySessionEnvironment(session)].push(session);
  }
  return grouped;
}

export interface SidebarProps {
  sessions: readonly DesktopSessionRecord[];
  activeSessionId: string;
  subagentItems?: readonly SubagentInboxItem[];
  daemonUrl?: string;
  onSelectSession: (sessionId: string) => void;
  onNewSession: (environment: SessionEnvironment) => void;
  onSwitchDaemonUrl?: (url: string) => void;
}

const GROUP_LABELS: ReadonlyArray<{
  key: SessionEnvironment;
  label: string;
}> = [
  { key: "local", label: "Local" },
  { key: "worktree", label: "Worktree" },
  { key: "cloud", label: "Cloud Space" },
];

export function Sidebar({
  sessions,
  activeSessionId,
  subagentItems = [],
  daemonUrl = "http://127.0.0.1:18789",
  onSelectSession,
  onNewSession,
  onSwitchDaemonUrl,
}: SidebarProps): React.JSX.Element {
  const [targetInput, setTargetInput] = useState(daemonUrl);
  useEffect(() => {
    setTargetInput(daemonUrl);
  }, [daemonUrl]);
  const grouped = groupSessionsByEnvironment(sessions);

  return (
    <aside className="sidebar-panel" aria-label="Agent HQ Sidebar">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Agent HQ</div>
          <div className="sidebar-panel-sub">Threads &amp; Subagents</div>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={() => onNewSession("local")}
        >
          <Plus size={12} />
          <span>New Thread</span>
        </button>
      </div>

      {onSwitchDaemonUrl && (
        <div className="sidebar-target-compact">
          <label className="field-label" htmlFor="daemon-target-input">
            Target Daemon / Cloud Space
          </label>
          <div className="target-row">
            <input
              id="daemon-target-input"
              className="text-input text-input-sm"
              value={targetInput}
              onChange={(e) => setTargetInput(e.target.value)}
              placeholder="http://127.0.0.1:18789"
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onSwitchDaemonUrl(targetInput)}
            >
              Connect
            </button>
          </div>
        </div>
      )}

      <div className="panel-scroll">
        {GROUP_LABELS.map(({ key, label }) => {
          const items = grouped[key];
          return (
            <section key={key} className="session-group">
              <div className="session-group-header">
                <span>{label}</span>
                <div className="session-group-actions">
                  <span className="badge">{items.length}</span>
                  <button
                    type="button"
                    className="icon-btn"
                    title={`New ${label} session`}
                    onClick={() => onNewSession(key)}
                  >
                    +
                  </button>
                </div>
              </div>
              {items.length === 0 ? (
                <div className="empty-muted">No {label.toLowerCase()} threads</div>
              ) : (
                <ul className="session-list">
                  {items.map((session) => {
                    const active = session.id === activeSessionId;
                    return (
                      <li key={session.id}>
                        <button
                          type="button"
                          className={`session-item ${active ? "active" : ""}`}
                          onClick={() => onSelectSession(session.id)}
                        >
                          <span className="session-title">
                            {session.title || session.id}
                          </span>
                          <span className="session-meta">
                            {session.workspaceDir || session.channel}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          );
        })}

        <section className="subagent-inbox" aria-label="Subagent Inbox">
          <div className="session-group-header">
            <span>Subagent Inbox</span>
            <span className="badge">{subagentItems.length}</span>
          </div>
          {subagentItems.length === 0 ? (
            <div className="empty-muted">No active subagent runs</div>
          ) : (
            <ul className="subagent-list">
              {subagentItems.map((item) => (
                <li key={item.childSessionId} className="subagent-item">
                  <div className="subagent-top">
                    <strong>{item.role}</strong>
                    <span className={`status-pill status-${item.status}`}>
                      {item.status}
                    </span>
                  </div>
                  {item.summary && (
                    <div className="subagent-summary">{item.summary}</div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </aside>
  );
}
