import React, { useMemo } from "react";
import {
  CheckCircle2,
  Clock,
  GitBranch,
  Inbox,
  Loader2,
  ShieldAlert,
  Sparkles,
  XCircle,
} from "lucide-react";
import type {
  CronJobRecord,
  DesktopSessionRecord,
  PendingPermissionPrompt,
  SubagentInboxItem,
  ThreadProgressState,
} from "../lib/types";

export interface AgentInboxViewProps {
  sessions: readonly DesktopSessionRecord[];
  sessionStates?: Record<string, ThreadProgressState>;
  sessionDiffCounts?: Record<string, { additions: number; deletions: number }>;
  subagents: readonly SubagentInboxItem[];
  cronJobs: readonly CronJobRecord[];
  pendingPermission: PendingPermissionPrompt | null;
  onOpenSession: (sessionId: string) => void;
  onInspectDiff?: (sessionId: string) => void;
  onMergeWorktree?: (sessionId: string) => void;
  onResolvePermission?: (decision: "allow" | "deny") => void;
}

export function AgentInboxView({
  sessions,
  sessionStates = {},
  sessionDiffCounts = {},
  subagents,
  cronJobs,
  pendingPermission,
  onOpenSession,
  onInspectDiff,
  onMergeWorktree,
  onResolvePermission,
}: AgentInboxViewProps): React.JSX.Element {
  const attentionThreads = useMemo(() => {
    return sessions.map((s) => {
      const state: ThreadProgressState = sessionStates[s.id] ?? "idle";
      const diff = sessionDiffCounts[s.id];
      const isWorktree =
        s.metadata?.environment === "worktree" || s.metadata?.worktree === true;
      return { session: s, state, diff, isWorktree };
    });
  }, [sessions, sessionStates, sessionDiffCounts]);

  return (
    <aside className="sidebar-panel inbox-panel" aria-label="Agent Inbox">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Agent Inbox</div>
          <div className="sidebar-panel-sub">Triage, Subagents &amp; Approvals</div>
        </div>
        <Inbox size={14} className="accent-icon" />
      </div>

      <div className="panel-scroll">
        {pendingPermission && (
          <section className="inbox-section">
            <div className="session-group-header">
              <span>Pending Approval</span>
              <span className="badge">1</span>
            </div>
            <div className="inbox-card is-approval">
              <div className="inbox-card-head">
                <ShieldAlert size={13} className="warn-icon" />
                <strong>{pendingPermission.toolName}</strong>
              </div>
              {pendingPermission.reason && (
                <div className="inbox-card-sub">{pendingPermission.reason}</div>
              )}
              {onResolvePermission && (
                <div className="inbox-card-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => onResolvePermission("allow")}
                  >
                    Allow
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onResolvePermission("deny")}
                  >
                    Deny
                  </button>
                </div>
              )}
            </div>
          </section>
        )}

        <section className="inbox-section">
          <div className="session-group-header">
            <span>Workspace Threads</span>
            <span className="badge">{attentionThreads.length}</span>
          </div>
          {attentionThreads.length === 0 ? (
            <div className="empty-muted">No conversations tracked yet.</div>
          ) : (
            attentionThreads.map(({ session, state, diff, isWorktree }) => (
              <div key={session.id} className={`inbox-card is-${state}`}>
                <div className="inbox-card-head">
                  {state === "running" ? (
                    <Loader2 size={12} className="spin tool-icon-running" />
                  ) : state === "unread_done" ? (
                    <CheckCircle2 size={12} className="tool-icon-ok" />
                  ) : state === "error" ? (
                    <XCircle size={12} className="tool-icon-fail" />
                  ) : (
                    <Sparkles size={12} className="muted-icon" />
                  )}
                  <strong className="truncate-text">
                    {session.title || session.id}
                  </strong>
                  {isWorktree && <GitBranch size={11} className="accent-icon" />}
                </div>
                <div className="inbox-card-sub">
                  {session.workspaceDir || session.channel}
                  {diff && (diff.additions > 0 || diff.deletions > 0) && (
                    <span className="session-diff-pill">
                      <span className="diff-plus">+{diff.additions}</span>
                      <span className="diff-minus">-{diff.deletions}</span>
                    </span>
                  )}
                </div>
                <div className="inbox-card-actions">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => onOpenSession(session.id)}
                  >
                    Open Thread
                  </button>
                  {onInspectDiff && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onInspectDiff(session.id)}
                    >
                      Diff
                    </button>
                  )}
                  {isWorktree && onMergeWorktree && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => onMergeWorktree(session.id)}
                    >
                      Merge
                    </button>
                  )}
                </div>
              </div>
            ))
          )}
        </section>

        {subagents.length > 0 && (
          <section className="inbox-section">
            <div className="session-group-header">
              <span>Subagent Runs</span>
              <span className="badge">{subagents.length}</span>
            </div>
            {subagents.map((sub) => (
              <div key={sub.childSessionId} className="inbox-card">
                <div className="inbox-card-head">
                  <strong>{sub.role}</strong>
                  <span className={`status-pill status-${sub.status}`}>
                    {sub.status}
                  </span>
                </div>
                {sub.summary && (
                  <div className="inbox-card-sub">{sub.summary}</div>
                )}
              </div>
            ))}
          </section>
        )}

        {cronJobs.length > 0 && (
          <section className="inbox-section">
            <div className="session-group-header">
              <span>Automations</span>
              <span className="badge">{cronJobs.length}</span>
            </div>
            {cronJobs.map((job) => (
              <div key={job.id} className="inbox-card">
                <div className="inbox-card-head">
                  <Clock size={12} className="muted-icon" />
                  <strong>{job.name || job.id}</strong>
                </div>
                <div className="inbox-card-sub">{job.prompt}</div>
              </div>
            ))}
          </section>
        )}
      </div>
    </aside>
  );
}
