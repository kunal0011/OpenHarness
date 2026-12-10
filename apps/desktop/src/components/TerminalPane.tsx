import React from "react";
import type { TerminalLogEntry } from "../lib/types";

export interface TerminalPaneProps {
  entries: readonly TerminalLogEntry[];
  onClear?: () => void;
}

export function TerminalPane({
  entries,
  onClear,
}: TerminalPaneProps): React.JSX.Element {
  return (
    <div className="terminal-pane">
      <div className="terminal-toolbar">
        <span>Tool &amp; Command Stream ({entries.length})</span>
        {onClear && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={onClear}
          >
            Clear
          </button>
        )}
      </div>

      {entries.length === 0 ? (
        <div className="pane-empty">
          Tool executions and command outputs stream here live.
        </div>
      ) : (
        <div className="terminal-log-list">
          {entries.map((entry) => (
            <div key={entry.id} className={`terminal-entry entry-${entry.status}`}>
              <div className="terminal-entry-header">
                <span className="terminal-tool-name">{entry.toolName}</span>
                <span className={`status-pill status-${entry.status}`}>
                  {entry.status}
                  {entry.durationMs !== undefined ? ` (${entry.durationMs}ms)` : ""}
                </span>
              </div>
              {entry.argsPreview && (
                <pre className="terminal-args">{entry.argsPreview}</pre>
              )}
              {entry.output && (
                <pre className="terminal-output">{entry.output}</pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
