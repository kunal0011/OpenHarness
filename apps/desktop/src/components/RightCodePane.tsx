import React, { useState } from "react";
import {
  ArrowLeft,
  Bot,
  GitBranch,
  History,
  Inbox,
  PanelLeft,
  X,
} from "lucide-react";
import type {
  CanvasSurfaceItem,
  CronJobRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  GitStatusInfo,
  InspectorTab,
  InspectorTabItem,
  OpenEditorTab,
  PendingPermissionPrompt,
  ProposedDiffEntry,
  RewindScope,
  SubagentInboxItem,
  ThreadProgressState,
  TurnView,
  WorkspaceTreeNode,
} from "../lib/types";
import { MonacoCodeEditor, type MonacoEditorPreferences } from "./MonacoCodeEditor";
import { DiffViewer } from "./DiffViewer";
import { CanvasHost } from "./CanvasHost";
import { BrowserPreviewPane } from "./BrowserPreviewPane";
import { RewindDrawer } from "./RewindDrawer";
import { FileExplorer } from "./FileExplorer";
import { GitPanel } from "./GitPanel";
import { AgentInboxView } from "./AgentInboxView";
import { EmptyState } from "./EmptyState";
import { Icon } from "./Icon";
import { formatToolOutputForDisplay } from "../lib/format-tool-output";

export interface RightCodePaneProps {
  tree: readonly WorkspaceTreeNode[];
  tabs: readonly OpenEditorTab[];
  activePath?: string;
  workspaceDir?: string | null;
  gitStatus?: GitStatusInfo;
  preferences?: MonacoEditorPreferences;
  onRefreshTree?: () => void;
  onOpenFolder?: () => void;
  onOpenFile: (path: string) => void;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
  onAttachToAgent?: (path: string) => void;
  onCursorChange?: (pos: { line: number; column: number }) => void;
}

export function RightCodePane({
  tree,
  tabs,
  activePath,
  workspaceDir = null,
  gitStatus,
  preferences,
  onRefreshTree,
  onOpenFolder,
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
            <FileExplorer
              workspaceDir={workspaceDir}
              nodes={tree}
              gitFiles={gitStatus?.files ?? []}
              activeFilePath={activePath}
              onRefresh={onRefreshTree ?? (() => {})}
              onOpenFolder={onOpenFolder ?? (() => {})}
              onOpenFile={onOpenFile}
              onAttachFile={onAttachToAgent}
            />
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

export interface InspectorProps {
  activeTab: InspectorTab;
  compactMode?: boolean;
  diffs: readonly ProposedDiffEntry[];
  activeDiffPath?: string;
  autoSaveFiles?: boolean;
  tree: readonly WorkspaceTreeNode[];
  tabs: readonly OpenEditorTab[];
  activeEditorPath?: string;
  editorPreferences?: MonacoEditorPreferences;
  previewUrl?: string;
  previewEnabled?: boolean;
  canvases: readonly CanvasSurfaceItem[];
  activeCanvasId?: string;
  checkpoints: readonly DesktopCheckpointRecord[];
  rewindScope: RewindScope;
  canRedo: boolean;
  onSelectTab: (tab: InspectorTab) => void;
  onClose: () => void;
  onSelectDiffPath: (path: string) => void;
  onResolveHunk: (
    path: string,
    hunkId: string,
    resolution: "accepted" | "rejected",
    comment?: string,
  ) => void;
  onSaveFileEdit: (path: string, content: string) => void | Promise<boolean | void>;
  onKeepAllDiffs?: () => void;
  onUndoAllDiffs?: () => void;
  onCommentToSteerDiff?: (path: string, line: number, comment: string) => void;
  onOpenFile: (path: string) => void;
  onSelectEditorTab: (path: string) => void;
  onCloseEditorTab: (path: string) => void;
  onChangeEditorContent: (path: string, content: string) => void;
  onSaveEditorFile: (path: string) => void;
  onAttachToAgent?: (path: string) => void;
  onCursorChange?: (pos: { line: number; column: number }) => void;
  onSelectCanvas?: (canvasId: string) => void;
  onCanvasRpc?: (
    canvasId: string,
    frame: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onCommentToSteerCanvas?: (surface: CanvasSurfaceItem, comment: string) => void;
  workspaceDir?: string | null;
  gitStatus?: GitStatusInfo;
  sessions?: readonly DesktopSessionRecord[];
  sessionStates?: Record<string, ThreadProgressState>;
  subagents?: readonly SubagentInboxItem[];
  cronJobs?: readonly CronJobRecord[];
  pendingPermission?: PendingPermissionPrompt | null;
  onRefreshWorkspace?: () => void;
  onOpenFolder?: () => void;
  onSelectSession?: (sessionId: string) => void;
  onResolvePermission?: (decision: "allow" | "deny") => void;
  onOpenSidecar?: (uri: string) => void;
  onRewindScopeChange: (scope: RewindScope) => void;
  onRewind: (checkpointId: string) => void;
  onRedo: () => void;
  onFork: (checkpointId: string) => void;
  onOpenExternal?: (url: string) => void;
  inspectedSubagent?: {
    childSessionId: string;
    role: string;
    prompt?: string;
    turns: readonly TurnView[];
    loading?: boolean;
  } | null;
  terminalSlot?: React.ReactNode;
  openTabs?: readonly InspectorTabItem[];
  activeTabId?: string | null;
  onSelectInspectorTabItem?: (tabId: string) => void;
  onCloseInspectorTabItem?: (tabId: string) => void;
}

/**
 * Context-driven Flagship Inspector (E09-S02):
 * - 36px tab strip: `Changes` (badge > 0 + merged Keep all/Undo all + History/Rewind), `Files`, `Preview` (when URL known), `Artifacts` (when canvases exist)
 * - Compact mode shows `"← Thread"` back button
 */
export function Inspector({
  activeTab,
  compactMode = false,
  diffs,
  activeDiffPath,
  autoSaveFiles = false,
  tree,
  tabs,
  activeEditorPath,
  editorPreferences,
  previewUrl,
  previewEnabled = false,
  canvases,
  activeCanvasId,
  checkpoints,
  rewindScope,
  canRedo,
  onSelectTab,
  onClose,
  onSelectDiffPath,
  onResolveHunk,
  onSaveFileEdit,
  onKeepAllDiffs,
  onUndoAllDiffs,
  onCommentToSteerDiff,
  onOpenFile,
  onSelectEditorTab,
  onCloseEditorTab,
  onChangeEditorContent,
  onSaveEditorFile,
  onAttachToAgent,
  onCursorChange,
  onSelectCanvas,
  onCanvasRpc,
  onCommentToSteerCanvas,
  workspaceDir = null,
  gitStatus,
  sessions = [],
  sessionStates,
  subagents = [],
  cronJobs = [],
  pendingPermission = null,
  onRefreshWorkspace,
  onOpenFolder,
  onSelectSession,
  onResolvePermission,
  onOpenSidecar,
  onRewindScopeChange,
  onRewind,
  onRedo,
  onFork,
  onOpenExternal,
  inspectedSubagent,
  terminalSlot,
  openTabs,
  activeTabId,
  onSelectInspectorTabItem,
  onCloseInspectorTabItem,
}: InspectorProps): React.JSX.Element {
  const [showHistory, setShowHistory] = useState(false);
  const [showGitDrawer, setShowGitDrawer] = useState(false);
  const [showInboxDrawer, setShowInboxDrawer] = useState(false);

  const totalAdditions = diffs.reduce(
    (sum, d) =>
      sum +
      d.hunks.reduce(
        (hSum, h) => hSum + h.lines.filter((l) => l.startsWith("+")).length,
        0,
      ),
    0,
  );
  const totalDeletions = diffs.reduce(
    (sum, d) =>
      sum +
      d.hunks.reduce(
        (hSum, h) => hSum + h.lines.filter((l) => l.startsWith("-")).length,
        0,
      ),
    0,
  );

  const showPreviewTab = Boolean(previewEnabled || activeTab === "preview");
  const showArtifactsTab = Boolean(canvases.length > 0 || activeTab === "canvas");

  return (
    <aside
      className={`aux-pane ${compactMode ? "inspector-full-pane" : ""}`.trim()}
      aria-label="Inspector"
    >
      <div className="aux-header inspector-header">
        {compactMode && (
          <button
            type="button"
            className="btn btn-sm btn-subtle"
            onClick={onClose}
          >
            <Icon icon={ArrowLeft} size="meta" />
            <span>Thread</span>
          </button>
        )}

        <div className="aux-tabs" role="tablist" aria-label="Inspector views">
          {openTabs && openTabs.length > 0 ? (
            openTabs.map((tab) => {
              const isSelected = tab.id === activeTabId;
              return (
                <div
                  key={tab.id}
                  className={`aux-tab inspector-multi-tab ${isSelected ? "is-active" : ""}`.trim()}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="inspector-multi-tab-btn"
                    title={tab.title}
                    onClick={() => {
                      setShowHistory(false);
                      setShowGitDrawer(false);
                      setShowInboxDrawer(false);
                      onSelectInspectorTabItem?.(tab.id);
                    }}
                  >
                    <span className="truncate-text">{tab.title}</span>
                    {tab.kind === "diffs" && diffs.length > 0 && (
                      <span className="inspector-tab-count">
                        {diffs.length}
                      </span>
                    )}
                  </button>
                  {onCloseInspectorTabItem && (
                    <button
                      type="button"
                      className="inspector-multi-tab-close"
                      aria-label={`Close ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseInspectorTabItem(tab.id);
                      }}
                    >
                      <Icon icon={X} size="meta" />
                    </button>
                  )}
                </div>
              );
            })
          ) : (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "diffs" || activeTab === "checkpoints"}
                className={`aux-tab ${
                  activeTab === "diffs" || activeTab === "checkpoints" ? "is-active" : ""
                }`}
                onClick={() => {
                  setShowHistory(false);
                  setShowGitDrawer(false);
                  setShowInboxDrawer(false);
                  onSelectTab("diffs");
                }}
              >
                <span>Changes</span>
                {diffs.length > 0 && (
                  <span className="inspector-tab-count">{diffs.length}</span>
                )}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "code"}
                className={`aux-tab ${activeTab === "code" ? "is-active" : ""}`}
                onClick={() => onSelectTab("code")}
              >
                <span>Files</span>
              </button>

              {showPreviewTab && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "preview"}
                  className={`aux-tab ${activeTab === "preview" ? "is-active" : ""}`}
                  onClick={() => onSelectTab("preview")}
                >
                  <span>Preview</span>
                </button>
              )}

              {showArtifactsTab && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "canvas"}
                  className={`aux-tab ${activeTab === "canvas" ? "is-active" : ""}`}
                  onClick={() => onSelectTab("canvas")}
                >
                  <span>Artifacts</span>
                  {canvases.length > 0 && (
                    <span className="inspector-tab-count">{canvases.length}</span>
                  )}
                </button>
              )}

              {inspectedSubagent && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "subagent"}
                  className={`aux-tab ${activeTab === "subagent" ? "is-active" : ""}`}
                  onClick={() => onSelectTab("subagent")}
                >
                  <span>Subagent</span>
                </button>
              )}

              {activeTab === "terminal" && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === "terminal"}
                  className="aux-tab is-active"
                  onClick={() => onSelectTab("terminal")}
                >
                  <span>Terminal</span>
                </button>
              )}
            </>
          )}
        </div>

        <div className="icon-btn-group">
          {gitStatus && (
            <button
              type="button"
              className={`icon-btn ${showGitDrawer ? "is-active" : ""}`.trim()}
              aria-label="Source Control"
              title="Toggle Source Control"
              onClick={() => {
                setShowInboxDrawer(false);
                setShowGitDrawer((prev) => !prev);
              }}
            >
              <Icon icon={GitBranch} size="meta" />
            </button>
          )}
          {sessions.length > 0 && onSelectSession && (
            <button
              type="button"
              className={`icon-btn ${showInboxDrawer ? "is-active" : ""}`.trim()}
              aria-label="Agent Inbox"
              title="Toggle Agent Inbox"
              onClick={() => {
                setShowGitDrawer(false);
                setShowInboxDrawer((prev) => !prev);
              }}
            >
              <Icon icon={Inbox} size="meta" />
            </button>
          )}
          {(activeTab === "diffs" || activeTab === "checkpoints") && (
            <button
              type="button"
              className={`icon-btn ${showHistory || activeTab === "checkpoints" ? "is-active" : ""}`.trim()}
              aria-label="Rewind history"
              title="Rewind to checkpoint…"
              onClick={() => {
                setShowGitDrawer(false);
                setShowInboxDrawer(false);
                setShowHistory((prev) => !prev);
              }}
            >
              <Icon icon={History} size="meta" />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            aria-label="Close inspector"
            title="Close Inspector (⌘⌥B)"
            onClick={onClose}
          >
            <Icon icon={X} size="meta" />
          </button>
        </div>
      </div>

      <div className="aux-content">
        {showInboxDrawer && onSelectSession ? (
          <AgentInboxView
            sessions={sessions}
            sessionStates={sessionStates}
            subagents={subagents}
            cronJobs={cronJobs}
            pendingPermission={pendingPermission}
            onOpenSession={(sid) => {
              setShowInboxDrawer(false);
              onSelectSession(sid);
            }}
            onInspectDiff={() => {
              setShowInboxDrawer(false);
              onSelectTab("diffs");
            }}
            onResolvePermission={onResolvePermission}
          />
        ) : showGitDrawer && gitStatus ? (
          <GitPanel
            gitStatus={gitStatus}
            onRefresh={onRefreshWorkspace ?? (() => {})}
            onInspectDiff={(path) => {
              setShowGitDrawer(false);
              onSelectDiffPath(path);
              onSelectTab("diffs");
            }}
            onOpenFile={(path) => {
              setShowGitDrawer(false);
              onOpenFile(path);
              onSelectTab("code");
            }}
          />
        ) : (
          <>
            {(activeTab === "diffs" || activeTab === "checkpoints") && (
          <>
            {diffs.length > 0 && !showHistory && (
              <div className="inspector-changes-bar">
                <span className="type-meta">
                  {diffs.length} {diffs.length === 1 ? "file" : "files"} ·{" "}
                  <span className="diff-plus">+{totalAdditions}</span>{" "}
                  <span className="diff-minus">-{totalDeletions}</span>
                </span>
                <div className="icon-btn-group">
                  {onKeepAllDiffs && (
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      onClick={onKeepAllDiffs}
                    >
                      Keep all
                    </button>
                  )}
                  {onUndoAllDiffs && (
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      onClick={onUndoAllDiffs}
                    >
                      Undo all
                    </button>
                  )}
                </div>
              </div>
            )}

            {showHistory || activeTab === "checkpoints" ? (
              <RewindDrawer
                checkpoints={checkpoints}
                scope={rewindScope}
                canRedo={canRedo}
                onScopeChange={onRewindScopeChange}
                onRewind={onRewind}
                onRedo={onRedo}
                onFork={onFork}
              />
            ) : (
              <DiffViewer
                diffs={diffs}
                activePath={activeDiffPath}
                autoSaveFiles={autoSaveFiles}
                themeType={
                  editorPreferences?.theme === "daylight" ? "light" : "dark"
                }
                onSelectPath={onSelectDiffPath}
                onOpenSource={(p) => {
                  onOpenFile(p);
                  onSelectTab("code");
                }}
                onResolveHunk={onResolveHunk}
                onSaveFileEdit={onSaveFileEdit}
                onCommentToSteer={onCommentToSteerDiff}
              />
            )}
          </>
        )}

        {activeTab === "code" && (
          <RightCodePane
            tree={tree}
            tabs={tabs}
            activePath={activeEditorPath}
            workspaceDir={workspaceDir}
            gitStatus={gitStatus}
            preferences={editorPreferences}
            onRefreshTree={onRefreshWorkspace}
            onOpenFolder={onOpenFolder}
            onOpenFile={onOpenFile}
            onSelectTab={onSelectEditorTab}
            onCloseTab={onCloseEditorTab}
            onChangeContent={onChangeEditorContent}
            onSaveFile={onSaveEditorFile}
            onAttachToAgent={onAttachToAgent}
            onCursorChange={onCursorChange}
          />
        )}

        {activeTab === "preview" && (
          <BrowserPreviewPane
            initialUrl={previewUrl ?? "http://localhost:3000"}
          />
        )}

        {activeTab === "canvas" && (
          <CanvasHost
            surfaces={canvases}
            activeCanvasId={activeCanvasId}
            onSelectCanvas={onSelectCanvas}
            onCanvasRpc={onCanvasRpc}
            onOpenSidecar={onOpenSidecar}
            onCommentToSteer={onCommentToSteerCanvas}
          />
        )}

        {activeTab === "subagent" && (
          <div className="subagent-inspector-panel">
            {!inspectedSubagent ? (
              <EmptyState icon={Bot} message="Select a subagent to inspect logs." />
            ) : (
              <>
                <div className="subagent-inspector-header">
                  <div className="subagent-inspector-title">
                    {inspectedSubagent.role}
                  </div>
                  <div className="type-meta truncate-text">
                    {inspectedSubagent.childSessionId}
                  </div>
                  {inspectedSubagent.prompt && (
                    <div className="subagent-inspector-prompt">
                      {inspectedSubagent.prompt}
                    </div>
                  )}
                </div>

                {inspectedSubagent.loading ? (
                  <div className="type-meta">Loading subagent execution log…</div>
                ) : inspectedSubagent.turns.length === 0 ? (
                  <div className="type-meta">
                    No child turns or tool calls recorded yet.
                  </div>
                ) : (
                  <div className="subagent-inspector-turns">
                    {inspectedSubagent.turns.map((turn, idx) => (
                      <div key={turn.turnId} className="subagent-inspector-turn">
                        <div className="subagent-inspector-turn-head">
                          <span>Step {idx + 1}</span>
                          <span className="command-status-pill">
                            {turn.status}
                          </span>
                        </div>
                        {turn.items.map((ti) => {
                          if (ti.kind === "reasoning") {
                            const rText =
                              ti.raw?.trim() || ti.summary.join("\n").trim();
                            if (!rText) return null;
                            return (
                              <details
                                key={ti.id}
                                className="subagent-inspector-block"
                              >
                                <summary className="type-meta">Thought</summary>
                                <pre className="subagent-child-output">
                                  {rText}
                                </pre>
                              </details>
                            );
                          }
                          if (ti.kind === "tool_call") {
                            const argsText =
                              ti.args && Object.keys(ti.args).length > 0
                                ? JSON.stringify(ti.args, null, 2)
                                : "";
                            const rawOutText =
                              ti.output || ti.resultPreview || "";
                            const formattedOut = rawOutText
                              ? formatToolOutputForDisplay(
                                  ti.toolName,
                                  rawOutText,
                                )
                              : null;
                            return (
                              <div
                                key={ti.id}
                                className="subagent-inspector-tool"
                              >
                                <div className="subagent-inspector-tool-head">
                                  <code>{ti.toolName}</code>
                                  <span className="command-status-pill">
                                    {ti.status}
                                  </span>
                                </div>
                                {argsText && (
                                  <pre className="subagent-child-output">
                                    {argsText}
                                  </pre>
                                )}
                                {formattedOut && formattedOut.text && (
                                  <pre className="subagent-child-output">
                                    {formattedOut.text}
                                  </pre>
                                )}
                              </div>
                            );
                          }
                          if (ti.kind === "agent_message" && ti.text.trim()) {
                            return (
                              <div
                                key={ti.id}
                                className="subagent-inspector-answer"
                              >
                                {ti.text}
                              </div>
                            );
                          }
                          return null;
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}
        {activeTab === "terminal" && terminalSlot && (
          <div className="inspector-terminal-slot">{terminalSlot}</div>
        )}
          </>
        )}
      </div>
    </aside>
  );
}
