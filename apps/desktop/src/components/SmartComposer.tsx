import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  Code2,
  CornerDownLeft,
  FileCode2,
  Folder,
  GitBranch,
  Globe,
  Layers,
  MoreHorizontal,
  Paperclip,
  Plus,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Square,
  Stethoscope,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import type { WorkspaceSearchResult } from "../lib/daemon-client";
import type {
  AccessPreset,
  ApprovalMode,
  ContextTelemetry,
  EffortLevel,
  PlanMode,
  SlashCommandEntry,
  WorkspaceTreeNode,
} from "../lib/types";
import { Icon } from "./Icon";
import { PopoverMenu } from "./PopoverMenu";

export interface SmartComposerProps {
  promptDraft: string;
  attachedFiles: readonly string[];
  activeEditorPath?: string;
  files?: readonly WorkspaceTreeNode[];
  isRunning?: boolean;
  isFirstTurn?: boolean;
  modelId: string;
  availableModels: readonly string[];
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  effort?: EffortLevel;
  planMode?: PlanMode;
  queueMode: "followUp" | "steer";
  environment?: "local" | "worktree" | "cloud";
  cloudSpacesAvailable?: boolean;
  contextTelemetry?: ContextTelemetry | null;
  slashCommands?: readonly SlashCommandEntry[];
  statusNote?: string;
  onSearchWorkspace?: (
    query: string,
    kind?: "files" | "symbols",
  ) => Promise<WorkspaceSearchResult>;
  onPromptDraftChange: (value: string) => void;
  onSendPrompt: (
    overridePrompt?: string,
    overrideQueueMode?: "followUp" | "steer",
  ) => void;
  onRunUserCommand?: (command: string) => void;
  onCancelTurn?: () => void;
  onAttachFile?: (path: string) => void;
  onRemoveAttachment: (path: string) => void;
  onAttachActiveFile?: () => void;
  onModelChange: (modelId: string) => void;
  onModeChange: (mode: ApprovalMode) => void;
  onEffortChange?: (effort: EffortLevel) => void;
  onPlanModeChange?: (mode: PlanMode) => void;
  onQueueModeChange: (queueMode: "followUp" | "steer") => void;
  onEnvironmentChange?: (environment: "local" | "worktree" | "cloud") => void;
  onCompactContext?: () => void;
  onSlashCommand?: (command: string) => void;
}

const DEFAULT_SLASH_COMMANDS: ReadonlyArray<SlashCommandEntry> = [
  { name: "/compact", description: "Compact thread context and summarize history", source: "builtin" },
  { name: "/plan", description: "Switch to read-only planning mode", source: "builtin" },
  { name: "/act", description: "Switch to full execution mode", source: "builtin" },
  { name: "/rewind", description: "Open checkpoint rewind history", source: "builtin" },
  { name: "/fork", description: "Fork a new thread from latest checkpoint", source: "builtin" },
  { name: "/handoff", description: "Generate a handoff summary for a fresh thread", source: "builtin" },
  { name: "/tasks", description: "Inspect background tasks", source: "builtin" },
  { name: "/cost", description: "Inspect session token & cost usage", source: "builtin" },
  { name: "/help", description: "Show available commands and shortcuts", source: "builtin" },
];

function collectTreePaths(
  nodes: readonly WorkspaceTreeNode[],
  acc: { files: string[]; folders: string[] } = { files: [], folders: [] },
): { files: string[]; folders: string[] } {
  for (const node of nodes) {
    if (node.type === "dir") {
      acc.folders.push(node.path);
      if (node.children) collectTreePaths(node.children, acc);
    } else {
      acc.files.push(node.path);
    }
  }
  return acc;
}

interface MentionOption {
  id: string;
  kind: "file" | "folder" | "symbol" | "git" | "diagnostics" | "url";
  label: string;
  detail?: string;
  insertText: string;
  attachPath?: string;
  keepOpen?: boolean;
}

function friendlyModelLabel(modelId: string): { name: string; provider: string } {
  const parts = modelId.split("/");
  const provider = parts.length > 1 ? parts[0]! : "model";
  const rawName = parts.length > 1 ? parts.slice(1).join("/") : modelId;
  const cleaned = rawName
    .replace(/(\d)-(\d)/g, "$1.$2")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
  return { name: cleaned, provider };
}

export function deriveAccessPreset(
  mode: ApprovalMode,
  planMode: PlanMode,
): AccessPreset {
  if (planMode === "plan" || mode === "manual") return "ask_first";
  if (mode === "full_auto") return "full_access";
  return "auto_edit";
}

function accessPresetLabel(preset: AccessPreset): string {
  switch (preset) {
    case "ask_first":
      return "Ask first";
    case "auto_edit":
      return "Auto-edit";
    case "full_access":
      return "Full access";
  }
}

export function SmartComposer({
  promptDraft,
  attachedFiles,
  activeEditorPath,
  files = [],
  isRunning = false,
  isFirstTurn = false,
  modelId,
  availableModels,
  mode,
  effort = "medium",
  planMode = "act",
  environment = "local",
  cloudSpacesAvailable = false,
  contextTelemetry,
  slashCommands,
  statusNote,
  onSearchWorkspace,
  onPromptDraftChange,
  onSendPrompt,
  onRunUserCommand,
  onCancelTurn,
  onAttachFile,
  onRemoveAttachment,
  onAttachActiveFile,
  onModelChange,
  onModeChange,
  onEffortChange,
  onPlanModeChange,
  onQueueModeChange,
  onEnvironmentChange,
  onCompactContext,
  onSlashCommand,
}: SmartComposerProps): React.JSX.Element {
  const baseId = useId();
  const composerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionListRef = useRef<HTMLDivElement | null>(null);
  const slashListRef = useRef<HTMLDivElement | null>(null);
  const navSourceRef = useRef<"keyboard" | "pointer">("keyboard");
  const suppressNewlineUntilRef = useRef<number>(0);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [contextPopoverOpen, setContextPopoverOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);

  const isBashMode = promptDraft.trimStart().startsWith("!");
  const localPaths = useMemo(() => collectTreePaths(files), [files]);

  const mergedCommands = useMemo(() => {
    if (!slashCommands || slashCommands.length === 0) return DEFAULT_SLASH_COMMANDS;
    const seen = new Set<string>();
    const out: SlashCommandEntry[] = [];
    for (const c of [...slashCommands, ...DEFAULT_SLASH_COMMANDS]) {
      const key = c.name.startsWith("/") ? c.name : `/${c.name}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ ...c, name: key });
      }
    }
    return out;
  }, [slashCommands]);

  // Inline `@` autocomplete (debounced remote workspace search + rich @file/@folder/@symbol/@git/@diagnostics/@url)
  const mentionMatch = useMemo(() => {
    const match = promptDraft.match(/(?:^|\s)@([^\s@]*)$/);
    return match ? match[1] ?? "" : null;
  }, [promptDraft]);

  const [remoteSearch, setRemoteSearch] = useState<WorkspaceSearchResult | null>(null);

  useEffect(() => {
    if (mentionMatch === null || !onSearchWorkspace) {
      setRemoteSearch(null);
      return;
    }
    let cancelled = false;
    const isSymbolMode = mentionMatch.toLowerCase().startsWith("symbol:");
    const isFolderMode = mentionMatch.toLowerCase().startsWith("folder:");
    const rawQuery = isSymbolMode
      ? mentionMatch.slice("symbol:".length)
      : isFolderMode
        ? mentionMatch.slice("folder:".length)
        : mentionMatch.toLowerCase().startsWith("file:")
          ? mentionMatch.slice("file:".length)
          : mentionMatch;
    const kind: "files" | "symbols" = isSymbolMode ? "symbols" : "files";

    const timer = setTimeout(() => {
      void onSearchWorkspace(rawQuery, kind).then((res) => {
        if (!cancelled) {
          setRemoteSearch(res);
        }
      });
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionMatch, onSearchWorkspace]);

  const mentionSuggestions = useMemo<MentionOption[]>(() => {
    if (mentionMatch === null) return [];
    const qRaw = mentionMatch;
    const q = qRaw.toLowerCase();
    const out: MentionOption[] = [];
    const seen = new Set<string>();

    const pushOpt = (opt: MentionOption) => {
      if (seen.has(opt.id)) return;
      seen.add(opt.id);
      out.push(opt);
    };

    if (q.startsWith("symbol:")) {
      const symQ = qRaw.slice("symbol:".length).toLowerCase();
      for (const sym of remoteSearch?.symbols ?? []) {
        if (!symQ || sym.name.toLowerCase().includes(symQ)) {
          pushOpt({
            id: `sym:${sym.path}:${sym.line}:${sym.name}`,
            kind: "symbol",
            label: sym.name,
            detail: `${sym.kind} · ${sym.path}:${sym.line}`,
            insertText: `@${sym.path}:${sym.line} `,
            attachPath: sym.path,
          });
        }
        if (out.length >= 24) break;
      }
      return out;
    }

    if (q.startsWith("folder:")) {
      const dirQ = qRaw.slice("folder:".length).toLowerCase();
      const folderSet = new Set<string>(localPaths.folders);
      for (const f of remoteSearch?.files ?? []) {
        const parts = f.split("/");
        for (let i = 1; i < parts.length; i += 1) {
          folderSet.add(parts.slice(0, i).join("/"));
        }
      }
      for (const dir of Array.from(folderSet).sort()) {
        if (!dirQ || dir.toLowerCase().includes(dirQ)) {
          pushOpt({
            id: `dir:${dir}`,
            kind: "folder",
            label: dir,
            detail: "folder",
            insertText: `@${dir}/ `,
          });
        }
        if (out.length >= 24) break;
      }
      return out;
    }

    if (q.startsWith("url:")) {
      const urlVal = qRaw.slice("url:".length).trim();
      pushOpt({
        id: "ctx:url",
        kind: "url",
        label: urlVal ? `@url:${urlVal}` : "@url:https://...",
        detail: "Fetch & ground URL context",
        insertText: urlVal ? `@url:${urlVal} ` : "@url:https://",
        keepOpen: !urlVal,
      });
      return out;
    }

    const staticContextItems: MentionOption[] = [
      {
        id: "ctx:git",
        kind: "git",
        label: "@git",
        detail: "Current git diff & status",
        insertText: "@git ",
      },
      {
        id: "ctx:diagnostics",
        kind: "diagnostics",
        label: "@diagnostics",
        detail: "TypeScript & LSP diagnostics",
        insertText: "@diagnostics ",
      },
      {
        id: "ctx:symbol",
        kind: "symbol",
        label: "@symbol:",
        detail: "Search functions, classes & types",
        insertText: "@symbol:",
        keepOpen: true,
      },
      {
        id: "ctx:folder",
        kind: "folder",
        label: "@folder:",
        detail: "Attach a workspace directory",
        insertText: "@folder:",
        keepOpen: true,
      },
      {
        id: "ctx:url",
        kind: "url",
        label: "@url:",
        detail: "Include an HTTP/HTTPS web page",
        insertText: "@url:https://",
        keepOpen: true,
      },
    ];

    if (!q || "git".startsWith(q) || "diagnostics".startsWith(q) || "symbol:".startsWith(q) || "folder:".startsWith(q) || "url:".startsWith(q)) {
      for (const item of staticContextItems) {
        if (!q || item.label.toLowerCase().includes(`@${q}`) || item.kind.startsWith(q)) {
          pushOpt(item);
        }
      }
    }

    const fileQuery = q.startsWith("file:") ? q.slice("file:".length) : q;
    const rawCandidates =
      remoteSearch && remoteSearch.kind === "files" && remoteSearch.files.length > 0
        ? [...remoteSearch.files]
        : localPaths.files.filter((p) =>
            fileQuery ? p.toLowerCase().includes(fileQuery) : true,
          );
    const candidateFiles = fileQuery
      ? rawCandidates.sort((a, b) => {
          const al = a.toLowerCase();
          const bl = b.toLowerCase();
          const rank = (p: string): number => {
            if (p === fileQuery) return 0;
            const base = p.split("/").pop() ?? p;
            if (base === fileQuery) return 1;
            if (base.startsWith(fileQuery)) return 2;
            if (p.startsWith(fileQuery)) return 3;
            return 4;
          };
          const diff = rank(al) - rank(bl);
          if (diff !== 0) return diff;
          const depthDiff = a.split("/").length - b.split("/").length;
          if (depthDiff !== 0) return depthDiff;
          return a.localeCompare(b);
        })
      : rawCandidates;

    for (const filePath of candidateFiles) {
      pushOpt({
        id: `file:${filePath}`,
        kind: "file",
        label: filePath,
        insertText: `@${filePath} `,
        attachPath: filePath,
      });
      if (out.length >= 24) break;
    }

    return out;
  }, [mentionMatch, remoteSearch, localPaths]);

  // Inline `/command` autocomplete
  const slashMatch = useMemo(() => {
    if (!promptDraft.startsWith("/")) return null;
    if (promptDraft.includes(" ")) return null;
    return promptDraft.toLowerCase();
  }, [promptDraft]);

  const [activeSlashIndex, setActiveSlashIndex] = useState(0);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [mentionDismissed, setMentionDismissed] = useState(false);

  const slashSuggestions = useMemo(() => {
    if (slashMatch === null) return [];
    return mergedCommands.filter((c) =>
      c.name.toLowerCase().startsWith(slashMatch),
    );
  }, [slashMatch, mergedCommands]);

  useEffect(() => {
    navSourceRef.current = "keyboard";
    setActiveSlashIndex(0);
    setSlashDismissed(false);
  }, [promptDraft]);

  useEffect(() => {
    navSourceRef.current = "keyboard";
    setActiveMentionIndex(0);
    setMentionDismissed(false);
  }, [mentionMatch]);

  const showSlashPopover = slashSuggestions.length > 0 && !slashDismissed;
  const showMentionPopover =
    !showSlashPopover && mentionSuggestions.length > 0 && !mentionDismissed;

  const safeSlashIndex =
    slashSuggestions.length > 0
      ? Math.max(0, Math.min(activeSlashIndex, slashSuggestions.length - 1))
      : -1;
  const safeMentionIndex =
    mentionSuggestions.length > 0
      ? Math.max(0, Math.min(activeMentionIndex, mentionSuggestions.length - 1))
      : -1;

  const mentionListboxId = `${baseId}-mention-listbox`;
  const mentionTitleId = `${baseId}-mention-title`;
  const slashListboxId = `${baseId}-slash-listbox`;
  const slashTitleId = `${baseId}-slash-title`;

  const activeListboxId = showSlashPopover
    ? slashListboxId
    : showMentionPopover
      ? mentionListboxId
      : undefined;
  const activeOptionId =
    showSlashPopover && safeSlashIndex >= 0
      ? `${baseId}-slash-opt-${safeSlashIndex}`
      : showMentionPopover && safeMentionIndex >= 0
        ? `${baseId}-mention-opt-${safeMentionIndex}`
        : undefined;

  // Keep the keyboard-selected option scrolled into view within its listbox container
  useEffect(() => {
    if (!showSlashPopover || safeSlashIndex < 0 || navSourceRef.current !== "keyboard") {
      return;
    }
    const listEl = slashListRef.current;
    const activeEl = listEl?.children[safeSlashIndex] as HTMLElement | undefined;
    if (!listEl || !activeEl) return;
    const pad = 4;
    const elTop = activeEl.offsetTop;
    const elBottom = elTop + activeEl.offsetHeight;
    if (elTop - pad < listEl.scrollTop) {
      listEl.scrollTop = Math.max(0, elTop - pad);
    } else if (elBottom + pad > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = elBottom + pad - listEl.clientHeight;
    }
  }, [showSlashPopover, safeSlashIndex]);

  useEffect(() => {
    if (!showMentionPopover || safeMentionIndex < 0 || navSourceRef.current !== "keyboard") {
      return;
    }
    const listEl = mentionListRef.current;
    const activeEl = listEl?.children[safeMentionIndex] as HTMLElement | undefined;
    if (!listEl || !activeEl) return;
    const pad = 4;
    const elTop = activeEl.offsetTop;
    const elBottom = elTop + activeEl.offsetHeight;
    if (elTop - pad < listEl.scrollTop) {
      listEl.scrollTop = Math.max(0, elTop - pad);
    } else if (elBottom + pad > listEl.scrollTop + listEl.clientHeight) {
      listEl.scrollTop = elBottom + pad - listEl.clientHeight;
    }
  }, [showMentionPopover, safeMentionIndex]);

  // Dismiss inline popovers when clicking outside the composer
  useEffect(() => {
    if (!showSlashPopover && !showMentionPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (composerRef.current && target && !composerRef.current.contains(target)) {
        if (showSlashPopover) setSlashDismissed(true);
        if (showMentionPopover) setMentionDismissed(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [showSlashPopover, showMentionPopover]);

  const accessPreset = deriveAccessPreset(mode, planMode);
  const applyAccessPreset = (preset: AccessPreset) => {
    if (preset === "ask_first") {
      onPlanModeChange?.("plan");
      onModeChange("manual");
    } else if (preset === "auto_edit") {
      onPlanModeChange?.("act");
      onModeChange("agent_auto");
    } else {
      onPlanModeChange?.("act");
      onModeChange("full_auto");
    }
  };

  const applyMention = (opt: MentionOption) => {
    const replaced = promptDraft.replace(/@([^\s@]*)$/, opt.insertText);
    onPromptDraftChange(replaced);
    if (opt.attachPath) {
      onAttachFile?.(opt.attachPath);
    }
    if (!opt.keepOpen) {
      setMentionDismissed(true);
    }
    textareaRef.current?.focus();
  };

  const applySlashCommand = (cmd: string) => {
    onPromptDraftChange("");
    if (cmd === "/compact") onCompactContext?.();
    else if (cmd === "/plan") onPlanModeChange?.("plan");
    else if (cmd === "/act") onPlanModeChange?.("act");
    else if (onSlashCommand) onSlashCommand(cmd);
    else onSendPrompt(cmd);
  };

  const submitDraft = (overrideQueue?: "followUp" | "steer") => {
    const trimmed = promptDraft.trim();
    if (!trimmed) return;
    if (trimmed.startsWith("!")) {
      const cmd = trimmed.slice(1).trim();
      if (cmd && onRunUserCommand) {
        onRunUserCommand(cmd);
        onPromptDraftChange("");
        return;
      }
    }
    if (trimmed.startsWith("/") && !trimmed.includes(" ")) {
      const match = mergedCommands.find((c) => c.name === trimmed.toLowerCase());
      if (match) {
        applySlashCommand(match.name);
        return;
      }
    }
    if (overrideQueue) {
      onQueueModeChange(overrideQueue);
    }
    onSendPrompt(undefined, overrideQueue);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const isNextKey = e.key === "ArrowDown" || (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "n");
    const isPrevKey = e.key === "ArrowUp" || (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "p");

    if (showSlashPopover) {
      const count = slashSuggestions.length;
      if (isNextKey) {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveSlashIndex((idx) => (idx + 1) % count);
        return;
      }
      if (isPrevKey) {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveSlashIndex((idx) => (idx - 1 + count) % count);
        return;
      }
      if (e.key === "Home") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveSlashIndex(0);
        return;
      }
      if (e.key === "End") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveSlashIndex(count - 1);
        return;
      }
      if (e.key === "PageDown") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveSlashIndex((idx) => Math.min(count - 1, idx + 5));
        return;
      }
      if (e.key === "PageUp") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveSlashIndex((idx) => Math.max(0, idx - 5));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        suppressNewlineUntilRef.current = Date.now() + 80;
        const chosen = slashSuggestions[safeSlashIndex] ?? slashSuggestions[0];
        if (chosen) {
          applySlashCommand(chosen.name);
        }
        return;
      }
    }

    if (showMentionPopover) {
      const count = mentionSuggestions.length;
      if (isNextKey) {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveMentionIndex((idx) => (idx + 1) % count);
        return;
      }
      if (isPrevKey) {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveMentionIndex((idx) => (idx - 1 + count) % count);
        return;
      }
      if (e.key === "Home") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveMentionIndex(0);
        return;
      }
      if (e.key === "End") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveMentionIndex(count - 1);
        return;
      }
      if (e.key === "PageDown") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveMentionIndex((idx) => Math.min(count - 1, idx + 5));
        return;
      }
      if (e.key === "PageUp") {
        e.preventDefault();
        navSourceRef.current = "keyboard";
        setActiveMentionIndex((idx) => Math.max(0, idx - 5));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        suppressNewlineUntilRef.current = Date.now() + 80;
        const chosen =
          mentionSuggestions[safeMentionIndex] ?? mentionSuggestions[0];
        if (chosen) {
          applyMention(chosen);
        }
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isRunning) {
        submitDraft(e.metaKey || e.ctrlKey ? "steer" : "followUp");
      } else {
        submitDraft();
      }
    }
  };

  const friendly = friendlyModelLabel(modelId);
  const effortLabel = effort.charAt(0).toUpperCase() + effort.slice(1);
  const utilizationPct = contextTelemetry?.utilizationPct ?? 0;
  const showContextRing = utilizationPct >= 50;
  const contextWarn = utilizationPct >= 80;
  const canSend = promptDraft.trim().length > 0;

  const openInlineBelow = (() => {
    if (!showMentionPopover && !showSlashPopover) return false;
    const rect = composerRef.current?.getBoundingClientRect();
    return rect ? rect.top < 340 : false;
  })();

  useEffect(() => {
    if (!modelPopoverOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setModelPopoverOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modelPopoverOpen]);

  return (
    <div
      ref={composerRef}
      className={`smart-composer ${isBashMode ? "is-bash-mode" : ""}`.trim()}
    >
      {/* Inline @file mention popover */}
      {showMentionPopover && (
        <div
          className={`composer-inline-popover ${openInlineBelow ? "is-open-below" : ""}`.trim()}
        >
          <div className="composer-popover-header">
            <div id={mentionTitleId} className="composer-popover-title">
              <Icon icon={AtSign} size="meta" />
              <span>Attach context</span>
              <span className="composer-popover-count">{mentionSuggestions.length}</span>
            </div>
            <div className="composer-popover-hints" aria-hidden="true">
              <kbd>↑↓</kbd>
              <kbd>↵</kbd>
              <kbd>Esc</kbd>
            </div>
          </div>
          <div
            ref={mentionListRef}
            id={mentionListboxId}
            className="composer-popover-list"
            role="listbox"
            aria-labelledby={mentionTitleId}
          >
            {mentionSuggestions.map((opt, idx) => {
              const MentionIcon =
                opt.kind === "folder"
                  ? Folder
                  : opt.kind === "symbol"
                    ? Code2
                    : opt.kind === "git"
                      ? GitBranch
                      : opt.kind === "diagnostics"
                        ? Stethoscope
                        : opt.kind === "url"
                          ? Globe
                          : FileCode2;
              const isActive = idx === safeMentionIndex;
              return (
                <button
                  key={opt.id}
                  id={`${baseId}-mention-opt-${idx}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isActive}
                  className={`composer-popover-row composer-inline-row composer-mention-row ${isActive ? "is-active" : ""}`.trim()}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={(e) => {
                    if (e.movementX === 0 && e.movementY === 0) return;
                    navSourceRef.current = "pointer";
                    if (activeMentionIndex !== idx) {
                      setActiveMentionIndex(idx);
                    }
                  }}
                  onClick={() => applyMention(opt)}
                >
                  <span className="composer-mention-main">
                    <span className="composer-mention-icon" aria-hidden="true">
                      <Icon icon={MentionIcon} size="meta" />
                    </span>
                    <span className="composer-mention-label">{opt.label}</span>
                  </span>
                  {opt.detail && (
                    <span className="composer-cmd-desc composer-mention-detail">
                      {opt.detail}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Inline /slash command popover */}
      {showSlashPopover && (
        <div
          className={`composer-inline-popover ${openInlineBelow ? "is-open-below" : ""}`.trim()}
        >
          <div className="composer-popover-header">
            <div id={slashTitleId} className="composer-popover-title">
              <Icon icon={Sparkles} size="meta" />
              <span>Commands</span>
              <span className="composer-popover-count">{slashSuggestions.length}</span>
            </div>
            <div className="composer-popover-hints" aria-hidden="true">
              <kbd>↑↓</kbd>
              <kbd>↵</kbd>
              <kbd>Esc</kbd>
            </div>
          </div>
          <div
            ref={slashListRef}
            id={slashListboxId}
            className="composer-popover-list"
            role="listbox"
            aria-labelledby={slashTitleId}
          >
            {slashSuggestions.map((item, idx) => {
              const isActive = idx === safeSlashIndex;
              return (
                <button
                  key={item.name}
                  id={`${baseId}-slash-opt-${idx}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isActive}
                  className={`composer-popover-row composer-inline-row composer-slash-row ${isActive ? "is-active" : ""}`.trim()}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={(e) => {
                    if (e.movementX === 0 && e.movementY === 0) return;
                    navSourceRef.current = "pointer";
                    if (activeSlashIndex !== idx) {
                      setActiveSlashIndex(idx);
                    }
                  }}
                  onClick={() => applySlashCommand(item.name)}
                >
                  <code className="composer-cmd-name">{item.name}</code>
                  <span className="composer-cmd-desc">{item.description}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Attached files chips */}
      {attachedFiles.length > 0 && (
        <div className="composer-attachments">
          {attachedFiles.map((filePath) => (
            <span key={filePath} className="attachment-chip">
              <Icon icon={FileCode2} size="meta" />
              <span>{filePath}</span>
              <button
                type="button"
                className="chip-remove"
                onClick={() => onRemoveAttachment(filePath)}
                aria-label={`Remove ${filePath}`}
              >
                <Icon icon={X} size="meta" />
              </button>
            </span>
          ))}
        </div>
      )}

      {statusNote && (
        <div className="composer-status-note" role="status" aria-live="polite">
          {statusNote}
        </div>
      )}

      <div className="composer-input-wrap">
        {isBashMode && (
          <span className="composer-bash-badge" title="Run command directly in session shell">
            <Icon icon={Terminal} size="meta" />
            <span>Shell</span>
          </span>
        )}
        <textarea
          ref={textareaRef}
          className="composer-textarea"
          rows={isFirstTurn ? 3 : 2}
          value={promptDraft}
          onChange={(e) => {
            const val = e.target.value;
            if (
              Date.now() < suppressNewlineUntilRef.current &&
              val.endsWith("\n")
            ) {
              onPromptDraftChange(val.slice(0, -1));
              return;
            }
            onPromptDraftChange(val);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Ask OpenHarness to build, fix, or explain…"
          aria-label="Prompt composer"
          role="combobox"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-expanded={showSlashPopover || showMentionPopover}
          aria-controls={activeListboxId}
          aria-activedescendant={activeOptionId}
        />
      </div>

      {/* Consolidated bottom bar: [+] [Model · Effort ▾] [Access ▾] [Env ▾] … [Context >=50%] [Send/Stop/Queue/Steer] */}
      <div className="composer-footer-bar">
        <div className="composer-footer-left">
          <button
            type="button"
            className="icon-btn"
            aria-label="Attach file"
            title={
              activeEditorPath
                ? `Attach ${activeEditorPath}`
                : "Attach file (@)"
            }
            onClick={() => {
              if (activeEditorPath && onAttachActiveFile) {
                onAttachActiveFile();
              } else {
                onPromptDraftChange(`${promptDraft}${promptDraft ? " " : ""}@`);
                textareaRef.current?.focus();
              }
            }}
          >
            <Icon icon={activeEditorPath ? Paperclip : Plus} size="ui" />
          </button>

          {/* Combined Model + Effort Picker */}
          <div className="popover-anchor composer-secondary-pickers">
            <button
              type="button"
              className="popover-trigger"
              aria-expanded={modelPopoverOpen}
              onClick={() => setModelPopoverOpen((v) => !v)}
              title={`${modelId} · ${effortLabel}`}
            >
              <span className="popover-trigger-label">
                {friendly.name} · {effortLabel}
              </span>
            </button>
            {modelPopoverOpen && (
              <div className="popover-surface composer-model-popover" role="dialog" aria-label="Model and reasoning effort">
                <div className="composer-popover-section-label">Model</div>
                <div className="composer-popover-list">
                  {availableModels.map((m) => {
                    const info = friendlyModelLabel(m);
                    return (
                      <button
                        key={m}
                        type="button"
                        className={`composer-popover-row ${m === modelId ? "is-active" : ""}`}
                        onClick={() => {
                          onModelChange(m);
                          setModelPopoverOpen(false);
                        }}
                      >
                        <span className="truncate-text">{info.name}</span>
                        <span className="type-meta">{info.provider}</span>
                      </button>
                    );
                  })}
                </div>
                {onEffortChange && (
                  <>
                    <div className="composer-popover-section-label">
                      Reasoning effort
                    </div>
                    <div className="composer-effort-row">
                      {(["low", "medium", "high", "max"] as EffortLevel[]).map(
                        (lvl) => (
                          <button
                            key={lvl}
                            type="button"
                            className={`btn btn-sm ${
                              effort === lvl ? "btn-primary" : "btn-subtle"
                            }`}
                            onClick={() => onEffortChange(lvl)}
                          >
                            {lvl}
                          </button>
                        ),
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Combined Access Picker (Ask first / Auto-edit / Full access) */}
          <div className="composer-secondary-pickers">
            <PopoverMenu
              value={accessPreset}
              placement="top-left"
              triggerIcon={<Icon icon={Shield} size="meta" />}
              triggerClassName={
                accessPreset === "full_access" ? "is-danger-tint" : undefined
              }
              items={[
                {
                  id: "ask_first",
                  label: "Ask first",
                  description: "Plan / read-only until approved",
                },
                {
                  id: "auto_edit",
                  label: "Auto-edit",
                  description: "File edits auto, shell commands ask",
                },
                {
                  id: "full_access",
                  label: "Full access",
                  description: "Auto-approve edits and commands",
                },
              ]}
              onSelect={(id) => applyAccessPreset(id as AccessPreset)}
            />
          </div>

          {/* Environment Picker ONLY on first turn of a new thread (Codex pattern) */}
          {isFirstTurn && onEnvironmentChange && (
            <div className="composer-secondary-pickers">
              <PopoverMenu
                value={environment}
                placement="top-left"
                triggerIcon={<Icon icon={GitBranch} size="meta" />}
                items={[
                  { id: "local", label: "Local", description: "Run in current workspace" },
                  {
                    id: "worktree",
                    label: "Worktree",
                    description: "Isolated git branch & worktree",
                  },
                  {
                    id: "cloud",
                    label: cloudSpacesAvailable
                      ? "Cloud"
                      : "Cloud (configure gateway)",
                    description: cloudSpacesAvailable
                      ? "Remote gVisor Space"
                      : "Connect a self-hosted Cloud Run or envd gateway",
                  },
                ]}
                onSelect={(id) => {
                  if (id === "cloud" && !cloudSpacesAvailable) return;
                  onEnvironmentChange(id as "local" | "worktree" | "cloud");
                }}
              />
            </div>
          )}

          {/* Narrow breakpoint overflow menu (< 720px) */}
          <div className="popover-anchor">
            <button
              type="button"
              className="icon-btn composer-overflow-btn"
              aria-label="Composer options"
              aria-expanded={overflowOpen}
              onClick={() => setOverflowOpen((v) => !v)}
            >
              <Icon icon={MoreHorizontal} size="ui" />
            </button>
            {overflowOpen && (
              <div className="popover-surface composer-model-popover">
                <div className="composer-popover-section-label">Access</div>
                {(["ask_first", "auto_edit", "full_access"] as AccessPreset[]).map(
                  (preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`composer-popover-row ${
                        accessPreset === preset ? "is-active" : ""
                      }`}
                      onClick={() => {
                        applyAccessPreset(preset);
                        setOverflowOpen(false);
                      }}
                    >
                      <span>{accessPresetLabel(preset)}</span>
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
        </div>

        <div className="composer-footer-right">
          {/* Context meter: hidden < 50%, visible 50-79% muted, >= 80% amber w/ breakdown popover */}
          {showContextRing && contextTelemetry && (
            <div className="popover-anchor">
              <button
                type="button"
                className={`context-ring-btn ${contextWarn ? "is-warn" : ""}`.trim()}
                aria-expanded={contextPopoverOpen}
                title="Context window breakdown"
                onClick={() => setContextPopoverOpen((v) => !v)}
              >
                <Icon icon={SlidersHorizontal} size="meta" />
                <span>{Math.round(utilizationPct)}%</span>
              </button>
              {contextPopoverOpen && (
                <div className="popover-surface context-breakdown-popover">
                  <div className="composer-popover-section-label">
                    Context Window ({Math.round(utilizationPct)}%)
                  </div>
                  <div className="context-breakdown-grid">
                    <span>Input</span>
                    <span>{contextTelemetry.inputTokens.toLocaleString()}</span>
                    <span>Output</span>
                    <span>{contextTelemetry.outputTokens.toLocaleString()}</span>
                    {contextTelemetry.systemTokens !== undefined && (
                      <>
                        <span>System</span>
                        <span>{contextTelemetry.systemTokens.toLocaleString()}</span>
                      </>
                    )}
                    {contextTelemetry.toolsTokens !== undefined && (
                      <>
                        <span>Tools</span>
                        <span>{contextTelemetry.toolsTokens.toLocaleString()}</span>
                      </>
                    )}
                    {contextTelemetry.memoryTokens !== undefined && (
                      <>
                        <span>Memory</span>
                        <span>{contextTelemetry.memoryTokens.toLocaleString()}</span>
                      </>
                    )}
                    {contextTelemetry.cacheReadTokens !== undefined && (
                      <>
                        <span>Cache Read</span>
                        <span>
                          {contextTelemetry.cacheReadTokens.toLocaleString()}
                          {contextTelemetry.cacheHitPct !== undefined
                            ? ` (${Math.round(contextTelemetry.cacheHitPct)}%)`
                            : ""}
                        </span>
                      </>
                    )}
                  </div>
                  {onCompactContext && (
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      onClick={() => {
                        onCompactContext();
                        setContextPopoverOpen(false);
                      }}
                    >
                      <Icon icon={Layers} size="meta" />
                      <span>Compact now</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Running state: Queue ↵ / Steer now ⌘↵ when text typed + Stop ■ */}
          {isRunning ? (
            <div className="composer-running-actions">
              {canSend && (
                <>
                  <button
                    type="button"
                    className="btn btn-sm btn-subtle"
                    onClick={() => submitDraft("followUp")}
                    title="Queue after current turn (Enter)"
                  >
                    <Icon icon={CornerDownLeft} size="meta" />
                    <span>Queue</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => submitDraft("steer")}
                    title="Steer running turn now (⌘↵)"
                  >
                    <Icon icon={Zap} size="meta" />
                    <span>Steer now</span>
                  </button>
                </>
              )}
              {onCancelTurn && (
                <button
                  type="button"
                  className="btn btn-sm btn-subtle composer-stop-btn"
                  onClick={onCancelTurn}
                  aria-label="Stop turn"
                  title="Stop (⌘.)"
                >
                  <Icon icon={Square} size="meta" />
                  <span>Stop</span>
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-primary composer-send-icon-btn"
              disabled={!canSend}
              onClick={() => submitDraft()}
              aria-label={isBashMode ? "Run shell command" : "Send message"}
              title={isBashMode ? "Run shell command (↵)" : "Send (↵)"}
            >
              <Icon icon={isBashMode ? Terminal : ArrowUp} size="ui" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
