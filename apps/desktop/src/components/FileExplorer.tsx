import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  Folder,
  FolderOpen,
  Paperclip,
  RefreshCw,
} from "lucide-react";
import { getElectronDesktopBridge } from "../lib/desktop-bridge";
import type { GitFileStatusEntry, WorkspaceTreeNode } from "../lib/types";

export interface FileExplorerProps {
  workspaceDir: string | null;
  nodes: readonly WorkspaceTreeNode[];
  gitFiles: readonly GitFileStatusEntry[];
  activeFilePath?: string;
  loading?: boolean;
  onRefresh: () => void;
  onOpenFolder: () => void;
  onOpenFile: (path: string) => void;
  onAttachFile?: (path: string) => void;
}

function filterTree(
  nodes: readonly WorkspaceTreeNode[],
  query: string,
): WorkspaceTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...nodes];
  const out: WorkspaceTreeNode[] = [];
  for (const node of nodes) {
    if (node.type === "dir") {
      const filteredChildren = node.children ? filterTree(node.children, q) : [];
      if (
        node.name.toLowerCase().includes(q) ||
        filteredChildren.length > 0
      ) {
        out.push({ ...node, children: filteredChildren });
      }
    } else if (
      node.name.toLowerCase().includes(q) ||
      node.path.toLowerCase().includes(q)
    ) {
      out.push(node);
    }
  }
  return out;
}

export function FileExplorer({
  workspaceDir,
  nodes,
  gitFiles,
  activeFilePath,
  loading = false,
  onRefresh,
  onOpenFolder,
  onOpenFile,
  onAttachFile,
}: FileExplorerProps): React.JSX.Element {
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const gitMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of gitFiles) {
      map.set(f.path, f.status);
    }
    return map;
  }, [gitFiles]);

  const visibleNodes = useMemo(() => filterTree(nodes, filter), [nodes, filter]);

  const toggleDir = (dirPath: string) => {
    setExpanded((prev) => ({
      ...prev,
      [dirPath]: !(prev[dirPath] ?? false),
    }));
  };

  const renderNode = (node: WorkspaceTreeNode, depth: number) => {
    const isDir = node.type === "dir";
    const isOpen = filter.trim().length > 0 || (expanded[node.path] ?? depth === 0);
    const gitStatus = gitMap.get(node.path);
    const isActive = activeFilePath === node.path;

    return (
      <div key={node.path}>
        <div
          className={`tree-row ${isActive ? "is-active" : ""}`}
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          onContextMenu={(e) => {
            if (!workspaceDir) return;
            const bridge = getElectronDesktopBridge();
            if (!bridge?.showFileContextMenu) return;
            e.preventDefault();
            void bridge.showFileContextMenu({
              relativePath: node.path,
              isDir,
              workspaceDir,
            });
          }}
        >
          <button
            type="button"
            className="tree-main-btn"
            onClick={() => {
              if (isDir) {
                toggleDir(node.path);
              } else {
                onOpenFile(node.path);
              }
            }}
            title={node.path}
          >
            {isDir ? (
              <>
                {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {isOpen ? (
                  <FolderOpen size={14} className="tree-folder-icon" />
                ) : (
                  <Folder size={14} className="tree-folder-icon" />
                )}
              </>
            ) : (
              <>
                <span className="tree-spacer" />
                <FileCode2 size={14} className="tree-file-icon" />
              </>
            )}
            <span className="tree-label">{node.name}</span>
          </button>
          {gitStatus && (
            <span className={`git-badge git-${gitStatus.toLowerCase().replace(/[^a-z]/g, "m")}`}>
              {gitStatus}
            </span>
          )}
          {!isDir && onAttachFile && (
            <button
              type="button"
              className="tree-attach-btn"
              onClick={() => onAttachFile(node.path)}
              title="Attach file to Agent prompt"
              aria-label={`Attach ${node.name}`}
            >
              <Paperclip size={11} />
            </button>
          )}
        </div>
        {isDir && isOpen && node.children && node.children.length > 0 && (
          <div>{node.children.map((child) => renderNode(child, depth + 1))}</div>
        )}
      </div>
    );
  };

  return (
    <div className="sidebar-panel" aria-label="Workspace Explorer">
      <div className="sidebar-section-header">
        <div>
          <div className="sidebar-panel-title">Explorer</div>
          <div className="sidebar-panel-sub">
            {workspaceDir ?? "No workspace selected"}
          </div>
        </div>
        <div className="sidebar-header-actions">
          <button
            type="button"
            className="icon-toggle"
            onClick={onRefresh}
            title="Refresh Files"
            aria-label="Refresh Files"
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </button>
        </div>
      </div>

      <div className="explorer-filter-row">
        <input
          className="text-input text-input-sm"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter files…"
        />
      </div>

      <div className="tree-scroll">
        {visibleNodes.length === 0 ? (
          <div className="empty-state-compact">
            <p>{loading ? "Loading workspace tree…" : "No files matched."}</p>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onOpenFolder}
            >
              Choose Folder…
            </button>
          </div>
        ) : (
          visibleNodes.map((n) => renderNode(n, 0))
        )}
      </div>
    </div>
  );
}
