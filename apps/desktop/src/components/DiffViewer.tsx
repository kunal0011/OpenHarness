import React, { useEffect, useMemo, useState } from "react";
import { MultiFileDiff } from "@pierre/diffs/react";
import { FileDiff } from "lucide-react";
import type { DiffHunk, ProposedDiffEntry } from "../lib/types";

const NO_NEWLINE_MARKER = "\\ No newline at end of file";

function splitRawLines(text: string): string[] {
  if (text.length === 0) return [];
  const raw: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      raw.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    raw.push(text.slice(start));
  }
  return raw;
}

/**
 * Reconstructs file contents from `before` and `hunks`, applying every hunk
 * whose status is not `"rejected"` (`"accepted"` or `"pending"`) and leaving
 * rejected hunk line ranges reverted to `before`.
 */
export function applyHunkResolutions(
  before: string,
  hunks: readonly DiffHunk[],
): string {
  if (hunks.length === 0) {
    return before;
  }

  const beforeLines = splitRawLines(before);
  const sortedHunks = [...hunks].sort((a, b) => {
    if (a.oldStart !== b.oldStart) {
      return a.oldStart - b.oldStart;
    }
    return a.oldLines - b.oldLines;
  });

  const output: string[] = [];
  let cursor = 0;

  for (const hunk of sortedHunks) {
    if (hunk.status === "rejected") {
      continue;
    }

    const rawStartIdx = hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const startIdx = Math.max(cursor, Math.min(beforeLines.length, rawStartIdx));
    const endIdx = Math.max(
      startIdx,
      Math.min(beforeLines.length, startIdx + hunk.oldLines),
    );

    for (let k = cursor; k < startIdx; k += 1) {
      output.push(beforeLines[k]!);
    }

    for (let i = 0; i < hunk.lines.length; i += 1) {
      const line = hunk.lines[i]!;
      if (line === NO_NEWLINE_MARKER || line.startsWith("-")) {
        continue;
      }
      if (line.startsWith("+") || line.startsWith(" ")) {
        const hasNewline = hunk.lines[i + 1] !== NO_NEWLINE_MARKER;
        const text = line.slice(1);
        output.push(hasNewline ? `${text}\n` : text);
      }
    }

    cursor = endIdx;
  }

  for (let k = cursor; k < beforeLines.length; k += 1) {
    output.push(beforeLines[k]!);
  }

  return output.join("");
}

export interface DiffViewerProps {
  diffs: readonly ProposedDiffEntry[];
  activePath?: string;
  viewMode?: "split" | "unified";
  editorOpen?: boolean;
  autoSaveFiles?: boolean;
  themeType?: "dark" | "light";
  onSelectPath?: (path: string) => void;
  onViewModeChange?: (mode: "split" | "unified") => void;
  onToggleEditor?: (open: boolean) => void;
  onOpenSource?: (path: string) => void;
  onResolveHunk: (
    path: string,
    hunkId: string,
    resolution: "accepted" | "rejected",
    comment?: string,
  ) => void;
  onSaveFileEdit?: (path: string, content: string) => void | Promise<boolean | void>;
  onCommentToSteer?: (path: string, line: number, comment: string) => void;
}

export function DiffViewer({
  diffs,
  activePath,
  viewMode: controlledViewMode,
  editorOpen: controlledEditorOpen,
  autoSaveFiles = false,
  themeType = "dark",
  onSelectPath,
  onViewModeChange,
  onToggleEditor,
  onOpenSource,
  onResolveHunk,
  onSaveFileEdit,
  onCommentToSteer,
}: DiffViewerProps): React.JSX.Element {
  const [internalPath, setInternalPath] = useState<string>(diffs[0]?.path ?? "");
  const [internalViewMode, setInternalViewMode] = useState<"split" | "unified">(
    "unified",
  );
  const [internalEditorOpen, setInternalEditorOpen] = useState(false);
  const [openCommentHunkId, setOpenCommentHunkId] = useState<string | null>(
    null,
  );
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>(
    {},
  );
  const [steerHunkId, setSteerHunkId] = useState<string | null>(null);
  const [steerDraft, setSteerDraft] = useState("");
  const [savedDraft, setSavedDraft] = useState<string>("");
  const [isSaving, setIsSaving] = useState(false);

  const selectedPath = activePath ?? (diffs.some((d) => d.path === internalPath) ? internalPath : diffs[0]?.path ?? "");
  const viewMode = controlledViewMode ?? internalViewMode;
  const editorOpen = controlledEditorOpen ?? internalEditorOpen;

  const activeDiff = useMemo(
    () => diffs.find((d) => d.path === selectedPath) ?? diffs[0],
    [diffs, selectedPath],
  );

  const resolvedPreview = useMemo(() => {
    if (!activeDiff) return "";
    return applyHunkResolutions(activeDiff.before, activeDiff.hunks);
  }, [activeDiff]);

  const [editorDraft, setEditorDraft] = useState<string>(resolvedPreview);

  useEffect(() => {
    setEditorDraft(resolvedPreview);
    setSavedDraft(resolvedPreview);
  }, [resolvedPreview, activeDiff?.path]);

  const isEditorDirty = editorDraft !== savedDraft;

  const triggerSave = async (path: string, content: string) => {
    if (!onSaveFileEdit) return;
    setIsSaving(true);
    try {
      const ok = await onSaveFileEdit(path, content);
      if (ok !== false) {
        setSavedDraft(content);
      }
    } finally {
      setIsSaving(false);
    }
  };

  useEffect(() => {
    if (!autoSaveFiles || !editorOpen || !activeDiff || !isEditorDirty || !onSaveFileEdit) {
      return;
    }
    const timer = setTimeout(() => {
      void triggerSave(activeDiff.path, editorDraft);
    }, 800);
    return () => clearTimeout(timer);
  }, [autoSaveFiles, editorOpen, activeDiff?.path, editorDraft, isEditorDirty]);

  const setViewMode = (mode: "split" | "unified") => {
    if (onViewModeChange) {
      onViewModeChange(mode);
    } else {
      setInternalViewMode(mode);
    }
  };

  const toggleEditor = () => {
    const next = !editorOpen;
    if (onToggleEditor) {
      onToggleEditor(next);
    } else {
      setInternalEditorOpen(next);
    }
  };

  if (!activeDiff) {
    return (
      <div className="pane-empty-card">
        <div className="pane-empty-icon" aria-hidden="true">
          <FileDiff size={17} />
        </div>
        <h3 className="pane-empty-title">No proposed diffs yet</h3>
        <p className="pane-empty-desc">
          File edits from this thread show up here line by line for hunk review.
        </p>
        {onOpenSource && (
          <button
            type="button"
            className="btn btn-subtle btn-sm"
            onClick={() => onOpenSource("package.json")}
          >
            Browse source code
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="diff-viewer">
      <div className="diff-toolbar">
        <div className="diff-file-tabs" role="tablist">
          {diffs.map((item) => (
            <button
              key={item.path}
              type="button"
              role="tab"
              aria-selected={item.path === activeDiff.path}
              className={`diff-file-tab ${item.path === activeDiff.path ? "active" : ""}`}
              onClick={() => {
                if (onSelectPath) {
                  onSelectPath(item.path);
                } else {
                  setInternalPath(item.path);
                }
              }}
            >
              {item.path}
            </button>
          ))}
        </div>

        <div className="diff-toolbar-actions">
          <button
            type="button"
            className={`btn btn-sm ${viewMode === "split" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setViewMode("split")}
          >
            Split
          </button>
          <button
            type="button"
            className={`btn btn-sm ${viewMode === "unified" ? "btn-primary" : "btn-ghost"}`}
            onClick={() => setViewMode("unified")}
          >
            Unified
          </button>
          <button
            type="button"
            className={`btn btn-sm ${editorOpen ? "btn-primary" : "btn-ghost"}`}
            onClick={toggleEditor}
          >
            {editorOpen ? "Close Editor" : "Code Editor"}
          </button>
          {onOpenSource && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => onOpenSource(activeDiff.path)}
              title="Open file in Right-Side Source Code Explorer"
            >
              Open Source
            </button>
          )}
        </div>
      </div>

      {editorOpen ? (
        <div className="diff-editor-panel">
          <div className="diff-editor-bar">
            <span>
              Editing {activeDiff.path}
              {isEditorDirty ? " ●" : ""}
              {autoSaveFiles ? " · Auto-save on" : ""}
            </span>
            <div className="diff-toolbar-actions">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setEditorDraft(resolvedPreview)}
              >
                Reset
              </button>
              {onSaveFileEdit && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={isSaving}
                  onClick={() => void triggerSave(activeDiff.path, editorDraft)}
                >
                  {isSaving ? "Saving…" : "Save File"}
                </button>
              )}
            </div>
          </div>
          <textarea
            className="code-editor-textarea"
            value={editorDraft}
            onChange={(e) => setEditorDraft(e.target.value)}
            spellCheck={false}
          />
        </div>
      ) : (
        <div className="pierre-diff-wrapper">
          <MultiFileDiff
            oldFile={{
              name: activeDiff.path,
              contents: activeDiff.before,
            }}
            newFile={{
              name: activeDiff.path,
              contents: resolvedPreview,
            }}
            options={{
              diffStyle: viewMode,
              theme: { dark: "pierre-dark", light: "pierre-light" },
              themeType,
            }}
          />
        </div>
      )}

      <div className="hunk-review-list">
        <div className="hunk-review-title">
          Hunks ({activeDiff.hunks.length})
        </div>
        {activeDiff.hunks.map((hunk) => {
          const commentKey = `${activeDiff.path}::${hunk.id}`;
          const draft = commentDrafts[commentKey] ?? "";
          const existingComments = activeDiff.comments?.[hunk.id] ?? [];
          const isCommenting = openCommentHunkId === hunk.id;

          return (
            <div key={hunk.id} className={`hunk-card hunk-${hunk.status}`}>
              <div className="hunk-card-header">
                <code className="hunk-header-text">{hunk.header}</code>
                <div className="hunk-actions">
                  <span className={`status-pill status-${hunk.status}`}>
                    {hunk.status}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-accept"
                    onClick={() =>
                      onResolveHunk(
                        activeDiff.path,
                        hunk.id,
                        "accepted",
                        draft.trim() || undefined,
                      )
                    }
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-reject"
                    onClick={() =>
                      onResolveHunk(
                        activeDiff.path,
                        hunk.id,
                        "rejected",
                        draft.trim() || undefined,
                      )
                    }
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() =>
                      setOpenCommentHunkId(isCommenting ? null : hunk.id)
                    }
                  >
                    Comment
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      setSteerHunkId(steerHunkId === hunk.id ? null : hunk.id);
                      setSteerDraft("");
                    }}
                    title="Ask OpenHarness to change this hunk"
                  >
                    Ask OpenHarness to change this
                  </button>
                </div>
              </div>

              {steerHunkId === hunk.id && (
                <div className="comment-steer-row">
                  <input
                    type="text"
                    className="comment-steer-input"
                    value={steerDraft}
                    onChange={(e) => setSteerDraft(e.target.value)}
                    placeholder={`Ask OpenHarness about ${activeDiff.path}:${hunk.newStart}…`}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && steerDraft.trim()) {
                        onCommentToSteer?.(
                          activeDiff.path,
                          hunk.newStart,
                          steerDraft.trim(),
                        );
                        setSteerHunkId(null);
                        setSteerDraft("");
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={!steerDraft.trim()}
                    onClick={() => {
                      if (!steerDraft.trim()) return;
                      onCommentToSteer?.(
                        activeDiff.path,
                        hunk.newStart,
                        steerDraft.trim(),
                      );
                      setSteerHunkId(null);
                      setSteerDraft("");
                    }}
                  >
                    Send
                  </button>
                </div>
              )}

              <pre className="hunk-lines">
                {hunk.lines.map((line, idx) => {
                  const cls = line.startsWith("+")
                    ? "diff-line-add"
                    : line.startsWith("-")
                      ? "diff-line-del"
                      : "diff-line-ctx";
                  return (
                    <span key={idx} className={`diff-line ${cls}`}>
                      {line}
                      {"\n"}
                    </span>
                  );
                })}
              </pre>

              {existingComments.length > 0 && (
                <div className="hunk-comments">
                  {existingComments.map((comment, idx) => (
                    <div key={idx} className="hunk-comment-pill">
                      {comment}
                    </div>
                  ))}
                </div>
              )}

              {isCommenting && (
                <div className="hunk-comment-box">
                  <input
                    className="text-input"
                    value={draft}
                    placeholder="Add review note for this hunk..."
                    onChange={(e) =>
                      setCommentDrafts((prev) => ({
                        ...prev,
                        [commentKey]: e.target.value,
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => {
                      const trimmed = draft.trim();
                      if (!trimmed) return;
                      onResolveHunk(
                        activeDiff.path,
                        hunk.id,
                        hunk.status === "rejected" ? "rejected" : "accepted",
                        trimmed,
                      );
                      setCommentDrafts((prev) => ({
                        ...prev,
                        [commentKey]: "",
                      }));
                      setOpenCommentHunkId(null);
                    }}
                  >
                    Send Note
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
