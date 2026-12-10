import React from "react";
import type { DesktopCheckpointRecord, RewindScope } from "../lib/types";

export interface RewindDrawerProps {
  checkpoints: readonly DesktopCheckpointRecord[];
  scope: RewindScope;
  canRedo: boolean;
  onScopeChange: (scope: RewindScope) => void;
  onRewind: (checkpointId: string, scope: RewindScope) => void;
  onRedo: (scope: RewindScope) => void;
  onFork: (checkpointId: string) => void;
}

const SCOPES: readonly RewindScope[] = ["both", "conversation", "workspace"];

export function RewindDrawer({
  checkpoints,
  scope,
  canRedo,
  onScopeChange,
  onRewind,
  onRedo,
  onFork,
}: RewindDrawerProps): React.JSX.Element {
  return (
    <div className="rewind-drawer">
      <div className="rewind-toolbar">
        <div className="scope-selector" role="group" aria-label="Rewind Scope">
          {SCOPES.map((item) => (
            <button
              key={item}
              type="button"
              className={`btn btn-sm ${scope === item ? "btn-primary" : "btn-ghost"}`}
              onClick={() => onScopeChange(item)}
            >
              {item}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="btn btn-sm btn-ghost"
          disabled={!canRedo}
          onClick={() => onRedo(scope)}
        >
          Redo
        </button>
      </div>

      {checkpoints.length === 0 ? (
        <div className="pane-empty">
          No checkpoints recorded yet for this session.
        </div>
      ) : (
        <ol className="checkpoint-timeline">
          {checkpoints.map((cp) => (
            <li key={cp.id} className="checkpoint-item">
              <div className="checkpoint-head">
                <strong>{cp.promptPreview || cp.id}</strong>
                <span className="checkpoint-hash">
                  {cp.postTurnCommitHash
                    ? cp.postTurnCommitHash.slice(0, 7)
                    : cp.entryId.slice(0, 8)}
                </span>
              </div>
              {cp.filesChanged.length > 0 && (
                <div className="checkpoint-files">
                  {cp.filesChanged.join(", ")}
                </div>
              )}
              <div className="checkpoint-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => onRewind(cp.id, scope)}
                >
                  Rewind
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => onFork(cp.id)}
                >
                  Fork
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
