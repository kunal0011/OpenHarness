import React, { useState } from "react";
import { Clock, Play, Plus, RefreshCw, Trash2 } from "lucide-react";
import type { CronJobRecord } from "../lib/types";

export interface AutomationsViewProps {
  jobs: readonly CronJobRecord[];
  onRefresh: () => void;
  onCreateJob: (job: CronJobRecord) => void;
  onRunJob: (id: string) => void;
  onDeleteJob: (id: string) => void;
}

export function AutomationsView({
  jobs,
  onRefresh,
  onCreateJob,
  onRunJob,
  onDeleteJob,
}: AutomationsViewProps): React.JSX.Element {
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("*/30 * * * *");
  const [prompt, setPrompt] = useState("");

  return (
    <div className="sidebar-panel" aria-label="Scheduled Automations">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Automations</div>
          <div className="sidebar-panel-sub">
            Recurring 5-field cron &amp; interval agent wakeups
          </div>
        </div>
        <button
          type="button"
          className="icon-toggle"
          onClick={onRefresh}
          title="Refresh Jobs"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="panel-scroll">
        <form
          className="mini-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!prompt.trim() || !schedule.trim()) return;
            const id = (name.trim() || `job-${Date.now().toString(36)}`)
              .toLowerCase()
              .replace(/[^a-z0-9-_]/g, "-");
            onCreateJob({
              id,
              name: name.trim() || id,
              schedule: schedule.trim(),
              prompt: prompt.trim(),
              enabled: true,
            });
            setName("");
            setPrompt("");
          }}
        >
          <label className="field-label">New Scheduled Automation</label>
          <input
            className="text-input text-input-sm"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Automation name (e.g. nightly-tests)"
          />
          <input
            className="text-input text-input-sm"
            value={schedule}
            onChange={(e) => setSchedule(e.target.value)}
            placeholder="Cron expression (e.g. */30 * * * *)"
          />
          <textarea
            className="text-input text-input-sm"
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Prompt executed on trigger…"
          />
          <button type="submit" className="btn btn-primary btn-sm">
            <Plus size={12} />
            <span>Schedule Job</span>
          </button>
        </form>

        {jobs.length === 0 ? (
          <div className="empty-state-compact">
            No scheduled automations yet. Add a cron job above to run recurring checks.
          </div>
        ) : (
          jobs.map((job) => (
            <div key={job.id} className="catalog-card">
              <div className="catalog-card-top">
                <div className="catalog-name">
                  <Clock size={13} />
                  <span>{job.name ?? job.id}</span>
                </div>
                <span className="version-tag">
                  {job.schedule ?? `${job.intervalMs ?? 0}ms`}
                </span>
              </div>
              <p className="catalog-desc">{job.prompt}</p>
              <div className="catalog-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onRunJob(job.id)}
                >
                  <Play size={11} />
                  <span>Run Now</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onDeleteJob(job.id)}
                  aria-label={`Delete ${job.id}`}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
