import React from "react";
import {
  Activity,
  Bot,
  Clock,
  ExternalLink,
  RefreshCw,
  Square,
  Terminal,
  X,
} from "lucide-react";
import type { TaskKind, TaskRecord } from "../lib/types";
import { Icon } from "./Icon";

export interface TasksDrawerProps {
  tasks: readonly TaskRecord[];
  open: boolean;
  onToggleOpen: () => void;
  onStopTask: (taskId: string) => void;
  onInspectTask: (task: TaskRecord) => void;
  onRefresh?: () => void;
}

function getKindIcon(kind: TaskKind) {
  switch (kind) {
    case "subagent":
      return Bot;
    case "cron":
      return Clock;
    case "bash":
    case "dream":
    default:
      return Terminal;
  }
}

function formatAge(startedAt: number, endedAt?: number): string {
  const ms = Math.max(0, (endedAt ?? Date.now()) - startedAt);
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return `${min}m ${sec % 60}s`;
}

/**
 * Live Tasks pill + drawer wired to `TaskRegistry` (E07-S02):
 * displays running and recent `bash`, `subagent`, `cron`, and `dream` tasks across threads.
 */
export function TasksDrawer({
  tasks,
  open,
  onToggleOpen,
  onStopTask,
  onInspectTask,
  onRefresh,
}: TasksDrawerProps): React.JSX.Element | null {
  const runningCount = tasks.filter((t) => t.status === "running").length;

  if (tasks.length === 0 && !open) {
    return null;
  }

  return (
    <div className="tasks-drawer-anchor">
      <button
        type="button"
        className={`tasks-pill-btn ${runningCount > 0 ? "is-running" : ""}`.trim()}
        aria-expanded={open}
        aria-label={
          runningCount > 0
            ? `${runningCount} running tasks`
            : `${tasks.length} background tasks`
        }
        onClick={onToggleOpen}
      >
        <Icon icon={Activity} size="meta" />
        <span>
          {runningCount > 0 ? `${runningCount} running` : `${tasks.length} tasks`}
        </span>
      </button>

      {open && (
        <div
          className="tasks-drawer-popover"
          role="dialog"
          aria-label="Background tasks"
        >
          <div className="tasks-drawer-head">
            <span className="type-ui">Background Tasks</span>
            <div className="icon-btn-group">
              {onRefresh && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Refresh tasks"
                  title="Refresh tasks"
                  onClick={onRefresh}
                >
                  <Icon icon={RefreshCw} size="meta" />
                </button>
              )}
              <button
                type="button"
                className="icon-btn"
                aria-label="Close tasks drawer"
                title="Close"
                onClick={onToggleOpen}
              >
                <Icon icon={X} size="meta" />
              </button>
            </div>
          </div>

          {tasks.length === 0 ? (
            <div className="tasks-drawer-empty">No background tasks running.</div>
          ) : (
            <div className="tasks-drawer-list">
              {tasks.map((task) => {
                const KindIcon = getKindIcon(task.kind);
                const isRunning = task.status === "running";
                return (
                  <div key={task.id} className="tasks-drawer-row">
                    <div className="tasks-drawer-row-main">
                      <Icon icon={KindIcon} size="meta" />
                      <div className="tasks-drawer-row-copy">
                        <div className="tasks-drawer-row-title" title={task.command ?? task.title}>
                          {task.title || task.command || task.id}
                        </div>
                        <div className="tasks-drawer-row-meta">
                          <span>{task.kind}</span>
                          <span>·</span>
                          <span>{task.status}</span>
                          <span>·</span>
                          <span>{formatAge(task.startedAt, task.endedAt)}</span>
                          {task.stalledReason && (
                            <span className="tasks-stalled-tag">
                              stalled: {task.stalledReason}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="icon-btn-group">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Inspect ${task.title}`}
                        title="Open in terminal"
                        onClick={() => onInspectTask(task)}
                      >
                        <Icon icon={ExternalLink} size="meta" />
                      </button>
                      {isRunning && (
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label={`Stop ${task.title}`}
                          title="Stop task"
                          onClick={() => onStopTask(task.id)}
                        >
                          <Icon icon={Square} size="meta" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
