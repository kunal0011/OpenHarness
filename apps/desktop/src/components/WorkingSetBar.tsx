import React, { useMemo } from "react";
import { Check, FileDiff, RotateCcw } from "lucide-react";
import type { ProposedDiffEntry } from "../lib/types";

export interface WorkingSetBarProps {
  diffs: readonly ProposedDiffEntry[];
  onReviewDiff: (path?: string) => void;
  onOpenCode?: (path: string) => void;
  onKeepAll?: () => void;
  onUndoAll?: () => void;
}

function summarizeHunkLines(diff: ProposedDiffEntry): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of diff.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
  }
  return { additions, deletions };
}

export const WorkingSetBar = React.memo(function WorkingSetBar({
  diffs,
  onReviewDiff,
  onOpenCode,
  onKeepAll,
  onUndoAll,
}: WorkingSetBarProps): React.JSX.Element | null {
  const summary = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    const files = diffs.map((d) => {
      const counts = summarizeHunkLines(d);
      additions += counts.additions;
      deletions += counts.deletions;
      return {
        path: d.path,
        name: d.path.split(/[\\/]/).pop() || d.path,
        ...counts,
      };
    });
    return { additions, deletions, files };
  }, [diffs]);

  if (diffs.length === 0) {
    return null;
  }

  return (
    <div className="working-set-bar" aria-label="Files Changed Working Set">
      <div className="working-set-top">
        <div className="working-set-meta">
          <FileDiff size={13} className="accent-icon" />
          <strong>
            {diffs.length} {diffs.length === 1 ? "file changed" : "files changed"}
          </strong>
          <span className="session-diff-pill">
            <span className="diff-plus">+{summary.additions}</span>
            <span className="diff-minus">-{summary.deletions}</span>
          </span>
        </div>

        <div className="working-set-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onReviewDiff(diffs[0]?.path)}
          >
            Review
          </button>
          {onUndoAll && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onUndoAll}
              title="Revert all proposed changes"
            >
              <RotateCcw size={11} />
              <span>Undo All</span>
            </button>
          )}
          {onKeepAll && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={onKeepAll}
              title="Accept all proposed file edits"
            >
              <Check size={11} />
              <span>Keep All</span>
            </button>
          )}
        </div>
      </div>

      <div className="working-set-chips">
        {summary.files.map((file) => (
          <button
            key={file.path}
            type="button"
            className="working-set-chip"
            onClick={() =>
              onOpenCode ? onOpenCode(file.path) : onReviewDiff(file.path)
            }
            title={file.path}
          >
            <span>{file.name}</span>
            <span className="diff-plus">+{file.additions}</span>
            <span className="diff-minus">-{file.deletions}</span>
          </button>
        ))}
      </div>
    </div>
  );
});
