import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Folder,
  FolderPlus,
  GitBranch,
  Inbox,
  Laptop,
  Plus,
} from "lucide-react";
import type {
  DesktopSessionRecord,
  ProjectEntry,
  SubagentInboxItem,
  ThreadProgressState,
} from "../lib/types";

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

export function resolveSessionProjectPath(
  session: DesktopSessionRecord,
  fallbackWorkspaceDir?: string | null,
): string {
  const meta = session.metadata ?? {};
  if (typeof meta.baseRepoDir === "string" && meta.baseRepoDir.trim()) {
    return meta.baseRepoDir;
  }
  if (session.workspaceDir && session.workspaceDir.trim()) {
    return session.workspaceDir;
  }
  return fallbackWorkspaceDir || "Default Workspace";
}

function folderBasename(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || dirPath;
}

export interface SidebarProps {
  sessions: readonly DesktopSessionRecord[];
  activeSessionId: string;
  subagentItems?: readonly SubagentInboxItem[];
  daemonUrl?: string;
  projects?: readonly ProjectEntry[];
  activeWorkspaceDir?: string | null;
  sessionStates?: Record<string, ThreadProgressState>;
  sessionDiffCounts?: Record<string, { additions: number; deletions: number }>;
  inboxCount?: number;
  onSelectSession: (sessionId: string) => void;
  onNewSession: (environment: SessionEnvironment) => void;
  onAddProject?: () => void;
  onSelectProject?: (projectPath: string) => void;
  onNewProjectSession?: (
    projectPath: string,
    environment: SessionEnvironment,
  ) => void;
  onOpenInbox?: () => void;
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

function sessionStateLabel(state: ThreadProgressState): string {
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

function aggregateProjectState(
  projectSessions: readonly DesktopSessionRecord[],
  sessionStates: Record<string, ThreadProgressState>,
): ThreadProgressState {
  const priority: Record<ThreadProgressState, number> = {
    approval: 4,
    running: 3,
    error: 2,
    unread_done: 1,
    idle: 0,
  };
  let best: ThreadProgressState = "idle";
  for (const s of projectSessions) {
    const st = sessionStates[s.id] ?? "idle";
    if (priority[st] > priority[best]) {
      best = st;
    }
  }
  return best;
}

export function Sidebar({
  sessions,
  activeSessionId,
  subagentItems = [],
  projects = [],
  activeWorkspaceDir,
  sessionStates = {},
  sessionDiffCounts = {},
  inboxCount = 0,
  onSelectSession,
  onNewSession,
  onAddProject,
  onSelectProject,
  onNewProjectSession,
  onOpenInbox,
}: SidebarProps): React.JSX.Element {
  const [newMenuProject, setNewMenuProject] = useState<string | null>(null);

  const projectBuckets = useMemo(() => {
    const byPath = new Map<
      string,
      { path: string; name: string; sessions: DesktopSessionRecord[] }
    >();

    for (const p of projects) {
      byPath.set(p.path, { path: p.path, name: p.name, sessions: [] });
    }
    if (activeWorkspaceDir && !byPath.has(activeWorkspaceDir)) {
      byPath.set(activeWorkspaceDir, {
        path: activeWorkspaceDir,
        name: folderBasename(activeWorkspaceDir),
        sessions: [],
      });
    }

    for (const session of sessions) {
      const pPath = resolveSessionProjectPath(session, activeWorkspaceDir);
      let bucket = byPath.get(pPath);
      if (!bucket) {
        bucket = {
          path: pPath,
          name: folderBasename(pPath),
          sessions: [],
        };
        byPath.set(pPath, bucket);
      }
      bucket.sessions.push(session);
    }

    return Array.from(byPath.values());
  }, [projects, sessions, activeWorkspaceDir]);

  const showLegacyGrouped =
    projects.length === 0 && !activeWorkspaceDir && !onAddProject;
  const grouped = useMemo(
    () => groupSessionsByEnvironment(sessions),
    [sessions],
  );

  const renderSessionRow = (session: DesktopSessionRecord) => {
    const active = session.id === activeSessionId;
    const env = classifySessionEnvironment(session);
    const state: ThreadProgressState = sessionStates[session.id] ?? "idle";
    const diffStat = sessionDiffCounts[session.id];
    const branchName =
      typeof session.metadata?.branchName === "string"
        ? session.metadata.branchName
        : null;

    return (
      <li key={session.id}>
        <button
          type="button"
          className={`session-item ${active ? "active" : ""}`}
          onClick={() => onSelectSession(session.id)}
        >
          <div className="session-item-row">
            <span className={`progress-dot state-${state}`} aria-hidden="true" />
            <span className="sr-only">{sessionStateLabel(state)}: </span>
            <span className="session-title">
              {session.title || session.id}
            </span>
            {env === "worktree" && (
              <span className="env-mini-pill is-wt" title={branchName ?? "Git Worktree"}>
                <GitBranch size={9} />
                <span>wt</span>
              </span>
            )}
            {env === "cloud" && (
              <span className="env-mini-pill is-cloud" title="Cloud Space">
                <Cloud size={9} />
              </span>
            )}
          </div>
          {(branchName || diffStat) && (
            <div className="session-sub-stats">
              {branchName && (
                <span className="session-branch-label">{branchName}</span>
              )}
              {diffStat && (diffStat.additions > 0 || diffStat.deletions > 0) && (
                <span className="session-diff-pill">
                  <span className="diff-plus">+{diffStat.additions}</span>
                  <span className="diff-minus">-{diffStat.deletions}</span>
                </span>
              )}
            </div>
          )}
        </button>
      </li>
    );
  };

  return (
    <aside className="sidebar-panel" aria-label="Projects and Threads Sidebar">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Projects</div>
        </div>
        <div className="sidebar-head-actions">
          {onOpenInbox && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onOpenInbox}
              title="Open Agent Inbox"
              aria-label="Open Agent Inbox"
            >
              <Inbox size={12} />
              {inboxCount > 0 && <span className="badge">{inboxCount}</span>}
            </button>
          )}
          <button
            type="button"
            className="btn btn-subtle btn-sm"
            onClick={() =>
              onAddProject ? onAddProject() : onNewSession("local")
            }
            title={onAddProject ? "Add Project Folder" : "New Thread"}
          >
            {onAddProject ? <FolderPlus size={12} /> : <Plus size={12} />}
            <span>{onAddProject ? "Add Project" : "New Thread"}</span>
          </button>
        </div>
      </div>

      <div className="panel-scroll">
        {showLegacyGrouped ? (
          GROUP_LABELS.map(({ key, label }) => {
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
                  <div className="empty-muted">
                    No {label.toLowerCase()} threads
                  </div>
                ) : (
                  <ul className="session-list">{items.map(renderSessionRow)}</ul>
                )}
              </section>
            );
          })
        ) : (
          <div className="project-rows-list" role="list">
            {projectBuckets.map((project) => {
              const isActiveProject =
                activeWorkspaceDir === project.path ||
                project.sessions.some((s) => s.id === activeSessionId);
              const menuOpen = newMenuProject === project.path;
              const projState = aggregateProjectState(
                project.sessions,
                sessionStates,
              );
              let additions = 0;
              let deletions = 0;
              for (const s of project.sessions) {
                const d = sessionDiffCounts[s.id];
                if (d) {
                  additions += d.additions;
                  deletions += d.deletions;
                }
              }

              return (
                <div
                  key={project.path}
                  role="listitem"
                  className={`project-card ${isActiveProject ? "is-active" : ""}`}
                >
                  <div className={`project-row ${isActiveProject ? "is-active" : ""}`}>
                    <button
                      type="button"
                      className="project-row-btn"
                      onClick={() => {
                        if (onSelectProject) {
                          onSelectProject(project.path);
                        } else if (project.sessions[0]) {
                          onSelectSession(project.sessions[0].id);
                        }
                      }}
                      title={`${project.path} (${project.sessions.length} threads · ${sessionStateLabel(projState)})`}
                    >
                      <span
                        className={`progress-dot state-${projState}`}
                        aria-hidden="true"
                      />
                      <span className="sr-only">
                        {sessionStateLabel(projState)}:{" "}
                      </span>
                      <Folder size={13} className="accent-icon" />
                      <span className="project-name">{project.name}</span>
                      {(additions > 0 || deletions > 0) && (
                        <span className="session-diff-pill">
                          <span className="diff-plus">+{additions}</span>
                          <span className="diff-minus">-{deletions}</span>
                        </span>
                      )}
                    </button>

                    <div className="project-actions popover-anchor">
                      <span
                        className="badge"
                        title={`${project.sessions.length} threads`}
                      >
                        {project.sessions.length}
                      </span>
                      <button
                        type="button"
                        className="icon-btn"
                        title={`New thread in ${project.name}`}
                        onClick={() =>
                          setNewMenuProject((cur) =>
                            cur === project.path ? null : project.path,
                          )
                        }
                      >
                        <Plus size={12} />
                      </button>

                      {menuOpen && (
                        <div className="popover-surface is-bottom-right project-new-menu">
                          <button
                            type="button"
                            className="popover-item"
                            onClick={() => {
                              setNewMenuProject(null);
                              if (onNewProjectSession) {
                                onNewProjectSession(project.path, "local");
                              } else {
                                onNewSession("local");
                              }
                            }}
                          >
                            <span className="popover-item-left">
                              <Laptop size={12} />
                              <span className="popover-item-label">Local Thread</span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="popover-item"
                            onClick={() => {
                              setNewMenuProject(null);
                              if (onNewProjectSession) {
                                onNewProjectSession(project.path, "worktree");
                              } else {
                                onNewSession("worktree");
                              }
                            }}
                          >
                            <span className="popover-item-left">
                              <GitBranch size={12} />
                              <span className="popover-item-label">Git Worktree</span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="popover-item"
                            onClick={() => {
                              setNewMenuProject(null);
                              if (onNewProjectSession) {
                                onNewProjectSession(project.path, "cloud");
                              } else {
                                onNewSession("cloud");
                              }
                            }}
                          >
                            <span className="popover-item-left">
                              <Cloud size={12} />
                              <span className="popover-item-label">Cloud Space</span>
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {project.sessions.length > 0 && (
                    <div
                      className="sidebar-thread-dots"
                      role="tablist"
                      aria-label={`Conversations in ${project.name}`}
                    >
                      {project.sessions.map((session, sIdx) => {
                        const active = session.id === activeSessionId;
                        const state: ThreadProgressState =
                          sessionStates[session.id] ?? "idle";
                        const threadLabel = session.title || `Conversation ${sIdx + 1}`;
                        return (
                          <button
                            key={session.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            aria-label={`${threadLabel} — ${sessionStateLabel(state)}`}
                            className={`thread-dot-btn is-${state}${active ? " is-active" : ""}`}
                            onClick={() => onSelectSession(session.id)}
                            title={`${threadLabel} · ${sessionStateLabel(state)}`}
                          >
                            <span
                              className={`progress-dot state-${state}${active ? " is-active" : ""}`}
                              aria-hidden="true"
                            />
                            <span className="sr-only">
                              {threadLabel} ({sessionStateLabel(state)})
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {subagentItems.length > 0 && (
          <section className="subagent-inbox" aria-label="Subagent Inbox">
            <div className="session-group-header">
              <span>Subagent Inbox</span>
              <span className="badge">{subagentItems.length}</span>
            </div>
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
          </section>
        )}
      </div>
    </aside>
  );
}
