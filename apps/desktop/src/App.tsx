import React, { useCallback, useMemo, useRef, useState } from "react";
import { getElectronDesktopBridge, pickWorkspaceDirectory } from "./lib/desktop-bridge";
import {
  abortActiveTurnInTimeline,
  appendOptimisticUserPrompt,
  clearSessionDoneRecent,
  createEmptySessionTimeline,
  createEmptyTimelineStore,
  extractParentSessionId,
  hydrateSessionTurns,
  type TimelineStoreState,
} from "./lib/turn-items-reducer";
import type { SettingsCategoryId } from "./lib/settings-store";
import type {
  ActivityView,
  ApprovalMode,
  BottomTab,
  CanvasSurfaceItem,
  ChatMessageItem,
  ContextTelemetry,
  CronJobRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  EffortLevel,
  GitStatusInfo,
  InspectorTab,
  InspectorTabItem,
  InstallDeepLinkConfirmation,
  MarketplaceCatalogItem,
  MarketplaceRegistryRecord,
  McpServerSummary,
  OpenEditorTab,
  PendingPermissionPrompt,
  PermissionDecision,
  PlanMode,
  PlanStepItem,
  ProjectEntry,
  ProposedDiffEntry,
  RegisteredAgentSummary,
  RewindScope,
  SkillSummary,
  SlashCommandEntry,
  SpaceSummary,
  TaskRecord,
  ThreadProgressState,
  TurnView,
  WorkspaceTreeNode,
} from "./lib/types";
import { applyHunkResolutions } from "./components/DiffViewer";
import type { AttachedTaskLog } from "./components/XtermTerminal";
import type {
  OverviewArtifactEntry,
  OverviewSubagentEntry,
} from "./components/OverviewMenu";
import type { ToastItem, ToastTone } from "./components/Toast";
import { useWorkbenchSettings } from "./hooks/useWorkbenchSettings";
import {
  DEFAULT_MODELS,
  useDaemonConnection,
} from "./hooks/useDaemonConnection";
import { useWorkbenchShortcuts } from "./hooks/useWorkbenchShortcuts";
import { WorkbenchLayout } from "./containers/WorkbenchLayout";

export type AuxTab = InspectorTab;
export type { ChatMessageItem };

export interface AppProps {
  initialDaemonUrl?: string;
  initialSessionId?: string;
  initialView?: ActivityView;
}

const APPROVAL_MODES: readonly ApprovalMode[] = [
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
];

const PROJECTS_STORAGE_KEY = "harness.desktop.projects.v1";

function summarizePromptTitle(prompt: string): string {
  const withoutAttachments = prompt.replace(/^Attached files:[^\n]*\n+/i, "");
  const normalized = withoutAttachments.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= 60) return normalized;
  const slice = normalized.slice(0, 59);
  const lastSpace = slice.lastIndexOf(" ");
  const clipped = lastSpace >= 28 ? slice.slice(0, lastSpace) : slice;
  return `${clipped.trimEnd()}…`;
}

function loadPersistedProjects(): ProjectEntry[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ProjectEntry =>
        Boolean(p) &&
        typeof p === "object" &&
        typeof (p as ProjectEntry).path === "string" &&
        typeof (p as ProjectEntry).name === "string",
    );
  } catch {
    return [];
  }
}

function savePersistedProjects(projects: readonly ProjectEntry[]): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(projects));
    }
  } catch {
    // Ignore storage quota error
  }
}

export function App({
  initialDaemonUrl,
  initialSessionId = "desktop-default",
  initialView = "agent",
}: AppProps): React.JSX.Element {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const pushToast = useCallback(
    (title: string, options: { message?: string; tone?: ToastTone } = {}) => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => [
        ...prev.slice(-3),
        { id, title, message: options.message, tone: options.tone ?? "neutral" },
      ]);
    },
    [],
  );
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const daemonClientProxyRef = useRef<
    ReturnType<typeof useDaemonConnection>["clientRef"]["current"]
  >(null);

  const {
    settings,
    settingsRef,
    updateSettings,
    resetSettings,
    isMac,
    windowWidth,
    breakpoint,
    globalShortcut,
    setGlobalShortcut,
    providerSecrets,
    setProviderSecrets,
    keychainAvailable,
    daemonLogs,
    keybindings,
    keybindingConflicts,
    invalidKeybindings,
  } = useWorkbenchSettings({
    onAutoCheckpointsChange: (enabled) => {
      void daemonClientProxyRef.current?.updateDaemonSettings({
        autoCheckpoints: enabled,
      });
    },
    onResetToast: () =>
      pushToast("Preferences reset to defaults", { tone: "success" }),
  });

  // Layout visibility initialized from persisted `settings.defaultLayout`
  const [sidebarVisible, setSidebarVisible] = useState(
    () => windowWidth >= 960,
  );
  const [inspectorVisible, setInspectorVisible] = useState(
    () => settings.defaultLayout === "ide" || settings.defaultLayout === "review",
  );
  const [liveInspectorWidth, setLiveInspectorWidth] = useState<number>(
    () => settings.inspectorWidth,
  );
  const [bottomVisible, setBottomVisible] = useState(
    () => settings.defaultLayout === "ide",
  );
  const [focusReviewMode, setFocusReviewMode] = useState(false);
  const sidebarAutoCollapsedRef = useRef(false);

  const [settingsOpen, setSettingsOpen] = useState(initialView === "settings");
  const [settingsCategory, setSettingsCategory] =
    useState<SettingsCategoryId>("general");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() =>
    settings.defaultLayout === "ide" ? "code" : "diffs",
  );
  const [bottomTab, setBottomTab] = useState<BottomTab>("pty");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [tasksDrawerOpen, setTasksDrawerOpen] = useState(false);
  const [onboardingOpen, setOnboardingOpen] = useState(false);

  // Workspace, Git, Sessions, Projects
  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  const [projects, setProjects] = useState<ProjectEntry[]>(() =>
    loadPersistedProjects(),
  );
  const [gitStatus, setGitStatus] = useState<GitStatusInfo>({
    isGitRepo: false,
    branch: null,
    ahead: 0,
    behind: 0,
    files: [],
  });
  const [fsTree, setFsTree] = useState<WorkspaceTreeNode[]>([]);
  const [sessions, setSessions] = useState<DesktopSessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>(initialSessionId);
  const activeSessionRef = useRef(activeSessionId);
  activeSessionRef.current = activeSessionId;

  const [timelineStore, setTimelineStore] = useState<TimelineStoreState>(() =>
    createEmptyTimelineStore(),
  );
  const timelineStoreRef = useRef(timelineStore);
  timelineStoreRef.current = timelineStore;

  // Composer & Turn State
  const [promptDraft, setPromptDraft] = useState("");
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [mode, setMode] = useState<ApprovalMode>("agent_auto");
  const [modelId, setModelId] = useState<string>(DEFAULT_MODELS[0]!);
  const [availableModels, setAvailableModels] = useState<string[]>([
    ...DEFAULT_MODELS,
  ]);
  const [effort, setEffort] = useState<EffortLevel>("medium");
  const [planMode, setPlanMode] = useState<PlanMode>("act");
  const [queueMode, setQueueMode] = useState<"followUp" | "steer">(
    settings.defaultQueueMode,
  );
  const [newThreadEnv, setNewThreadEnv] = useState<"local" | "worktree" | "cloud">(
    "local",
  );
  const [statusNote, setStatusNote] = useState<string | undefined>(undefined);
  const [contextTelemetry, setContextTelemetry] =
    useState<ContextTelemetry | null>(null);
  const [planStepsBySession, setPlanStepsBySession] = useState<
    Record<string, PlanStepItem[]>
  >({});
  const [slashCommands, setSlashCommands] = useState<SlashCommandEntry[]>([]);

  // Inspector State: Diffs, Files, Preview, Artifacts, Checkpoints
  const [diffs, setDiffs] = useState<ProposedDiffEntry[]>([]);
  const [activeDiffPath, setActiveDiffPath] = useState<string | undefined>(
    undefined,
  );
  const [editorTabs, setEditorTabs] = useState<OpenEditorTab[]>([]);
  const [activeEditorPath, setActiveEditorPath] = useState<string | undefined>(
    undefined,
  );
  const [canvases, setCanvases] = useState<CanvasSurfaceItem[]>([]);
  const [activeCanvasId, setActiveCanvasId] = useState<string | undefined>(
    undefined,
  );
  const [checkpoints, setCheckpoints] = useState<DesktopCheckpointRecord[]>([]);
  const [rewindScope, setRewindScope] = useState<RewindScope>(
    settings.defaultRewindScope,
  );
  const [canRedo, setCanRedo] = useState(false);
  const [previewEnabled, setPreviewEnabled] = useState(false);
  const [attachedTaskLog, setAttachedTaskLog] = useState<AttachedTaskLog | null>(
    null,
  );

  const [permissionQueue, setPermissionQueue] = useState<
    PendingPermissionPrompt[]
  >([]);
  const [installConfirmation, setInstallConfirmation] =
    useState<InstallDeepLinkConfirmation | null>(null);

  const [marketplaceCatalog, setMarketplaceCatalog] = useState<
    MarketplaceCatalogItem[]
  >([]);
  const [marketplaceRegistries, setMarketplaceRegistries] = useState<
    MarketplaceRegistryRecord[]
  >([]);
  const [registeredAgents, setRegisteredAgents] = useState<
    RegisteredAgentSummary[]
  >([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [cronJobs, setCronJobs] = useState<CronJobRecord[]>([]);
  const [globalTasks, setGlobalTasks] = useState<TaskRecord[]>([]);

  const {
    clientRef,
    daemonUrl,
    setDaemonUrl,
    daemonManaged,
    connectionState,
    cloudSpacesAvailable,
    connectToDaemon,
    refreshSessionTimeline,
    refreshWorkspaceData,
    refreshSettingsData,
    activeRoomSpaceId,
    roomAwareness,
    roomApprovals,
    joinSpaceRoom,
    resolveRoomApproval,
  } = useDaemonConnection({
    initialDaemonUrl,
    activeSessionRef,
    settingsRef,
    timelineStoreRef,
    savePersistedProjects,
    setSessions,
    setActiveSessionId,
    setTimelineStore,
    setCheckpoints,
    setWorkspaceDir,
    setGitStatus,
    setProjects,
    setFsTree,
    setMode,
    setModelId,
    setAvailableModels,
    setEffort,
    setPlanMode,
    setContextTelemetry,
    setPlanStepsBySession,
    setDiffs,
    setActiveDiffPath,
    setCanvases,
    setActiveCanvasId,
    setInspectorTab,
    setInspectorVisible,
    setPermissionQueue,
    setMarketplaceCatalog,
    setMarketplaceRegistries,
    setRegisteredAgents,
    setSkills,
    setMcpServers,
    setSpaces,
    setCronJobs,
    setGlobalTasks,
    setSlashCommands,
    setOnboardingOpen,
    pushToast,
  });

  daemonClientProxyRef.current = clientRef.current;

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId),
    [sessions, activeSessionId],
  );
  const activeTimeline = timelineStore.get(activeSessionId);
  const activeTurns = activeTimeline?.turns ?? [];
  const isRunning =
    activeTimeline?.status === "running" ||
    activeTimeline?.status === "needs_input";
  const hasAnyActiveTurn = useMemo(
    () =>
      isRunning ||
      Array.from(timelineStore.values()).some((tl) => tl.status === "running"),
    [isRunning, timelineStore],
  );

  const sessionStates = useMemo(() => {
    const out: Record<string, ThreadProgressState> = {};
    for (const [sid, tl] of timelineStore.entries()) {
      out[sid] =
        tl.status === "running"
          ? "running"
          : tl.status === "needs_input"
            ? "approval"
            : tl.status === "failed"
              ? "error"
              : tl.status === "done_recent"
                ? "unread_done"
                : "idle";
    }
    for (const perm of permissionQueue) {
      out[perm.sessionId] = "approval";
    }
    return out;
  }, [timelineStore, permissionQueue]);

  const allTasks = useMemo(() => {
    const map = new Map<string, TaskRecord>();
    for (const t of globalTasks) map.set(t.id, t);
    for (const tl of timelineStore.values()) {
      for (const t of tl.tasks) map.set(t.id, t);
    }
    return Array.from(map.values()).sort((a, b) => b.startedAt - a.startedAt);
  }, [globalTasks, timelineStore]);

  const runningTasksCount = useMemo(
    () => allTasks.filter((t) => t.status === "running").length,
    [allTasks],
  );

  const openInspector = useCallback(
    (tab?: InspectorTab) => {
      if (tab) setInspectorTab(tab);
      setInspectorVisible(true);
      if (breakpoint === "medium" && sidebarVisible) {
        sidebarAutoCollapsedRef.current = true;
        setSidebarVisible(false);
      }
    },
    [breakpoint, sidebarVisible],
  );

  const closeInspector = useCallback(() => {
    setInspectorVisible(false);
    setFocusReviewMode(false);
    if (sidebarAutoCollapsedRef.current && breakpoint === "medium") {
      sidebarAutoCollapsedRef.current = false;
      setSidebarVisible(true);
    }
  }, [breakpoint]);

  const toggleInspector = useCallback(() => {
    if (inspectorVisible) closeInspector();
    else openInspector();
  }, [inspectorVisible, closeInspector, openInspector]);

  const toggleFocusReview = useCallback(() => {
    if (focusReviewMode) {
      setFocusReviewMode(false);
      setSidebarVisible(breakpoint === "wide" || breakpoint === "medium");
    } else {
      setFocusReviewMode(true);
      setSidebarVisible(false);
      setInspectorTab("diffs");
      setInspectorVisible(true);
    }
  }, [focusReviewMode, breakpoint]);

  const clearPerSessionUiState = useCallback(() => {
    setDiffs([]);
    setActiveDiffPath(undefined);
    setCanvases([]);
    setActiveCanvasId(undefined);
    setCanRedo(false);
    setContextTelemetry(null);
  }, []);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      setActiveSessionId(sessionId);
      setSettingsOpen(false);
      clearPerSessionUiState();
      setTimelineStore((prev) => clearSessionDoneRecent(prev, sessionId));
      if (breakpoint === "compact" || breakpoint === "narrow") {
        setSidebarVisible(false);
      }
      const targetHasLiveRunning = (
        timelineStoreRef.current.get(sessionId)?.turns ?? []
      ).some((t) => t.status === "running");
      if (targetHasLiveRunning) {
        void clientRef.current
          ?.listCheckpoints(sessionId)
          .then((cpList) => {
            if (activeSessionRef.current === sessionId) {
              setCheckpoints(cpList);
            }
          })
          .catch(() => {});
      } else {
        void refreshSessionTimeline(sessionId);
      }
    },
    [breakpoint, clearPerSessionUiState, clientRef, refreshSessionTimeline],
  );

  const handleNewSession = useCallback(
    async (
      environment: "local" | "worktree" | "cloud" = "local",
      targetWorkspaceDir?: string,
      standalone = false,
    ) => {
      if (environment === "cloud" && !cloudSpacesAvailable) {
        pushToast("Cloud Spaces unavailable", {
          message: "Configure a cloud gateway to launch cloud threads.",
          tone: "warn",
        });
        return;
      }
      const client = clientRef.current;
      const ws = targetWorkspaceDir ?? workspaceDir ?? undefined;
      setSettingsOpen(false);
      if (!client) {
        setActiveSessionId(`local-${Date.now()}`);
        clearPerSessionUiState();
        setCheckpoints([]);
        return;
      }
      try {
        const created = await client.createSession({
          title: "New thread",
          workspaceDir: ws,
          metadata: {
            environment,
            ...(standalone ? { scope: "conversation" } : {}),
            ...(environment === "worktree" ? { worktree: true } : {}),
          },
        });
        setSessions((prev) => [created, ...prev]);
        setActiveSessionId(created.id);
        clearPerSessionUiState();
        setCheckpoints([]);
        setNewThreadEnv(environment);
        if (modelId && modelId !== "default") {
          void client.setModel(created.id, modelId).catch(() => {});
        }
      } catch (err) {
        pushToast("Failed to create thread", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [
      cloudSpacesAvailable,
      workspaceDir,
      modelId,
      pushToast,
      clearPerSessionUiState,
      clientRef,
    ],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      const client = clientRef.current;
      if (client) {
        try {
          await client.deleteSession(sessionId);
        } catch (err) {
          pushToast("Failed to delete conversation", {
            message: err instanceof Error ? err.message : String(err),
            tone: "danger",
          });
          return;
        }
      }
      setSessions((prev) => {
        const remaining = prev.filter((s) => s.id !== sessionId);
        if (activeSessionRef.current === sessionId) {
          const next = remaining[0];
          setActiveSessionId(next ? next.id : `local-${Date.now()}`);
          clearPerSessionUiState();
          setCheckpoints([]);
        }
        return remaining;
      });
      setTimelineStore((prev) => {
        if (!prev.has(sessionId)) return prev;
        const next = new Map(prev);
        next.delete(sessionId);
        return next;
      });
      setPermissionQueue((prev) =>
        prev.filter((p) => p.sessionId !== sessionId),
      );
    },
    [clearPerSessionUiState, clientRef, pushToast],
  );

  const handleSendPrompt = useCallback(
    async (
      overridePrompt?: string,
      overrideQueueMode?: "followUp" | "steer",
    ) => {
      const text = (overridePrompt ?? promptDraft).trim();
      if (!text) return;
      const client = clientRef.current;
      const effectiveMode = overrideQueueMode ?? queueMode;

      const attachmentPrefix =
        attachedFiles.length > 0
          ? `Attached files: ${attachedFiles.map((f) => `@${f}`).join(", ")}\n\n`
          : "";
      const fullInput = `${attachmentPrefix}${text}`;

      if (!overridePrompt) {
        setPromptDraft("");
        setAttachedFiles([]);
      }

      let sid = activeSessionRef.current;
      let targetSession = sessions.find((s) => s.id === sid);
      const summaryTitle = summarizePromptTitle(text);
      const resolvedEnv =
        newThreadEnv === "cloud" && !cloudSpacesAvailable
          ? "local"
          : newThreadEnv;
      if (!targetSession && client) {
        try {
          targetSession = await client.createSession({
            title: summaryTitle || text.slice(0, 60),
            workspaceDir: workspaceDir ?? undefined,
            metadata: {
              environment: resolvedEnv,
              ...(resolvedEnv === "worktree" ? { worktree: true } : {}),
            },
          });
          sid = targetSession.id;
          setSessions((prev) => [targetSession!, ...prev]);
          setActiveSessionId(sid);
          if (modelId && modelId !== "default") {
            void client.setModel(sid, modelId).catch(() => {});
          }
        } catch {
          // Proceed with current sid
        }
      } else if (
        targetSession &&
        summaryTitle &&
        (!targetSession.title?.trim() ||
          targetSession.title.trim() === "New thread")
      ) {
        setSessions((prev) =>
          prev.map((s) =>
            s.id === sid
              ? { ...s, title: summaryTitle, updatedAt: Date.now() }
              : s,
          ),
        );
      }

      const effectiveWorkspaceDir =
        targetSession?.workspaceDir || workspaceDir || undefined;

      setTimelineStore((prev) =>
        appendOptimisticUserPrompt(prev, sid, fullInput, {
          origin: isRunning && effectiveMode === "steer" ? "steer" : "prompt",
        }),
      );

      if (!client) return;
      try {
        await client.submitTurn(sid, fullInput, {
          mode: effectiveMode,
          workspaceDir: effectiveWorkspaceDir,
          autoCheckpoints: settingsRef.current.autoCheckpoints,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setTimelineStore((prev) =>
          abortActiveTurnInTimeline(
            prev,
            sid,
            /cancel|abort/i.test(msg) ? "interrupted" : "failed",
          ),
        );
        if (!/cancel|abort/i.test(msg)) {
          pushToast("Failed to send message", {
            message: msg,
            tone: "danger",
          });
        }
      }
    },
    [
      promptDraft,
      queueMode,
      attachedFiles,
      sessions,
      workspaceDir,
      newThreadEnv,
      cloudSpacesAvailable,
      modelId,
      isRunning,
      pushToast,
      clientRef,
      settingsRef,
    ],
  );

  const handleRunUserCommand = useCallback(
    async (command: string) => {
      const client = clientRef.current;
      if (!client) return;
      const sid = activeSessionRef.current;
      const startedAt = Date.now();
      try {
        setStatusNote(`Running !${command}…`);
        const res = await client.execUserCommand(sid, command);
        setStatusNote(undefined);
        const endedAt = Date.now();
        const combinedOutput = [
          res.stdout?.trimEnd(),
          res.stderr?.trimEnd() ? `[stderr]\n${res.stderr.trimEnd()}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        const previewLine =
          combinedOutput.split("\n")[0]?.slice(0, 120) ||
          (res.exitCode === 0
            ? "Command succeeded (no output)"
            : `Exited with code ${res.exitCode ?? 1}`);
        const shellTurnId = `shell-turn-${startedAt}-${Math.random().toString(36).slice(2, 6)}`;
        setTimelineStore((prev) => {
          const next = new Map(prev);
          const session = next.get(sid) ?? createEmptySessionTimeline(sid);
          const shellTurn: TurnView = {
            turnId: shellTurnId,
            sessionId: sid,
            status: res.exitCode === 0 ? "completed" : "failed",
            startedAt,
            endedAt,
            durationMs: res.durationMs ?? Math.max(1, endedAt - startedAt),
            stepCount: 1,
            items: [
              {
                id: `${shellTurnId}-user`,
                turnId: shellTurnId,
                ordinal: 0,
                stepIndex: 0,
                kind: "user_message",
                origin: "prompt",
                text: `!${command}`,
                status: "completed",
                startedAt,
                endedAt: startedAt,
              },
              {
                id: `${shellTurnId}-cmd`,
                turnId: shellTurnId,
                ordinal: 1,
                stepIndex: 0,
                kind: "tool_call",
                toolCallId: `${shellTurnId}-cmd`,
                toolName: "bash",
                toolKind: "exec",
                args: { command },
                output: combinedOutput || "(no output)",
                resultPreview: previewLine,
                ...(res.exitCode && res.exitCode !== 0
                  ? { error: `Exited with code ${res.exitCode}` }
                  : {}),
                durationMs: res.durationMs ?? Math.max(1, endedAt - startedAt),
                status: res.exitCode === 0 ? "completed" : "failed",
                startedAt,
                endedAt,
              },
            ],
          };
          next.set(sid, {
            ...session,
            turns: [...session.turns, shellTurn],
          });
          return next;
        });
        pushToast(`Ran !${command}`, {
          message: previewLine,
          tone: res.exitCode === 0 ? "success" : "warn",
        });
      } catch (err) {
        setStatusNote(undefined);
        pushToast("Shell command failed", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [clientRef, pushToast],
  );

  const handleCancelTurn = useCallback(async () => {
    const sid = activeSessionRef.current;
    try {
      const res = await clientRef.current?.cancelTurn(sid, "User stopped");
      if (!res || res.cancelled === false) {
        setTimelineStore((prev) =>
          abortActiveTurnInTimeline(prev, sid, "interrupted"),
        );
      }
    } catch {
      setTimelineStore((prev) =>
        abortActiveTurnInTimeline(prev, sid, "interrupted"),
      );
    }
  }, [clientRef]);

  const handleResolvePermission = useCallback(
    async (
      requestId: string,
      decision: PermissionDecision,
      scope?: string,
    ) => {
      setPermissionQueue((prev) =>
        prev.filter((p) => p.requestId !== requestId),
      );
      try {
        await clientRef.current?.respondPermission(requestId, decision, scope);
      } catch (err) {
        pushToast("Failed to submit approval", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [clientRef, pushToast],
  );

  const handleSaveFileEdit = useCallback(
    async (filePath: string, content: string): Promise<boolean> => {
      const client = clientRef.current;
      if (!client) return false;
      try {
        await client.writeFsFile(filePath, content, activeSessionRef.current);
        setDiffs((prev) =>
          prev.map((d) => (d.path === filePath ? { ...d, after: content } : d)),
        );
        void refreshWorkspaceData();
        pushToast("Saved file", { message: filePath, tone: "success" });
        return true;
      } catch (err) {
        pushToast("Failed to save file", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
        return false;
      }
    },
    [clientRef, pushToast, refreshWorkspaceData],
  );

  const handleResolveHunk = useCallback(
    async (
      filePath: string,
      hunkId: string,
      resolution: "accepted" | "rejected",
      comment?: string,
    ) => {
      const target = diffs.find((d) => d.path === filePath);
      if (!target) return;
      const updatedHunks = target.hunks.map((h) =>
        h.id === hunkId ? { ...h, status: resolution } : h,
      );
      const nextAfter = applyHunkResolutions(target.before, updatedHunks);
      setDiffs((prev) =>
        prev.map((d) =>
          d.path === filePath
            ? {
                ...d,
                hunks: updatedHunks,
                after: nextAfter,
                comments: comment
                  ? {
                      ...(d.comments ?? {}),
                      [hunkId]: [...(d.comments?.[hunkId] ?? []), comment],
                    }
                  : d.comments,
              }
            : d,
        ),
      );
      try {
        await clientRef.current?.applyDiffResolution({
          sessionId: activeSessionRef.current,
          path: filePath,
          before: target.before,
          hunks: updatedHunks,
          hunkId,
          resolution,
          comment,
        });
      } catch (err) {
        pushToast("Failed to apply diff resolution", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [clientRef, diffs, pushToast],
  );

  const handleRemoveProject = useCallback(
    async (projectPath: string) => {
      const toDelete = sessions.filter((s) => s.workspaceDir === projectPath);
      const projName =
        projectPath.split("/").filter(Boolean).pop() ?? projectPath;
      if (
        typeof window !== "undefined" &&
        typeof window.confirm === "function" &&
        !window.confirm(
          `Remove project "${projName}"${
            toDelete.length > 0
              ? ` and delete its ${toDelete.length} conversation${toDelete.length === 1 ? "" : "s"}`
              : ""
          }?`,
        )
      ) {
        return;
      }
      const client = clientRef.current;
      if (client) {
        await Promise.allSettled(
          toDelete.map((s) => client.deleteSession(s.id)),
        );
      }
      setProjects((prev) => {
        const next = prev.filter((p) => p.path !== projectPath);
        savePersistedProjects(next);
        if (workspaceDir === projectPath) {
          setWorkspaceDir(next[0]?.path ?? null);
        }
        return next;
      });
      if (toDelete.length > 0) {
        const deletedIds = new Set(toDelete.map((s) => s.id));
        setSessions((prev) => {
          const remaining = prev.filter((s) => !deletedIds.has(s.id));
          if (deletedIds.has(activeSessionRef.current)) {
            const next = remaining[0];
            setActiveSessionId(next ? next.id : `local-${Date.now()}`);
            clearPerSessionUiState();
            setCheckpoints([]);
          }
          return remaining;
        });
      }
      pushToast("Removed project", {
        message: projectPath.split("/").filter(Boolean).pop() ?? projectPath,
        tone: "neutral",
      });
    },
    [clearPerSessionUiState, clientRef, sessions, workspaceDir, pushToast],
  );

  const handleOpenFile = useCallback(
    async (filePath: string) => {
      const existing = editorTabs.find((t) => t.path === filePath);
      if (existing) {
        setActiveEditorPath(filePath);
        openInspector("code");
        return;
      }
      try {
        const file = await clientRef.current?.readFsFile(
          filePath,
          activeSessionRef.current,
        );
        if (!file) return;
        const tab: OpenEditorTab = {
          path: file.path,
          name: file.path.split("/").pop() ?? file.path,
          content: file.content,
          savedContent: file.content,
          language: file.language,
          binary: file.binary,
          dirty: false,
        };
        setEditorTabs((prev) => [...prev, tab]);
        setActiveEditorPath(tab.path);
        openInspector("code");
      } catch (err) {
        pushToast("Unable to open file", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [clientRef, editorTabs, openInspector, pushToast],
  );

  const handleRewind = useCallback(
    async (checkpointId: string, scopeOverride?: RewindScope) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const res = await client.rewindCheckpoint(
          activeSessionRef.current,
          checkpointId,
          scopeOverride ?? rewindScope,
        );
        setCanRedo(Boolean(res.canRedo));
        await Promise.all([
          refreshSessionTimeline(activeSessionRef.current),
          refreshWorkspaceData(),
        ]);
        pushToast("Rewound to checkpoint", { tone: "success" });
      } catch (err) {
        pushToast("Rewind failed", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [clientRef, rewindScope, refreshSessionTimeline, refreshWorkspaceData, pushToast],
  );

  const handleRedo = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    try {
      const res = await client.redoCheckpoint(
        activeSessionRef.current,
        rewindScope,
      );
      setCanRedo(Boolean(res.canRedo));
      await Promise.all([
        refreshSessionTimeline(activeSessionRef.current),
        refreshWorkspaceData(),
      ]);
      pushToast("Restored forward checkpoint", { tone: "success" });
    } catch (err) {
      pushToast("Redo failed", {
        message: err instanceof Error ? err.message : String(err),
        tone: "danger",
      });
    }
  }, [clientRef, rewindScope, refreshSessionTimeline, refreshWorkspaceData, pushToast]);

  const handleForkFromCheckpoint = useCallback(
    async (checkpointId: string) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const forked = await client.forkCheckpoint(
          activeSessionRef.current,
          checkpointId,
        );
        if (forked.session) {
          setSessions((prev) => [forked.session, ...prev]);
          setActiveSessionId(forked.session.id);
          clearPerSessionUiState();
          await refreshSessionTimeline(forked.session.id);
          pushToast("Forked new thread from checkpoint", {
            message: forked.session.title ?? forked.session.id,
            tone: "success",
          });
        }
      } catch (err) {
        pushToast("Fork failed", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [clearPerSessionUiState, clientRef, refreshSessionTimeline, pushToast],
  );

  const handlePickWorkspace = useCallback(async () => {
    const dir = await pickWorkspaceDirectory();
    if (!dir) return;
    try {
      const info = await clientRef.current?.setWorkspace(dir);
      if (info) {
        setWorkspaceDir(info.workspaceDir);
        setGitStatus(info.git);
        await refreshWorkspaceData();
        pushToast("Workspace switched", { message: info.workspaceDir });
      }
    } catch (err) {
      pushToast("Failed to switch workspace", {
        message: err instanceof Error ? err.message : String(err),
        tone: "danger",
      });
    }
  }, [clientRef, pushToast, refreshWorkspaceData]);

  const handleOpenSidecar = useCallback(
    (uri: string) => {
      if (uri.startsWith("https://") || uri.startsWith("http://")) {
        void getElectronDesktopBridge()?.openExternal?.(uri);
        return;
      }
      if (uri.startsWith("sidecar://")) {
        const cleaned = uri.slice("sidecar://".length);
        if (cleaned.startsWith("http://") || cleaned.startsWith("https://")) {
          setPreviewEnabled(true);
          openInspector("preview");
          return;
        }
        if (cleaned && !cleaned.includes("..")) {
          void handleOpenFile(cleaned);
          return;
        }
      }
      pushToast("Opened sidecar resource", { message: uri, tone: "neutral" });
    },
    [handleOpenFile, openInspector, pushToast],
  );

  const [openInspectorTabs, setOpenInspectorTabs] = useState<InspectorTabItem[]>([]);
  const [activeInspectorTabId, setActiveInspectorTabId] = useState<string | null>(
    null,
  );
  const [inspectedSubagentMeta, setInspectedSubagentMeta] = useState<{
    childSessionId: string;
    role: string;
    prompt?: string;
    loading?: boolean;
  } | null>(null);

  const openInspectorTab = useCallback(
    (tab: InspectorTabItem) => {
      setOpenInspectorTabs((prev) =>
        prev.some((t) => t.id === tab.id)
          ? prev.map((t) => (t.id === tab.id ? { ...t, ...tab } : t))
          : [...prev, tab],
      );
      setActiveInspectorTabId(tab.id);
      openInspector(tab.kind);
    },
    [openInspector],
  );

  const handleSelectInspectorTabItem = useCallback(
    (tabId: string) => {
      const target = openInspectorTabs.find((t) => t.id === tabId);
      if (!target) return;
      setActiveInspectorTabId(target.id);
      setInspectorTab(target.kind);
      if (target.kind === "code" && target.filePath) {
        setActiveEditorPath(target.filePath);
      } else if (target.kind === "canvas" && target.canvasId) {
        setActiveCanvasId(target.canvasId);
      } else if (target.kind === "subagent" && target.subagent) {
        setInspectedSubagentMeta(target.subagent);
      }
    },
    [openInspectorTabs],
  );

  const handleCloseInspectorTabItem = useCallback(
    (tabId: string) => {
      setOpenInspectorTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        if (idx < 0) return prev;
        const next = prev.filter((t) => t.id !== tabId);
        if (activeInspectorTabId === tabId) {
          const fallback = next[Math.min(idx, next.length - 1)] ?? null;
          if (fallback) {
            setActiveInspectorTabId(fallback.id);
            setInspectorTab(fallback.kind);
            if (fallback.kind === "code" && fallback.filePath) {
              setActiveEditorPath(fallback.filePath);
            } else if (fallback.kind === "canvas" && fallback.canvasId) {
              setActiveCanvasId(fallback.canvasId);
            } else if (fallback.kind === "subagent" && fallback.subagent) {
              setInspectedSubagentMeta(fallback.subagent);
            }
          } else {
            setActiveInspectorTabId(null);
            setInspectorVisible(false);
          }
        }
        return next;
      });
    },
    [activeInspectorTabId],
  );

  const handleLoadSubagentTurns = useCallback(
    async (childSessionId: string) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const hydrated = await client.getSessionTurns(childSessionId);
        if (hydrated.turns && hydrated.turns.length > 0) {
          setTimelineStore((prev) =>
            hydrateSessionTurns(prev, childSessionId, hydrated.turns!),
          );
        }
      } catch {
        // Child session may not have persisted turns yet
      }
    },
    [clientRef],
  );

  const handleInspectSubagent = useCallback(
    (childSessionId: string, role: string, prompt?: string) => {
      const existing = timelineStore.get(childSessionId)?.turns ?? [];
      const meta = {
        childSessionId,
        role,
        prompt,
        loading: existing.length === 0,
      };
      setInspectedSubagentMeta(meta);
      openInspectorTab({
        id: `subagent:${childSessionId}`,
        kind: "subagent",
        title: role,
        subagent: meta,
      });
      if (existing.length === 0) {
        void handleLoadSubagentTurns(childSessionId).finally(() => {
          setInspectedSubagentMeta((curr) =>
            curr && curr.childSessionId === childSessionId
              ? { ...curr, loading: false }
              : curr,
          );
        });
      }
    },
    [timelineStore, openInspectorTab, handleLoadSubagentTurns],
  );

  const inspectedSubagent = useMemo(() => {
    if (!inspectedSubagentMeta) return null;
    return {
      ...inspectedSubagentMeta,
      turns: timelineStore.get(inspectedSubagentMeta.childSessionId)?.turns ?? [],
    };
  }, [inspectedSubagentMeta, timelineStore]);

  useWorkbenchShortcuts({
    keybindings,
    isMac,
    isRunning,
    hasAnyActiveTurn,
    confirmBeforeExit: settings.confirmBeforeExit,
    planMode,
    mode,
    activeEditorPath,
    activeInspectorTabId,
    onTogglePalette: () => setPaletteOpen((v) => !v),
    onNewThread: () => void handleNewSession("local"),
    onPickWorkspace: () => void handlePickWorkspace(),
    onSaveActiveFile: () => {
      if (!activeEditorPath) return;
      const tab = editorTabs.find((t) => t.path === activeEditorPath);
      if (!tab) return;
      void handleSaveFileEdit(activeEditorPath, tab.content).then((ok) => {
        if (ok) {
          setEditorTabs((prev) =>
            prev.map((t) =>
              t.path === activeEditorPath
                ? { ...t, savedContent: tab.content, dirty: false }
                : t,
            ),
          );
        }
      });
    },
    onCloseActiveTab: () => {
      if (activeInspectorTabId) {
        handleCloseInspectorTabItem(activeInspectorTabId);
      } else if (activeEditorPath) {
        setEditorTabs((prev) => prev.filter((t) => t.path !== activeEditorPath));
        setActiveEditorPath(undefined);
      }
    },
    onToggleSidebar: () => setSidebarVisible((v) => !v),
    onToggleTerminal: () => setBottomVisible((v) => !v),
    onSetBottomVisible: setBottomVisible,
    onToggleInspector: toggleInspector,
    onOpenInspector: openInspector,
    onCloseInspector: closeInspector,
    onEnablePreview: () => setPreviewEnabled(true),
    onToggleFocusReview: toggleFocusReview,
    onResetFocusReview: () => setFocusReviewMode(false),
    onOpenSettings: (cat) => {
      if (cat) setSettingsCategory(cat);
      setSettingsOpen(true);
    },
    onCloseSettings: () => setSettingsOpen(false),
    onToggleSettings: () => setSettingsOpen((v) => !v),
    onCancelTurn: () => void handleCancelTurn(),
    onCycleAccessMode: () => {
      if (planMode === "plan") {
        setPlanMode("act");
        setMode("agent_auto");
        void clientRef.current?.setPlanMode("act", activeSessionRef.current);
        void clientRef.current?.setMode(activeSessionRef.current, "agent_auto");
      } else if (mode !== "full_auto") {
        setMode("full_auto");
        void clientRef.current?.setMode(activeSessionRef.current, "full_auto");
      } else {
        setPlanMode("plan");
        setMode("manual");
        void clientRef.current?.setPlanMode("plan", activeSessionRef.current);
        void clientRef.current?.setMode(activeSessionRef.current, "manual");
      }
    },
    onSelectSession: handleSelectSession,
    onOpenFile: (p) => void handleOpenFile(p),
    onAttachFile: (p) =>
      setAttachedFiles((prev) => (prev.includes(p) ? prev : [...prev, p])),
    onInstallRequest: setInstallConfirmation,
    onRefreshWorkspace: () => void refreshWorkspaceData(),
  });

  const backgroundPermission = useMemo(
    () =>
      permissionQueue.find(
        (p) =>
          p.sessionId !== activeSessionId &&
          extractParentSessionId(p.sessionId) !== activeSessionId,
      ) ?? null,
    [permissionQueue, activeSessionId],
  );
  const activeApproval = useMemo(
    () =>
      permissionQueue.find(
        (p) =>
          p.sessionId === activeSessionId ||
          extractParentSessionId(p.sessionId) === activeSessionId,
      ) ?? null,
    [permissionQueue, activeSessionId],
  );

  const diffTotals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const d of diffs) {
      for (const h of d.hunks) {
        for (const line of h.lines) {
          if (line.startsWith("+")) additions += 1;
          else if (line.startsWith("-")) deletions += 1;
        }
      }
    }
    return { additions, deletions };
  }, [diffs]);

  const overviewSubagents = useMemo<OverviewSubagentEntry[]>(() => {
    const map = new Map<string, OverviewSubagentEntry>();
    for (const t of activeTurns) {
      for (const item of t.items) {
        if (item.kind === "subagent") {
          map.set(item.childSessionId, {
            childSessionId: item.childSessionId,
            role: item.role,
            prompt: item.prompt,
            status: item.status,
          });
        }
      }
    }
    for (const task of globalTasks) {
      if (task.kind === "subagent") {
        const sid = task.outputPath?.startsWith("subagent://")
          ? task.outputPath.slice("subagent://".length)
          : task.sessionId;
        const belongsToActiveSession =
          task.sessionId === activeSessionId ||
          (sid ? sid.startsWith(`subagent:${activeSessionId}:`) : false);
        if (belongsToActiveSession && sid && !map.has(sid)) {
          map.set(sid, {
            childSessionId: sid,
            role: task.title.replace(/^subagent:/, "") || task.id,
            status: task.status,
          });
        }
      }
    }
    return Array.from(map.values());
  }, [activeSessionId, activeTurns, globalTasks]);

  const overviewBackgroundTasks = useMemo(
    () => globalTasks.filter((t) => t.kind !== "subagent"),
    [globalTasks],
  );

  const overviewArtifacts = useMemo<OverviewArtifactEntry[]>(() => {
    const list: OverviewArtifactEntry[] = canvases.map((c) => ({
      id: `canvas:${c.canvasId}`,
      title: c.title || c.canvasId,
      kind: "canvas",
      canvasId: c.canvasId,
    }));
    const docsRoot = fsTree.find(
      (n) => n.type === "dir" && n.name.toLowerCase() === "docs",
    );
    const collectDocs = (nodes: typeof fsTree) => {
      for (const n of nodes) {
        if (n.type === "file" && n.name.endsWith(".md")) {
          list.push({
            id: `file:${n.path}`,
            title: n.name.replace(/\.md$/i, "").replace(/[-_]+/g, " "),
            kind: "file",
            filePath: n.path,
          });
        } else if (n.children) {
          collectDocs(n.children);
        }
        if (list.length >= 20) break;
      }
    };
    if (docsRoot?.children) collectDocs(docsRoot.children);
    return list;
  }, [canvases, fsTree]);

  return (
    <WorkbenchLayout
      settings={settings}
      isMac={isMac}
      breakpoint={breakpoint}
      daemonUrl={daemonUrl}
      daemonManaged={daemonManaged}
      connectionState={connectionState}
      cloudSpacesAvailable={cloudSpacesAvailable}
      clientRef={clientRef}
      sidebarVisible={sidebarVisible}
      setSidebarVisible={setSidebarVisible}
      inspectorVisible={inspectorVisible}
      setInspectorVisible={setInspectorVisible}
      liveInspectorWidth={liveInspectorWidth}
      setLiveInspectorWidth={setLiveInspectorWidth}
      bottomVisible={bottomVisible}
      setBottomVisible={setBottomVisible}
      focusReviewMode={focusReviewMode}
      setFocusReviewMode={setFocusReviewMode}
      settingsOpen={settingsOpen}
      setSettingsOpen={setSettingsOpen}
      settingsCategory={settingsCategory}
      setSettingsCategory={setSettingsCategory}
      inspectorTab={inspectorTab}
      setInspectorTab={setInspectorTab}
      bottomTab={bottomTab}
      setBottomTab={setBottomTab}
      paletteOpen={paletteOpen}
      setPaletteOpen={setPaletteOpen}
      tasksDrawerOpen={tasksDrawerOpen}
      setTasksDrawerOpen={setTasksDrawerOpen}
      onboardingOpen={onboardingOpen}
      setOnboardingOpen={setOnboardingOpen}
      workspaceDir={workspaceDir}
      projects={projects}
      gitStatus={gitStatus}
      fsTree={fsTree}
      sessions={sessions}
      activeSession={activeSession}
      activeSessionId={activeSessionId}
      activeSessionRef={activeSessionRef}
      sessionStates={sessionStates}
      timelineStore={timelineStore}
      activeTurns={activeTurns}
      isRunning={isRunning}
      promptDraft={promptDraft}
      setPromptDraft={setPromptDraft}
      attachedFiles={attachedFiles}
      setAttachedFiles={setAttachedFiles}
      mode={mode}
      approvalModes={APPROVAL_MODES}
      setMode={setMode}
      modelId={modelId}
      setModelId={setModelId}
      availableModels={availableModels}
      effort={effort}
      setEffort={setEffort}
      planMode={planMode}
      setPlanMode={setPlanMode}
      queueMode={queueMode}
      setQueueMode={setQueueMode}
      newThreadEnv={newThreadEnv}
      setNewThreadEnv={setNewThreadEnv}
      statusNote={statusNote}
      setStatusNote={setStatusNote}
      contextTelemetry={contextTelemetry}
      planStepsBySession={planStepsBySession}
      slashCommands={slashCommands}
      diffs={diffs}
      activeDiffPath={activeDiffPath}
      setActiveDiffPath={setActiveDiffPath}
      editorTabs={editorTabs}
      setEditorTabs={setEditorTabs}
      activeEditorPath={activeEditorPath}
      setActiveEditorPath={setActiveEditorPath}
      canvases={canvases}
      activeCanvasId={activeCanvasId}
      setActiveCanvasId={setActiveCanvasId}
      checkpoints={checkpoints}
      setCheckpoints={setCheckpoints}
      rewindScope={rewindScope}
      setRewindScope={setRewindScope}
      canRedo={canRedo}
      previewEnabled={previewEnabled}
      setPreviewEnabled={setPreviewEnabled}
      attachedTaskLog={attachedTaskLog}
      setAttachedTaskLog={setAttachedTaskLog}
      openInspectorTabs={openInspectorTabs}
      activeInspectorTabId={activeInspectorTabId}
      openInspectorTab={openInspectorTab}
      handleSelectInspectorTabItem={handleSelectInspectorTabItem}
      handleCloseInspectorTabItem={handleCloseInspectorTabItem}
      inspectedSubagent={inspectedSubagent}
      handleLoadSubagentTurns={handleLoadSubagentTurns}
      handleInspectSubagent={handleInspectSubagent}
      backgroundPermission={backgroundPermission}
      activeApproval={activeApproval}
      installConfirmation={installConfirmation}
      setInstallConfirmation={setInstallConfirmation}
      marketplaceCatalog={marketplaceCatalog}
      marketplaceRegistries={marketplaceRegistries}
      registeredAgents={registeredAgents}
      skills={skills}
      mcpServers={mcpServers}
      spaces={spaces}
      cronJobs={cronJobs}
      allTasks={allTasks}
      runningTasksCount={runningTasksCount}
      setGlobalTasks={setGlobalTasks}
      daemonLogs={daemonLogs}
      providerSecrets={providerSecrets}
      setProviderSecrets={setProviderSecrets}
      keychainAvailable={keychainAvailable}
      globalShortcut={globalShortcut}
      setGlobalShortcut={setGlobalShortcut}
      keybindings={keybindings}
      keybindingConflicts={keybindingConflicts}
      invalidKeybindings={invalidKeybindings}
      activeRoomSpaceId={activeRoomSpaceId}
      roomAwareness={roomAwareness}
      roomApprovals={roomApprovals}
      onJoinSpaceRoom={joinSpaceRoom}
      onResolveRoomApproval={resolveRoomApproval}
      toasts={toasts}
      pushToast={pushToast}
      dismissToast={dismissToast}
      updateSettings={updateSettings}
      resetSettings={resetSettings}
      openInspector={openInspector}
      closeInspector={closeInspector}
      toggleInspector={toggleInspector}
      toggleFocusReview={toggleFocusReview}
      connectToDaemon={connectToDaemon}
      setDaemonUrl={setDaemonUrl}
      refreshWorkspaceData={refreshWorkspaceData}
      refreshSettingsData={refreshSettingsData}
      setTimelineStore={setTimelineStore}
      setSessions={setSessions}
      setActiveSessionId={setActiveSessionId}
      handleSelectSession={handleSelectSession}
      handleNewSession={handleNewSession}
      handleDeleteSession={handleDeleteSession}
      handleSendPrompt={handleSendPrompt}
      handleRunUserCommand={handleRunUserCommand}
      handleCancelTurn={handleCancelTurn}
      handleResolvePermission={handleResolvePermission}
      handleSaveFileEdit={handleSaveFileEdit}
      handleResolveHunk={handleResolveHunk}
      handleRemoveProject={handleRemoveProject}
      handleOpenFile={handleOpenFile}
      handleRewind={handleRewind}
      handleRedo={handleRedo}
      handleForkFromCheckpoint={handleForkFromCheckpoint}
      handlePickWorkspace={handlePickWorkspace}
      handleOpenSidecar={handleOpenSidecar}
      diffTotals={diffTotals}
      overviewSubagents={overviewSubagents}
      overviewBackgroundTasks={overviewBackgroundTasks}
      overviewArtifacts={overviewArtifacts}
    />
  );
}
