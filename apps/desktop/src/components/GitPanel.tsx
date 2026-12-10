import React from "react";
import { FileCode2, GitBranch, GitCompare, RefreshCw } from "lucide-react";
import type { GitStatusInfo } from "../lib/types";

export interface GitPanelProps {
  gitStatus: GitStatusInfo;
  onRefresh: () => void;
  onInspectDiff: (path: string) => void;
  onOpenFile: (path: string) => void;
}

export function GitPanel({
  gitStatus,
  onRefresh,
  onInspectDiff,
  onOpenFile,
}: GitPanelProps): React.JSX.Element {
  return (
    <div className="sidebar-panel" aria-label="Source Control">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Source Control</div>
          <div className="sidebar-panel-sub">
            {gitStatus.isGitRepo
              ? `${gitStatus.branch ?? "HEAD"} · ${gitStatus.files.length} change(s)`
              : "Not a git repository"}
          </div>
        </div>
        <button
          type="button"
          className="icon-toggle"
          onClick={onRefresh}
          title="Refresh Git Status"
        >
          <RefreshCw size={13} />
        </button>
      </div>

      <div className="panel-scroll">
        {!gitStatus.isGitRepo ? (
          <div className="empty-state-compact">
            No `.git` repository found in active workspace.
          </div>
        ) : gitStatus.files.length === 0 ? (
          <div className="empty-state-compact">
            <GitBranch size={18} />
            <p>Working tree clean on {gitStatus.branch ?? "HEAD"}.</p>
          </div>
        ) : (
          gitStatus.files.map((file) => (
            <div key={file.path} className="git-file-row">
              <button
                type="button"
                className="git-file-main"
                onClick={() => onInspectDiff(file.path)}
                title={`View git diff for ${file.path}`}
              >
                <GitCompare size={13} className="accent-icon" />
                <span className="truncate-text">{file.path}</span>
              </button>
              <span
                className={`git-badge git-${file.status.toLowerCase().replace(/[^a-z]/g, "m")}`}
              >
                {file.status}
              </span>
              <button
                type="button"
                className="icon-toggle"
                onClick={() => onOpenFile(file.path)}
                title="Open in Monaco Editor"
              >
                <FileCode2 size={12} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
