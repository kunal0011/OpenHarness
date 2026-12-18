import React, { useMemo, useState } from "react";
import {
  Clock,
  Folder,
  FolderPlus,
  Inbox,
  Plus,
  Puzzle,
  Search,
  Settings,
  Trash2,
} from "lucide-react";
import type {
  CronJobRecord,
  DesktopSessionRecord,
  ProjectEntry,
  SubagentInboxItem,
  ThreadProgressState,
} from "../lib/types";
import { Icon } from "./Icon";
import { ThreadRow } from "./ThreadRow";

export interface SidebarProps {
  sessions: readonly DesktopSessionRecord[];
  activeSessionId: string;
  projects?: readonly ProjectEntry[];
  activeWorkspaceDir?: string | null;
  sessionStates?: Record<string, ThreadProgressState>;
  sessionDiffCounts?: Record<string, { additions: number; deletions: number }>;
  subagentItems?: readonly SubagentInboxItem[];
  cronJobs?: readonly CronJobRecord[];
  inboxCount?: number;
  cloudSpacesAvailable?: boolean;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, nextTitle: string) => void;
  onNewSession: (
    environment: "local" | "worktree" | "cloud",
    workspaceDir?: string,
    standalone?: boolean,
  ) => void;
  onAddProject?: () => void;
  onRemoveProject?: (projectPath: string) => void;
  onOpenSettings?: () => void;
  onOpenAutomations?: () => void;
  onOpenPlugins?: () => void;
  onOpenInbox?: () => void;
}

export function groupSessionsByEnvironment(
  sessions: readonly DesktopSessionRecord[],
): {
  local: DesktopSessionRecord[];
  worktree: DesktopSessionRecord[];
  cloud: DesktopSessionRecord[];
} {
  const local: DesktopSessionRecord[] = [];
  const worktree: DesktopSessionRecord[] = [];
  const cloud: DesktopSessionRecord[] = [];
  for (const session of sessions) {
    const meta = session.metadata ?? {};
    if (meta.environment === "cloud" || typeof meta.remoteUrl === "string") {
      cloud.push(session);
    } else if (meta.environment === "worktree" || meta.worktree === true) {
      worktree.push(session);
    } else {
      local.push(session);
    }
  }
  return { local, worktree, cloud };
}

function bucketByRecency(
  list: readonly DesktopSessionRecord[],
): Array<{ label: string; items: DesktopSessionRecord[] }> {
  if (list.length <= 10) {
    return [{ label: "", items: [...list] }];
  }
  const now = new Date();
  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const startOfYesterday = startOfToday - 86_400_000;

  const today: DesktopSessionRecord[] = [];
  const yesterday: DesktopSessionRecord[] = [];
  const earlier: DesktopSessionRecord[] = [];

  for (const s of list) {
    const ts = s.updatedAt || s.createdAt || 0;
    if (ts >= startOfToday) today.push(s);
    else if (ts >= startOfYesterday) yesterday.push(s);
    else earlier.push(s);
  }

  return [
    { label: "Today", items: today },
    { label: "Yesterday", items: yesterday },
    { label: "Earlier", items: earlier },
  ].filter((b) => b.items.length > 0);
}

/**
 * Simplified Flagship Sidebar (E09-S02):
 * - Top `New thread` CTA (⌘N) + inline filter
 * - Inbox section (only shown when attention-needed threads exist)
 * - Projects -> single-line 32px `ThreadRow` list (Today/Yesterday/Earlier buckets when >10)
 * - Collapsed Automations section + Footer Settings gear (`⌘,`)
 */
export function Sidebar({
  sessions,
  activeSessionId,
  projects = [],
  activeWorkspaceDir,
  sessionStates = {},
  sessionDiffCounts = {},
  cronJobs = [],
  inboxCount = 0,
  onSelectSession,
  onDeleteSession,
  onRenameSession,
  onNewSession,
  onAddProject,
  onRemoveProject,
  onOpenSettings,
  onOpenAutomations,
  onOpenPlugins,
}: SidebarProps): React.JSX.Element {
  const [filterText, setFilterText] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(() => new Set());
  const [archivedIds, setArchivedIds] = useState<Set<string>>(() => new Set());
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(
    () => new Set(),
  );

  const visibleSessions = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return sessions
      .filter((s) => !archivedIds.has(s.id))
      .filter((s) =>
        q ? (s.title ?? "New thread").toLowerCase().includes(q) : true,
      )
      .sort((a, b) => {
        const aPin = pinnedIds.has(a.id) ? 1 : 0;
        const bPin = pinnedIds.has(b.id) ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
      });
  }, [sessions, archivedIds, filterText, pinnedIds]);

  const inboxSessions = useMemo(
    () =>
      visibleSessions.filter((s) => {
        const st = sessionStates[s.id];
        return st === "approval" || st === "error" || st === "unread_done";
      }),
    [visibleSessions, sessionStates],
  );

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { path: string; name: string; sessions: DesktopSessionRecord[] }
    >();
    for (const p of projects) {
      map.set(p.path, { path: p.path, name: p.name, sessions: [] });
    }
    if (activeWorkspaceDir && !map.has(activeWorkspaceDir)) {
      const name =
        activeWorkspaceDir.split("/").filter(Boolean).pop() ?? activeWorkspaceDir;
      map.set(activeWorkspaceDir, {
        path: activeWorkspaceDir,
        name,
        sessions: [],
      });
    }
    for (const s of visibleSessions) {
      if (s.metadata?.scope === "conversation") {
        continue;
      }
      const ws = s.workspaceDir;
      if (!ws) {
        continue;
      }
      const existing = map.get(ws);
      if (existing) {
        existing.sessions.push(s);
      } else {
        const name = ws.split("/").filter(Boolean).pop() ?? ws;
        map.set(ws, { path: ws, name, sessions: [s] });
      }
    }
    return Array.from(map.values());
  }, [projects, activeWorkspaceDir, visibleSessions]);

  const standaloneConversations = useMemo(
    () =>
      visibleSessions.filter(
        (s) => s.metadata?.scope === "conversation" || !s.workspaceDir,
      ),
    [visibleSessions],
  );

  const togglePin = (id: string) => {
    setPinnedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const archiveSession = (id: string) => {
    setArchivedIds((prev) => new Set(prev).add(id));
  };

  const toggleProject = (path: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <nav className="sidebar" aria-label="Threads and Projects">
      <div className="sidebar-nav-list">
        <button
          type="button"
          className="sidebar-nav-item"
          onClick={() => onNewSession("local", undefined, true)}
          title="New Conversation (⌘N)"
        >
          <Icon icon={Plus} size="meta" />
          <span>New Conversation</span>
        </button>
        <button
          type="button"
          className="sidebar-nav-item"
          onClick={onOpenAutomations ?? onOpenSettings}
          title="Automations"
        >
          <Icon icon={Clock} size="meta" />
          <span>Automations</span>
          {cronJobs.length > 0 && (
            <span className="sidebar-nav-count">{cronJobs.length}</span>
          )}
        </button>
        <button
          type="button"
          className="sidebar-nav-item"
          onClick={onOpenPlugins ?? onOpenSettings}
          title="Plugins"
        >
          <Icon icon={Puzzle} size="meta" />
          <span>Plugins</span>
        </button>
      </div>

      <div className="sidebar-divider" />

      {showFilter && (
        <div className="sidebar-filter-box">
          <input
            type="search"
            className="sidebar-filter-input"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter threads…"
            aria-label="Filter threads"
          />
        </div>
      )}

      <div className="sidebar-scroll">
        {/* Inbox section — visible ONLY when non-empty */}
        {(inboxSessions.length > 0 || inboxCount > 0) && (
          <div className="sidebar-section">
            <div className="sidebar-group-header">
              <span className="sidebar-group-label">
                <Icon icon={Inbox} size="meta" />
                <span>Inbox</span>
              </span>
              <span className="type-meta">
                {Math.max(inboxSessions.length, inboxCount)}
              </span>
            </div>
            <div className="project-session-list">
              {inboxSessions.map((s) => (
                <ThreadRow
                  key={`inbox-${s.id}`}
                  session={s}
                  active={s.id === activeSessionId}
                  pinned={pinnedIds.has(s.id)}
                  state={sessionStates[s.id]}
                  diffCounts={sessionDiffCounts[s.id]}
                  onSelect={onSelectSession}
                  onPin={togglePin}
                  onArchive={archiveSession}
                  onDelete={onDeleteSession}
                  onRename={onRenameSession}
                />
              ))}
            </div>
          </div>
        )}

        {/* Projects -> Threads */}
        <div className="sidebar-section">
          <div className="sidebar-section-heading">
            <span>Projects</span>
            <div className="sidebar-section-actions">
              <button
                type="button"
                className={`icon-btn ${showFilter ? "is-active" : ""}`.trim()}
                aria-label="Filter threads"
                title="Filter threads"
                onClick={() => setShowFilter((prev) => !prev)}
              >
                <Icon icon={Search} size="meta" />
              </button>
              {onAddProject && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Add project"
                  title="Add project"
                  onClick={onAddProject}
                >
                  <Icon icon={FolderPlus} size="meta" />
                </button>
              )}
            </div>
          </div>

          {projectGroups.map((group) => {
            const isCollapsed = collapsedProjects.has(group.path);
            const buckets = bucketByRecency(group.sessions);
            return (
              <div key={group.path} className="project-group">
                <div className="project-row">
                  <button
                    type="button"
                    className="project-row-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleProject(group.path)}
                  >
                    <Icon icon={Folder} size="meta" />
                    <span className="project-row-name" title={group.path}>
                      {group.name}
                    </span>
                  </button>
                  <div className="project-row-actions">
                    <button
                      type="button"
                      className="icon-btn project-new-btn"
                      aria-label={`New thread in ${group.name}`}
                      title={`New thread in ${group.name}`}
                      onClick={() =>
                        onNewSession(
                          "local",
                          group.path === "__default__" ? undefined : group.path,
                        )
                      }
                    >
                      <Icon icon={Plus} size="meta" />
                    </button>
                    {onRemoveProject && group.path !== "__default__" && (
                      <button
                        type="button"
                        className="icon-btn project-remove-btn"
                        aria-label={`Remove project ${group.name}`}
                        title={`Remove project ${group.name}`}
                        onClick={() => onRemoveProject(group.path)}
                      >
                        <Icon icon={Trash2} size="meta" />
                      </button>
                    )}
                  </div>
                </div>

                {!isCollapsed && group.sessions.length > 0 && (
                  <div className="project-session-list">
                    {buckets.map((bucket) => (
                      <React.Fragment key={bucket.label || "all"}>
                        {bucket.label && (
                          <div className="sidebar-recency-label">
                            {bucket.label}
                          </div>
                        )}
                        {bucket.items.map((session) => (
                          <ThreadRow
                            key={session.id}
                            session={session}
                            active={session.id === activeSessionId}
                            pinned={pinnedIds.has(session.id)}
                            state={sessionStates[session.id]}
                            diffCounts={sessionDiffCounts[session.id]}
                            onSelect={onSelectSession}
                            onPin={togglePin}
                            onArchive={archiveSession}
                            onDelete={onDeleteSession}
                            onRename={onRenameSession}
                          />
                        ))}
                      </React.Fragment>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="sidebar-divider" />

        {/* Conversations */}
        <div className="sidebar-section">
          <div className="sidebar-section-heading">
            <span>Conversations</span>
            <button
              type="button"
              className="icon-btn"
              aria-label="New conversation"
              title="New conversation"
              onClick={() => onNewSession("local", undefined, true)}
            >
              <Icon icon={Plus} size="meta" />
            </button>
          </div>
          <div className="project-session-list sidebar-conversations-list">
            {standaloneConversations.map((session) => (
              <ThreadRow
                key={`conv-${session.id}`}
                session={session}
                active={session.id === activeSessionId}
                pinned={pinnedIds.has(session.id)}
                state={sessionStates[session.id]}
                diffCounts={sessionDiffCounts[session.id]}
                onSelect={onSelectSession}
                onPin={togglePin}
                onArchive={archiveSession}
                onDelete={onDeleteSession}
                onRename={onRenameSession}
              />
            ))}
          </div>
        </div>
      </div>

      {/* Sidebar footer: Settings gear (⌘,) */}
      <footer className="sidebar-footer">
        {onOpenSettings && (
          <button
            type="button"
            className="sidebar-footer-btn"
            onClick={onOpenSettings}
            title="Settings (⌘,)"
            aria-label="Settings"
          >
            <Icon icon={Settings} size="meta" />
            <span>Settings</span>
          </button>
        )}
      </footer>
    </nav>
  );
}
