import React from "react";
import {
  CheckCircle2,
  Circle,
  ClipboardList,
  Loader2,
  Play,
  SkipForward,
  XCircle,
} from "lucide-react";
import type { PlanMode, PlanStepItem } from "../lib/types";

export interface PlanProgressCardProps {
  steps: readonly PlanStepItem[];
  planMode: PlanMode;
  onApproveAndExecute?: () => void;
}

export const PlanProgressCard = React.memo(function PlanProgressCard({
  steps,
  planMode,
  onApproveAndExecute,
}: PlanProgressCardProps): React.JSX.Element | null {
  if (steps.length === 0) {
    return null;
  }

  const completed = steps.filter(
    (s) => s.status === "done" || s.status === "skipped",
  ).length;

  return (
    <div className="plan-progress-card" aria-label="Active Execution Plan">
      <div className="plan-card-head">
        <div className="plan-card-title">
          <ClipboardList size={13} className="accent-icon" />
          <span>Execution Plan</span>
          <span className="badge">
            {completed}/{steps.length}
          </span>
        </div>

        {planMode === "plan" && onApproveAndExecute && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={onApproveAndExecute}
          >
            <Play size={11} />
            <span>Approve &amp; Execute</span>
          </button>
        )}
      </div>

      <ul className="plan-steps-list">
        {steps.map((step, idx) => (
          <li key={`${idx}-${step.title}`} className={`plan-step is-${step.status}`}>
            <span className="plan-step-icon">
              {step.status === "in_progress" ? (
                <Loader2 size={12} className="spin tool-icon-running" />
              ) : step.status === "done" ? (
                <CheckCircle2 size={12} className="tool-icon-ok" />
              ) : step.status === "failed" ? (
                <XCircle size={12} className="tool-icon-fail" />
              ) : step.status === "skipped" ? (
                <SkipForward size={12} className="muted-icon" />
              ) : (
                <Circle size={12} className="muted-icon" />
              )}
            </span>
            <span className="plan-step-label">{step.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
});
