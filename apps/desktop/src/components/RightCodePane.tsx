import React, { useState } from "react";
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, PanelLeft } from "lucide-react";
import type { OpenEditorTab, WorkspaceTreeNode } from "../lib/types";
import { MonacoCodeEditor, type MonacoEditorPreferences } from "./MonacoCodeEditor";

export interface RightCodePaneProps {
  tree: readonly WorkspaceTreeNode[];
  tabs: readonly OpenEditorTab[];
  activePath?: string;
  preferences?: MonacoEditorPreferences;
  onOpenFile: (path: string) => void;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
  onAttachToAgent?: (path: string) => void;
  onCursorChange?: (pos: { line: number; column: number }) => void;
}

function MiniTreeNode({
  node,
  depth,
  activePath,
  onOpenFile,
}: {
  node: WorkspaceTreeNode;
  depth: number;
  activePath?: string;
  onOpenFile: (path: string) => void;
}): React.JSX.Element {
  const [open, setOpen] = useState(depth < 1);
  if (node.type === "dir") {
    return (
      <div>
        <button
          type="button"
          className="mini-tree-row"
          style={{ paddingLeft: `${8 + depth * 12}px` }}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          {open ? (
            <FolderOpen size={12} className="accent-icon" />
          ) : (
            <Folder size={12} className="accent-icon" />
          )}
          <span className="truncate-text">{node.name}</span>
        </button>
        {open &&
          node.children?.map((child) => (
            <MiniTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              activePath={activePath}
              onOpenFile={onOpenFile}
            />
          ))}
      </div>
    );
  }
  const active = activePath === node.path;
  return (
    <button
      type="button"
      className={`mini-tree-row ${active ? "is-active" : ""}`}
      style={{ paddingLeft: `${22 + depth * 12}px` }}
      onClick={() => onOpenFile(node.path)}
      title={node.path}
    >
      <FileCode2 size={11} className="muted-icon" />
      <span className="truncate-text">{node.name}</span>
    </button>
  );
}

export function RightCodePane({
  tree,
  tabs,
  activePath,
  preferences,
  onOpenFile,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveFile,
  onAttachToAgent,
  onCursorChange,
}: RightCodePaneProps): React.JSX.Element {
  const [treeVisible, setTreeVisible] = useState(true);

  return (
    <div className="right-code-pane" aria-label="Right-Side Project Source Code">
      <div className="right-code-toolbar">
        <button
          type="button"
          className={`btn btn-sm ${treeVisible ? "btn-subtle is-active" : "btn-ghost"}`}
          onClick={() => setTreeVisible((v) => !v)}
          title="Toggle source file browser"
          aria-pressed={treeVisible}
        >
          <PanelLeft size={12} />
          <span>{treeVisible ? "Hide Tree" : "Project Files"}</span>
        </button>
        <span className="hint-text">
          {tabs.length > 0 ? activePath || tabs[0]?.path : "Select any file to view or edit"}
        </span>
      </div>

      <div className="right-code-split">
        {treeVisible && (
          <div className="right-code-tree">
            {tree.length === 0 ? (
              <div className="empty-muted">No workspace files indexed</div>
            ) : (
              tree.map((node) => (
                <MiniTreeNode
                  key={node.path}
                  node={node}
                  depth={0}
                  activePath={activePath}
                  onOpenFile={onOpenFile}
                />
              ))
            )}
          </div>
        )}

        <div className="right-code-editor">
          <MonacoCodeEditor
            tabs={tabs}
            activePath={activePath}
            preferences={preferences}
            onSelectTab={onSelectTab}
            onCloseTab={onCloseTab}
            onChangeContent={onChangeContent}
            onSaveFile={onSaveFile}
            onAttachToAgent={onAttachToAgent}
            onCursorChange={onCursorChange}
          />
        </div>
      </div>
    </div>
  );
}
