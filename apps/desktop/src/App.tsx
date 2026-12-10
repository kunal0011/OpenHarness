import React, { useCallback, useEffect, useRef, useState } from "react";
import { Allotment } from "allotment";
import {
  DEFAULT_LOCAL_DAEMON_URL,
  DaemonClient,
  type ConnectionState,
} from "./lib/daemon-client";
import {
  fetchDesktopDaemonConnection,
  fetchDesktopWindowInfo,
  getElectronDesktopBridge,
  listenDesktopDeepLinks,
  listenDesktopMenuCommands,
  pickWorkspaceDirectory,
} from "./lib/desktop-bridge";
import type {
  ActivityView,
  ApprovalMode,
  BottomTab,
  CanvasSurfaceItem,
  ChatMessageItem,
  ContextTelemetry,
  CronJobRecord,
  DaemonLogRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  EffortLevel,
  GitStatusInfo,
  HarnessEvent,
  InspectorTab,
  InstallDeepLinkConfirmation,
  LayoutPreset,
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
  ProviderSecretStatus,
  RegisteredAgentSummary,
  RewindScope,
  SkillSummary,
  SpaceSummary,
  SubagentInboxItem,
  TerminalLogEntry,
  ThreadProgressState,
  WorkspaceTreeNode,
} from "./lib/types";
import { TitleBar } from "./components/TitleBar";
import { ActivityBar } from "./components/ActivityBar";
import { Sidebar, type SessionEnvironment } from "./components/Sidebar";
import { AgentInboxView } from "./components/AgentInboxView";
import { FileExplorer } from "./components/FileExplorer";
import { GitPanel } from "./components/GitPanel";
import { MarketplaceView } from "./components/MarketplaceView";
import { SpacesView } from "./components/SpacesView";
import { AutomationsView } from "./components/AutomationsView";
import { SettingsView } from "./components/SettingsView";
import { AgentChatPane } from "./components/AgentChatPane";
import { MonacoCodeEditor } from "./components/MonacoCodeEditor";
import { RightCodePane } from "./components/RightCodePane";
import { XtermTerminal } from "./components/XtermTerminal";
import { BrowserPreviewPane } from "./components/BrowserPreviewPane";
import { DiffViewer, applyHunkResolutions } from "./components/DiffViewer";
import { CanvasHost } from "./components/CanvasHost";
import { RewindDrawer } from "./components/RewindDrawer";
import { ApprovalModal } from "./components/ApprovalModal";
import { CommandPalette } from "./components/CommandPalette";
import { StatusBar } from "./components/StatusBar";
import {
  DEFAULT_WORKBENCH_SETTINGS,
  applyAppearanceSettings,
  loadWorkbenchSettings,
  saveWorkbenchSettings,
  type SettingsCategoryId,
  type WorkbenchSettings,
} from "./lib/settings-store";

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

const DEFAULT_MODELS: readonly string[] = [
  "anthropic/claude-sonnet-4-6",
  "anthropic/claude-opus-4-6",
  "openai/gpt-5",
  "google/gemini-2.5-pro",
  "openai-compatible/ollama",
];

function mergeAvailableModels(
  activeModelId: string | undefined,
  discoveredIds: readonly string[] = [],
  existingIds: readonly string[] = DEFAULT_MODELS,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined) => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  push(activeModelId);
  for (const id of discoveredIds) {
    if (id.startsWith("ollama/")) push(id);
  }
  for (const id of discoveredIds) {
    push(id);
  }
  for (const id of existingIds) {
    push(id);
  }
  for (const id of DEFAULT_MODELS) {
    push(id);
  }
  return ordered;
}

const PROJECTS_STORAGE_KEY = "harness.desktop.projects.v1";

function loadPersistedProjects(): ProjectEntry[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(PROJECTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ProjectEntry =>
        p &&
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
    // Ignore storage restriction
  }
}

function folderBasename(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || dirPath;
}

export function App({
  initialDaemonUrl = DEFAULT_LOCAL_DAEMON_URL,
  initialSessionId = "desktop-default",
  initialView,
}: AppProps): React.JSX.Element {
  const clientRef = useRef<DaemonClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new DaemonClient({ baseUrl: initialDaemonUrl });
  }

  const hashState = (() => {
    if (typeof window === "undefined") {
      return { view: undefined, cat: undefined, inspTab: undefined, theme: undefined, accent: undefined, emptyWelcome: false };
    }
    const raw = window.location.hash.replace(/^#/, "");
    if (raw === "settings-models") {
      return {
        view: "settings" as ActivityView,
        cat: "models" as SettingsCategoryId,
        inspTab: undefined,
        theme: undefined,
        accent: undefined,
        emptyWelcome: false,
      };
    }
    if (raw === "preview") {
      return {
        view: "agent" as ActivityView,
        cat: undefined,
        inspTab: "preview" as InspectorTab,
        theme: undefined,
        accent: undefined,
        emptyWelcome: false,
      };
    }
    if (raw === "code-right") {
      return {
        view: "agent" as ActivityView,
        cat: undefined,
        inspTab: "code" as InspectorTab,
        theme: "midnight" as const,
        accent: "teal" as const,
        emptyWelcome: false,
      };
    }
    if (raw === "welcome-dark") {
      return {
        view: "agent" as ActivityView,
        cat: undefined,
        inspTab: "diffs" as InspectorTab,
        theme: "midnight" as const,
        accent: "teal" as const,
        emptyWelcome: true,
      };
    }
    if (raw === "welcome-daylight") {
      return {
        view: "agent" as ActivityView,
        cat: undefined,
        inspTab: "diffs" as InspectorTab,
        theme: "daylight" as const,
        accent: "teal" as const,
        emptyWelcome: true,
      };
    }
    if (raw === "daylight") {
      return {
        view: "agent" as ActivityView,
        cat: undefined,
        inspTab: "diffs" as InspectorTab,
        theme: "daylight" as const,
        accent: "teal" as const,
        emptyWelcome: false,
      };
    }
    if (raw === "flagship") {
      return {
        view: "agent" as ActivityView,
        cat: undefined,
        inspTab: "diffs" as InspectorTab,
        theme: "midnight" as const,
        accent: "teal" as const,
        emptyWelcome: false,
      };
    }
    if (
      raw === "settings" ||
      raw === "inbox" ||
      raw === "explorer" ||
      raw === "git" ||
      raw === "marketplace" ||
      raw === "spaces" ||
      raw === "automations"
    ) {
      return { view: raw as ActivityView, cat: undefined, inspTab: undefined, theme: undefined, accent: undefined, emptyWelcome: false };
    }
    return { view: undefined, cat: undefined, inspTab: undefined, theme: undefined, accent: undefined, emptyWelcome: false };
  })();

  const [settings, setSettings] = useState<WorkbenchSettings>(() => {
    const loaded = loadWorkbenchSettings();
    return {
      ...loaded,
      ...(hashState.theme ? { theme: hashState.theme } : {}),
      ...(hashState.accent ? { accent: hashState.accent } : {}),
    };
  });

  const [settingsCategory, setSettingsCategory] = useState<SettingsCategoryId>(
    hashState.cat ?? "appearance",
  );
  const resolvedInitialView: ActivityView =
    initialView ?? hashState.view ?? "agent";

  const [isMac, setIsMac] = useState(true);
  const [daemonUrl, setDaemonUrl] = useState(initialDaemonUrl);
  const [daemonToken, setDaemonToken] = useState<string | undefined>(undefined);
  const [daemonManaged, setDaemonManaged] = useState(false);
  const [bridgeResolved, setBridgeResolved] = useState(false);
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("disconnected");

  const [activityView, setActivityView] = useState<ActivityView>(
    resolvedInitialView,
  );
  const lastNonSettingsViewRef = useRef<ActivityView>(
    resolvedInitialView === "settings" ? "agent" : resolvedInitialView,
  );
  const [layoutPreset, setLayoutPreset] = useState<LayoutPreset>(
    settings.defaultLayout,
  );
  const [sidebarVisible, setSidebarVisible] = useState(true);
  const [bottomVisible, setBottomVisible] = useState(true);
  const [inspectorVisible, setInspectorVisible] = useState(
    Boolean(hashState.inspTab) || settings.defaultLayout === "review",
  );
  const [inspectorTab, setInspectorTab] = useState<AuxTab>(
    hashState.inspTab ?? "diffs",
  );
  const [bottomTab, setBottomTab] = useState<BottomTab>("pty");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [providerSecrets, setProviderSecrets] = useState<ProviderSecretStatus[]>(
    [],
  );
  const [keychainAvailable, setKeychainAvailable] = useState(false);
  const [globalShortcut, setGlobalShortcut] = useState(
    "CommandOrControl+Shift+Space",
  );

  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  const [fsTree, setFsTree] = useState<WorkspaceTreeNode[]>([]);
  const [fsLoading, setFsLoading] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatusInfo>({
    isGitRepo: false,
    branch: null,
    ahead: 0,
    behind: 0,
    files: [],
  });
  const [openTabs, setOpenTabs] = useState<OpenEditorTab[]>([]);
  const [activeEditorPath, setActiveEditorPath] = useState<string | undefined>();
  const [cursorPos, setCursorPos] = useState<{ line: number; column: number }>({
    line: 1,
    column: 1,
  });

  const [sessions, setSessions] = useState<DesktopSessionRecord[]>([
    {
      id: initialSessionId,
      title: "Default Workspace",
      channel: "web",
      workspaceDir: null,
      headEntryId: null,
      createdAt: 0,
      updatedAt: 0,
      metadata: { environment: "local" },
    },
  ]);
  const [projects, setProjects] = useState<ProjectEntry[]>(() =>
    loadPersistedProjects(),
  );
  const [sessionStates, setSessionStates] = useState<
    Record<string, ThreadProgressState>
  >({});
  const [planSteps, setPlanSteps] = useState<PlanStepItem[]>([]);
  const [effort, setEffort] = useState<EffortLevel>("medium");
  const [planMode, setPlanMode] = useState<PlanMode>("act");
  const [contextTelemetry, setContextTelemetry] =
    useState<ContextTelemetry | null>(null);
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const layoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSessionRef = useRef(initialSessionId);
  const [activeSessionId, setActiveSessionId] = useState(initialSessionId);
  activeSessionRef.current = activeSessionId;
  const sessionLoadSeqRef = useRef(0);
  const checkpointLoadSeqRef = useRef(0);
  const lastTurnFailedAtRef = useRef<Record<string, number>>({});
  const [mode, setMode] = useState<ApprovalMode>("manual");
  const [modelId, setModelId] = useState<string>("anthropic/claude-sonnet-4-6");
  const [availableModels, setAvailableModels] = useState<string[]>([
    ...DEFAULT_MODELS,
  ]);
  const [queueMode, setQueueMode] = useState<"followUp" | "steer">(
    settings.defaultQueueMode,
  );
  const [rewindScope, setRewindScope] = useState<RewindScope>(
    settings.defaultRewindScope,
  );

  const updateSettings = useCallback((patch: Partial<WorkbenchSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      saveWorkbenchSettings(next);
      applyAppearanceSettings(next);
      if (patch.defaultQueueMode) {
        setQueueMode(patch.defaultQueueMode);
      }
      if (patch.defaultRewindScope) {
        setRewindScope(patch.defaultRewindScope);
      }
      if (patch.defaultLayout) {
        setLayoutPreset(patch.defaultLayout);
      }
      return next;
    });
  }, []);

  const resetSettings = useCallback(() => {
    const next = { ...DEFAULT_WORKBENCH_SETTINGS };
    setSettings(next);
    saveWorkbenchSettings(next);
    applyAppearanceSettings(next);
    setQueueMode(next.defaultQueueMode);
    setRewindScope(next.defaultRewindScope);
  }, []);

  useEffect(() => {
    applyAppearanceSettings(settings);
    const bridge = getElectronDesktopBridge();
    void bridge?.setNativeTheme?.(
      settings.theme === "daylight" ? "light" : "dark",
    );
  }, [settings]);

  const notificationsEnabledRef = useRef(settings.enableNotifications);
  notificationsEnabledRef.current = settings.enableNotifications;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const sessionStatesRef = useRef(sessionStates);
  sessionStatesRef.current = sessionStates;

  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [promptDraft, setPromptDraft] = useState("");
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [diffs, setDiffs] = useState<ProposedDiffEntry[]>([]);
  const [canvases, setCanvases] = useState<CanvasSurfaceItem[]>([]);
  const [activeCanvasId, setActiveCanvasId] = useState<string | undefined>();
  const [terminalEntries, setTerminalEntries] = useState<TerminalLogEntry[]>([]);
  const [daemonLogs, setDaemonLogs] = useState<DaemonLogRecord[]>([]);
  const [checkpoints, setCheckpoints] = useState<DesktopCheckpointRecord[]>([]);
  const [canRedo, setCanRedo] = useState(false);
  const [subagents, setSubagents] = useState<SubagentInboxItem[]>([]);
  const [pendingPermission, setPendingPermission] =
    useState<PendingPermissionPrompt | null>(null);
  const [installConfirm, setInstallConfirm] =
    useState<InstallDeepLinkConfirmation | null>(null);
  const [statusNote, setStatusNote] = useState<string>("");

  const [catalog, setCatalog] = useState<MarketplaceCatalogItem[]>([]);
  const [registries, setRegistries] = useState<MarketplaceRegistryRecord[]>([]);
  const [registeredAgents, setRegisteredAgents] = useState<
    RegisteredAgentSummary[]
  >([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [spaces, setSpaces] = useState<SpaceSummary[]>([]);
  const [cronJobs, setCronJobs] = useState<CronJobRecord[]>([]);

  const ensureProjectEntry = useCallback((dirPath: string) => {
    const clean = dirPath.replace(/[\\/]+$/, "");
    if (!clean) return;
    setProjects((prev) => {
      if (prev.some((p) => p.path === clean)) return prev;
      const next = [
        { path: clean, name: folderBasename(clean), addedAt: Date.now() },
        ...prev,
      ];
      savePersistedProjects(next);
      return next;
    });
  }, []);

  const refreshWorkspaceData = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    setFsLoading(true);
    try {
      const [wsInfo, tree] = await Promise.all([
        client.getWorkspace().catch(() => null),
        client.listFsTree(".", 3).catch(() => []),
      ]);
      if (wsInfo) {
        setWorkspaceDir(wsInfo.workspaceDir);
        ensureProjectEntry(wsInfo.workspaceDir);
        setGitStatus(wsInfo.git);
      }
      setFsTree(tree);
    } finally {
      setFsLoading(false);
    }
  }, [ensureProjectEntry]);

  const refreshExtensionsData = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const [cat, regs, ags, sks, mcps, sp, cron] = await Promise.all([
      client.listMarketplaceCatalog().catch(() => []),
      client.listRegistries().catch(() => []),
      client.listAgents().catch(() => []),
      client.listSkills().catch(() => []),
      client.listMcpServers().catch(() => []),
      client.listSpaces().catch(() => []),
      client.listCronJobs().catch(() => ({ jobs: [] })),
    ]);
    setCatalog(cat);
    setRegistries(regs);
    setRegisteredAgents(ags);
    setSkills(sks);
    setMcpServers(mcps);
    setSpaces(sp);
    setCronJobs(cron.jobs ?? []);
  }, []);

  const handleHarnessEvent = useCallback(
    (ev: HarnessEvent) => {
      switch (ev.type) {
        case "turn.started": {
          void getElectronDesktopBridge()?.setProgressBar?.(2);
          setSessionStates((prev) => ({ ...prev, [ev.sessionId]: "running" }));
          if (ev.sessionId === activeSessionRef.current) {
            setPlanSteps([]);
            setMessages((prev) => {
              if (prev.some((m) => m.id === `asst-${ev.turnId}`)) {
                return prev;
              }
              return [
                ...prev,
                {
                  id: `asst-${ev.turnId}`,
                  role: "assistant",
                  text: "",
                  turnId: ev.turnId,
                  toolCalls: [],
                  timestamp: ev.timestamp,
                },
              ];
            });
          }
          break;
        }
        case "plan.updated": {
          if (ev.sessionId === activeSessionRef.current) {
            setPlanSteps(ev.steps);
          }
          break;
        }
        case "plan_mode.changed": {
          setPlanMode(ev.mode);
          break;
        }
        case "context.updated": {
          if (ev.sessionId === activeSessionRef.current) {
            setContextTelemetry({
              inputTokens: ev.inputTokens,
              outputTokens: ev.outputTokens,
              contextWindow: ev.contextWindow,
              utilizationPct: ev.utilizationPct,
              costUsd: ev.costUsd,
            });
          }
          break;
        }
        case "thinking.delta": {
          if (ev.sessionId !== activeSessionRef.current) break;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === `asst-${ev.turnId}`
                ? { ...m, thinking: (m.thinking ?? "") + ev.delta }
                : m,
            ),
          );
          break;
        }
        case "text.delta": {
          if (ev.sessionId !== activeSessionRef.current) break;
          setMessages((prev) => {
            const idx = prev.findIndex((m) => m.id === `asst-${ev.turnId}`);
            if (idx === -1) {
              return [
                ...prev,
                {
                  id: `asst-${ev.turnId}`,
                  role: "assistant",
                  text: ev.delta,
                  turnId: ev.turnId,
                },
              ];
            }
            const copy = [...prev];
            const existing = copy[idx]!;
            copy[idx] = { ...existing, text: existing.text + ev.delta };
            return copy;
          });
          break;
        }
        case "turn.completed": {
          const bridge = getElectronDesktopBridge();
          void bridge?.setProgressBar?.(-1);
          setSessionStates((prev) => ({
            ...prev,
            [ev.sessionId]:
              ev.sessionId === activeSessionRef.current ? "idle" : "unread_done",
          }));
          if (
            notificationsEnabledRef.current &&
            typeof document !== "undefined" &&
            !document.hasFocus()
          ) {
            void bridge?.showNotification?.({
              title: "Braid Turn Completed",
              body: "Agent finished execution in your workspace.",
              sessionId: ev.sessionId,
            });
          }
          if (ev.sessionId === activeSessionRef.current) {
            setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== `asst-${ev.turnId}`) return m;
                const settledTools = m.toolCalls?.map((card) =>
                  card.status === "running"
                    ? { ...card, status: "completed" as const }
                    : card,
                );
                return {
                  ...m,
                  ...(ev.usage ? { usage: ev.usage } : {}),
                  ...(settledTools ? { toolCalls: settledTools } : {}),
                };
              }),
            );
          }
          void refreshWorkspaceData();
          break;
        }
        case "turn.cancelled": {
          void getElectronDesktopBridge()?.setProgressBar?.(-1);
          setSessionStates((prev) => ({ ...prev, [ev.sessionId]: "idle" }));
          if (ev.sessionId === activeSessionRef.current) {
            setMessages((prev) => [
              ...prev.filter(
                (m) =>
                  !(
                    m.id === `asst-${ev.turnId}` &&
                    m.text.length === 0 &&
                    (m.toolCalls?.length ?? 0) === 0
                  ),
              ),
              {
                id: `cancel-${ev.turnId}-${ev.timestamp}`,
                role: "system",
                text: "Turn cancelled.",
              },
            ]);
          }
          break;
        }
        case "turn.failed": {
          const bridge = getElectronDesktopBridge();
          void bridge?.setProgressBar?.(-1);
          lastTurnFailedAtRef.current[ev.sessionId] = Date.now();
          setSessionStates((prev) => ({ ...prev, [ev.sessionId]: "error" }));
          if (
            notificationsEnabledRef.current &&
            typeof document !== "undefined" &&
            !document.hasFocus()
          ) {
            void bridge?.showNotification?.({
              title: "Braid Turn Failed",
              body: ev.error,
              sessionId: ev.sessionId,
              urgent: true,
            });
          }
          if (ev.sessionId !== activeSessionRef.current) break;
          setMessages((prev) => [
            ...prev
              .filter(
                (m) =>
                  !(
                    m.id === `asst-${ev.turnId}` &&
                    m.text.length === 0 &&
                    (m.toolCalls?.length ?? 0) === 0
                  ),
              )
              .map((m) =>
                m.id === `asst-${ev.turnId}` && m.toolCalls
                  ? {
                      ...m,
                      toolCalls: m.toolCalls.map((card) =>
                        card.status === "running"
                          ? { ...card, status: "failed" as const }
                          : card,
                      ),
                    }
                  : m,
              ),
            {
              id: `err-${ev.turnId}-${ev.timestamp}`,
              role: "system",
              text: `Turn failed: ${ev.error}`,
            },
          ]);
          break;
        }
        case "tool.call_started": {
          if (ev.sessionId !== activeSessionRef.current) break;
          const argsPreview = JSON.stringify(ev.args);
          setTerminalEntries((prev) => [
            ...prev,
            {
              id: ev.toolCallId,
              toolName: ev.toolName,
              status: "running",
              argsPreview,
              timestamp: ev.timestamp,
            },
          ]);
          setMessages((prev) => {
            const targetId = `asst-${ev.turnId}`;
            const idx = prev.findIndex((m) => m.id === targetId);
            const newCard = {
              id: ev.toolCallId,
              turnId: ev.turnId,
              toolName: ev.toolName,
              argsPreview,
              status: "running" as const,
            };
            if (idx === -1) {
              return [
                ...prev,
                {
                  id: targetId,
                  role: "assistant",
                  text: "",
                  turnId: ev.turnId,
                  toolCalls: [newCard],
                  timestamp: ev.timestamp,
                },
              ];
            }
            const existing = prev[idx]!;
            const cards = existing.toolCalls ?? [];
            if (cards.some((c) => c.id === ev.toolCallId)) {
              return prev;
            }
            const copy = [...prev];
            copy[idx] = { ...existing, toolCalls: [...cards, newCard] };
            return copy;
          });
          break;
        }
        case "tool.call_completed": {
          if (ev.sessionId !== activeSessionRef.current) break;
          const output = ev.error ?? ev.resultPreview;
          const fallbackArgs = ev.args ? JSON.stringify(ev.args) : "{}";
          setTerminalEntries((prev) => {
            const idx = prev.findIndex((item) => item.id === ev.toolCallId);
            const updated: TerminalLogEntry = {
              id: ev.toolCallId,
              toolName: ev.toolName,
              status: ev.ok ? "completed" : "failed",
              output,
              durationMs: ev.durationMs,
              timestamp: ev.timestamp,
              argsPreview:
                idx >= 0 ? (prev[idx]?.argsPreview ?? fallbackArgs) : fallbackArgs,
            };
            if (idx === -1) return [...prev, updated];
            const copy = [...prev];
            copy[idx] = updated;
            return copy;
          });
          setMessages((prev) => {
            const targetId = `asst-${ev.turnId}`;
            const exists = prev.some((m) => m.id === targetId);
            const completedCard = {
              id: ev.toolCallId,
              turnId: ev.turnId,
              toolName: ev.toolName,
              argsPreview: fallbackArgs,
              status: (ev.ok ? "completed" : "failed") as
                | "completed"
                | "failed",
              output,
              durationMs: ev.durationMs,
            };
            if (!exists) {
              return [
                ...prev,
                {
                  id: targetId,
                  role: "assistant" as const,
                  text: "",
                  turnId: ev.turnId,
                  toolCalls: [completedCard],
                  timestamp: ev.timestamp,
                },
              ];
            }
            return prev.map((m) => {
              if (m.id !== targetId) return m;
              const existingCards = m.toolCalls ?? [];
              const hasCard = existingCards.some((c) => c.id === ev.toolCallId);
              const nextCards = hasCard
                ? existingCards.map((card) =>
                    card.id === ev.toolCallId
                      ? {
                          ...card,
                          status: (ev.ok ? "completed" : "failed") as
                            | "completed"
                            | "failed",
                          argsPreview:
                            card.argsPreview === "{}" && ev.args
                              ? fallbackArgs
                              : card.argsPreview,
                          output,
                          durationMs: ev.durationMs,
                        }
                      : card,
                  )
                : [...existingCards, completedCard];
              return { ...m, toolCalls: nextCards };
            });
          });
          break;
        }
        case "diff.proposed": {
          setDiffs((prev) => {
            const entry: ProposedDiffEntry = {
              path: ev.path,
              before: ev.before,
              after: ev.after,
              unifiedDiff: ev.unifiedDiff,
              hunks: ev.hunks,
            };
            const idx = prev.findIndex((d) => d.path === ev.path);
            if (idx === -1) return [...prev, entry];
            const copy = [...prev];
            copy[idx] = entry;
            return copy;
          });
          setInspectorTab("diffs");
          if (settingsRef.current.autoOpenDiffOnProposal) {
            setInspectorVisible(true);
          }
          break;
        }
        case "diff.hunk_resolved": {
          setDiffs((prev) =>
            prev.map((d) => {
              if (d.path !== ev.path) return d;
              const nextHunks = d.hunks.map((h) =>
                h.id === ev.hunkId ? { ...h, status: ev.resolution } : h,
              );
              const nextComments = ev.comment
                ? {
                    ...(d.comments ?? {}),
                    [ev.hunkId]: [
                      ...(d.comments?.[ev.hunkId] ?? []),
                      ev.comment,
                    ],
                  }
                : d.comments;
              return { ...d, hunks: nextHunks, comments: nextComments };
            }),
          );
          break;
        }
        case "canvas.render": {
          setCanvases((prev) => {
            const item: CanvasSurfaceItem = {
              canvasId: ev.canvasId,
              sessionId: ev.sessionId,
              kind: ev.kind,
              entrypoint: ev.entrypoint,
              title: ev.title,
              resourceUri: ev.resourceUri,
              serverName: ev.serverName,
              html: ev.html,
              metadata: ev.metadata,
            };
            const idx = prev.findIndex((c) => c.canvasId === ev.canvasId);
            if (idx === -1) return [...prev, item];
            const copy = [...prev];
            copy[idx] = item;
            return copy;
          });
          setActiveCanvasId(ev.canvasId);
          setInspectorTab("canvas");
          setInspectorVisible(true);
          break;
        }
        case "canvas.update": {
          setCanvases((prev) =>
            prev.map((c) => {
              if (c.canvasId !== ev.canvasId) return c;
              const html =
                typeof ev.payload.html === "string" ? ev.payload.html : c.html;
              return { ...c, html };
            }),
          );
          break;
        }
        case "mode.changed": {
          setMode(ev.mode);
          break;
        }
        case "model.changed": {
          setModelId(ev.modelId);
          setAvailableModels((prev) =>
            mergeAvailableModels(ev.modelId, [], prev),
          );
          break;
        }
        case "checkpoint.created": {
          void clientRef.current
            ?.listCheckpoints(ev.sessionId)
            .then(setCheckpoints)
            .catch(() => {});
          break;
        }
        case "session.rewound": {
          setCanRedo(true);
          void clientRef.current
            ?.listCheckpoints(ev.sessionId)
            .then(setCheckpoints)
            .catch(() => {});
          void refreshWorkspaceData();
          break;
        }
        case "subagent.spawned": {
          setSubagents((prev) => [
            ...prev.filter((s) => s.childSessionId !== ev.childSessionId),
            {
              childSessionId: ev.childSessionId,
              role: ev.role,
              status: "running",
              depth: ev.depth,
            },
          ]);
          break;
        }
        case "subagent.completed": {
          setSubagents((prev) =>
            prev.map((s) =>
              s.childSessionId === ev.childSessionId
                ? {
                    ...s,
                    status: ev.ok ? "completed" : "failed",
                    summary: ev.summary,
                  }
                : s,
            ),
          );
          break;
        }
        case "permission.requested": {
          setSessionStates((prev) => ({
            ...prev,
            [ev.sessionId]: "approval",
          }));
          const bridge = getElectronDesktopBridge();
          if (
            notificationsEnabledRef.current &&
            typeof document !== "undefined" &&
            !document.hasFocus()
          ) {
            void bridge?.showNotification?.({
              title: `Approval Required: ${ev.toolName}`,
              body: ev.reason ?? "Tool execution requires confirmation.",
              sessionId: ev.sessionId,
              urgent: true,
            });
          }
          setPendingPermission({
            requestId: ev.requestId,
            sessionId: ev.sessionId,
            turnId: ev.turnId,
            toolName: ev.toolName,
            args: ev.args,
            reason: ev.reason,
          });
          break;
        }
        case "permission.resolved": {
          setSessionStates((prev) => ({
            ...prev,
            [ev.sessionId]: "running",
          }));
          setPendingPermission((curr) =>
            curr?.requestId === ev.requestId ? null : curr,
          );
          break;
        }
        default:
          break;
      }
    },
    [refreshWorkspaceData],
  );

  const handleHarnessEventRef = useRef(handleHarnessEvent);
  handleHarnessEventRef.current = handleHarnessEvent;

  const connectAndHydrate = useCallback(
    async (targetUrl: string, token?: string) => {
      const client = clientRef.current!;
      client.setTarget(targetUrl, token);
      try {
        // Connect without a session filter so switching/creating threads never tears down WS/SSE.
        await client.connect();
        const currentSession = activeSessionRef.current;
        client.subscribeSession(currentSession);
        const [loadedSessions, loadedCheckpoints, loadedMessages, modeState, modelState] =
          await Promise.all([
            client.listSessions().catch(() => []),
            client.listCheckpoints(currentSession).catch(() => []),
            client.getSessionMessages(currentSession).catch(() => []),
            client.getModeState().catch(() => null),
            client.getModelState().catch(() => null),
          ]);
        if (loadedSessions.length > 0) {
          setSessions(loadedSessions);
        }
        if (activeSessionRef.current === currentSession) {
          setCheckpoints(loadedCheckpoints);
          if (
            loadedMessages.length > 0 &&
            !hashState.emptyWelcome &&
            sessionStatesRef.current[currentSession] !== "running"
          ) {
            setMessages(loadedMessages);
          }
        }
        if (modeState?.mode) {
          setMode(modeState.mode);
        }
        if (modelState) {
          if (modelState.modelId) {
            setModelId(modelState.modelId);
          }
          if (modelState.effort) {
            setEffort(modelState.effort);
          }
          if (modelState.planMode) {
            setPlanMode(modelState.planMode);
          }
          const catalogIds = Array.isArray(modelState.models)
            ? modelState.models.map((m) => m.id)
            : [];
          setAvailableModels((prev) =>
            mergeAvailableModels(modelState.modelId, catalogIds, prev),
          );
        }
        setStatusNote("");
        await Promise.all([refreshWorkspaceData(), refreshExtensionsData()]);
      } catch (err) {
        setStatusNote(
          err instanceof Error
            ? err.message
            : "Daemon offline — awaiting connection",
        );
      }
    },
    [hashState.emptyWelcome, refreshExtensionsData, refreshWorkspaceData],
  );
  const connectAndHydrateRef = useRef(connectAndHydrate);
  connectAndHydrateRef.current = connectAndHydrate;

  useEffect(() => {
    let active = true;
    const bridge = getElectronDesktopBridge();

    void fetchDesktopWindowInfo(bridge).then((info) => {
      if (active) {
        setIsMac(info.platform === "darwin");
      }
    });

    void fetchDesktopDaemonConnection(bridge).then((conn) => {
      if (!active) return;
      if (conn) {
        setDaemonUrl(conn.daemonUrl);
        setDaemonToken(conn.daemonToken);
        setDaemonManaged(conn.managed);
        if (conn.workspaceDir) {
          setWorkspaceDir(conn.workspaceDir);
        }
      }
      setBridgeResolved(true);
    });

    if (bridge?.getDaemonLogs) {
      void bridge.getDaemonLogs().then((logs) => {
        if (active) setDaemonLogs(logs);
      });
    }

    if (bridge?.getRecentWorkspaces) {
      void bridge
        .getRecentWorkspaces()
        .then((dirs) => {
          if (!active || !Array.isArray(dirs)) return;
          for (const dir of dirs) {
            ensureProjectEntry(dir);
          }
        })
        .catch(() => {});
    }

    if (bridge?.listProviderSecrets) {
      void bridge
        .listProviderSecrets()
        .then((res) => {
          if (!active) return;
          setKeychainAvailable(res.available);
          setProviderSecrets(res.secrets);
        })
        .catch(() => {});
    }

    if (bridge?.getGlobalShortcut) {
      void bridge
        .getGlobalShortcut()
        .then((accel) => {
          if (active) setGlobalShortcut(accel);
        })
        .catch(() => {});
    }

    const unlistenLogs = bridge?.onDaemonLog
      ? bridge.onDaemonLog((entry) => {
          setDaemonLogs((prev) => [...prev.slice(-249), entry]);
        })
      : () => {};

    const unlistenFs = bridge?.onWorkspaceFsChanged
      ? bridge.onWorkspaceFsChanged(() => {
          void refreshWorkspaceData();
        })
      : () => {};

    const unlistenNotifClick = bridge?.onNotificationClicked
      ? bridge.onNotificationClicked(({ sessionId }) => {
          if (sessionId) {
            setActiveSessionId(sessionId);
            setActivityView("agent");
          }
        })
      : () => {};

    const unlistenDeepLinks = listenDesktopDeepLinks((payload) => {
      setInstallConfirm(payload);
    }, bridge);

    return () => {
      active = false;
      unlistenLogs();
      unlistenFs();
      unlistenNotifClick();
      unlistenDeepLinks();
    };
  }, [refreshWorkspaceData]);

  useEffect(() => {
    const client = clientRef.current!;
    const unsubEvent = client.onEvent((ev) => handleHarnessEventRef.current(ev));
    const unsubState = client.onConnectionChange(setConnectionState);
    const unsubPerm = client.onPermissionRequest(setPendingPermission);

    if (bridgeResolved) {
      void connectAndHydrateRef.current(daemonUrl, daemonToken);
    }

    return () => {
      unsubEvent();
      unsubState();
      unsubPerm();
      client.disconnect();
    };
  }, [bridgeResolved, daemonToken, daemonUrl]);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const client = clientRef.current;
    if (!client) return;
    const seq = (checkpointLoadSeqRef.current += 1);
    client.subscribeSession(activeSessionId);
    void client
      .listCheckpoints(activeSessionId)
      .then((cp) => {
        if (
          checkpointLoadSeqRef.current === seq &&
          activeSessionRef.current === activeSessionId
        ) {
          setCheckpoints(cp);
        }
      })
      .catch(() => {});
  }, [activeSessionId, connectionState]);

  const applyLayoutPreset = useCallback((preset: LayoutPreset) => {
    setLayoutPreset(preset);
    if (preset === "agent") {
      setInspectorVisible(false);
    } else if (preset === "ide") {
      setSidebarVisible(true);
      setBottomVisible(true);
    } else if (preset === "review") {
      setInspectorVisible(true);
      setInspectorTab("diffs");
    }
  }, []);

  const handleOpenFile = useCallback(
    async (
      relPath: string,
      target: "auto" | "right" | "center" = "auto",
    ) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const file = await client.readFsFile(relPath);
        const name = file.path.split("/").pop() ?? file.path;
        setOpenTabs((prev) => {
          const idx = prev.findIndex((t) => t.path === file.path);
          const tab: OpenEditorTab = {
            path: file.path,
            name,
            content: file.content,
            savedContent: file.content,
            language: file.language,
            binary: file.binary,
            dirty: false,
          };
          if (idx === -1) return [...prev, tab];
          return prev;
        });
        setActiveEditorPath(file.path);
        if (target === "right" || (target === "auto" && layoutPreset !== "ide")) {
          setInspectorTab("code");
          setInspectorVisible(true);
        } else if (target === "center") {
          setLayoutPreset("ide");
        }
      } catch (err) {
        setStatusNote(err instanceof Error ? err.message : String(err));
      }
    },
    [layoutPreset],
  );

  // Auto-open package.json when launching directly into Right-Side Source Code view
  useEffect(() => {
    if (
      inspectorTab === "code" &&
      inspectorVisible &&
      connectionState === "connected" &&
      openTabs.length === 0 &&
      fsTree.length > 0
    ) {
      const hasPkg = fsTree.some((n) => n.name === "package.json");
      const firstFile = fsTree.find((n) => n.type === "file")?.path;
      const target = hasPkg ? "package.json" : firstFile;
      if (target) {
        void handleOpenFile(target, "right");
      }
    }
  }, [connectionState, fsTree, handleOpenFile, inspectorTab, inspectorVisible, openTabs.length]);

  const handleSaveEditorTab = useCallback(async (relPath: string) => {
    const tab = openTabs.find((t) => t.path === relPath);
    if (!tab || !tab.dirty) return;
    try {
      await clientRef.current?.writeFsFile(tab.path, tab.content);
      setOpenTabs((prev) =>
        prev.map((t) =>
          t.path === tab.path
            ? { ...t, savedContent: t.content, dirty: false }
            : t,
        ),
      );
      void refreshWorkspaceData();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  }, [openTabs, refreshWorkspaceData]);

  const switchToWorkspacePath = useCallback(
    async (selected: string) => {
      try {
        const info = await clientRef.current?.setWorkspace(selected);
        if (info) {
          setWorkspaceDir(info.workspaceDir);
          ensureProjectEntry(info.workspaceDir);
          setGitStatus(info.git);
          setOpenTabs([]);
          setActiveEditorPath(undefined);
          const bridge = getElectronDesktopBridge();
          void bridge?.registerRecentWorkspace?.(info.workspaceDir);
          void bridge?.watchWorkspace?.(info.workspaceDir);
          await refreshWorkspaceData();
        }
      } catch (err) {
        setStatusNote(err instanceof Error ? err.message : String(err));
      }
    },
    [ensureProjectEntry, refreshWorkspaceData],
  );

  const handlePickWorkspace = useCallback(async () => {
    const selected = await pickWorkspaceDirectory();
    if (!selected) return;
    await switchToWorkspacePath(selected);
  }, [switchToWorkspacePath]);

  const handleNewSession = useCallback(
    async (
      environment: SessionEnvironment = "local",
      overrideWorkspaceDir?: string,
    ) => {
      const client = clientRef.current!;
      const targetDir = overrideWorkspaceDir ?? workspaceDir ?? undefined;
      try {
        sessionLoadSeqRef.current += 1;
        const created = await client.createSession({
          title:
            environment === "worktree"
              ? `Worktree ${sessions.length + 1}`
              : environment === "cloud"
                ? `Cloud ${sessions.length + 1}`
                : "New Conversation",
          channel: "web",
          workspaceDir: targetDir,
          metadata: { environment },
        });
        setSessions((prev) => [created, ...prev]);
        activeSessionRef.current = created.id;
        setActiveSessionId(created.id);
        setMessages([]);
        setPlanSteps([]);
        setDiffs([]);
        setActivityView("agent");
      } catch (err) {
        setStatusNote(err instanceof Error ? err.message : String(err));
      }
    },
    [sessions.length, workspaceDir],
  );

  const handleSelectSession = useCallback(async (sessionId: string) => {
    const seq = (sessionLoadSeqRef.current += 1);
    activeSessionRef.current = sessionId;
    setActiveSessionId(sessionId);
    setPlanSteps([]);
    setDiffs([]);
    setActivityView("agent");
    setSessionStates((prev) => ({
      ...prev,
      [sessionId]: prev[sessionId] === "unread_done" ? "idle" : prev[sessionId] ?? "idle",
    }));
    const target = sessions.find((s) => s.id === sessionId);
    if (target?.workspaceDir && target.workspaceDir !== workspaceDir) {
      await switchToWorkspacePath(target.workspaceDir);
    }
    try {
      const loaded = await clientRef.current?.getSessionMessages(sessionId);
      if (
        sessionLoadSeqRef.current === seq &&
        activeSessionRef.current === sessionId &&
        sessionStatesRef.current[sessionId] !== "running"
      ) {
        setMessages(loaded ?? []);
      }
    } catch {
      if (
        sessionLoadSeqRef.current === seq &&
        activeSessionRef.current === sessionId &&
        sessionStatesRef.current[sessionId] !== "running"
      ) {
        setMessages([]);
      }
    }
  }, [sessions, switchToWorkspacePath, workspaceDir]);

  // Keyboard shortcuts + Electron native menu commands
  useEffect(() => {
    const handleMenuCommand = (cmd: string) => {
      switch (cmd) {
        case "command-palette":
          setPaletteOpen((v) => !v);
          break;
        case "new-thread":
          void handleNewSession("local");
          break;
        case "new-window":
          void getElectronDesktopBridge()?.openNewWindow?.(workspaceDir ?? undefined);
          break;
        case "open-workspace":
          void handlePickWorkspace();
          break;
        case "save-file":
          if (activeEditorPath) void handleSaveEditorTab(activeEditorPath);
          break;
        case "close-tab":
          if (activeEditorPath) {
            setOpenTabs((prev) => prev.filter((t) => t.path !== activeEditorPath));
            setActiveEditorPath(undefined);
          }
          break;
        case "toggle-sidebar":
          setSidebarVisible((v) => !v);
          break;
        case "toggle-terminal":
          setBottomVisible((v) => !v);
          break;
        case "toggle-inspector":
          setInspectorVisible((v) => !v);
          break;
        case "toggle-preview":
          if (inspectorVisible && inspectorTab === "preview") {
            setInspectorVisible(false);
          } else {
            setInspectorTab("preview");
            setInspectorVisible(true);
          }
          break;
        case "layout-agent":
          applyLayoutPreset("agent");
          break;
        case "layout-ide":
          applyLayoutPreset("ide");
          break;
        case "layout-review":
          applyLayoutPreset("review");
          break;
        case "view-agent":
          setActivityView("agent");
          setSidebarVisible(true);
          break;
        case "view-explorer":
          setActivityView("explorer");
          setSidebarVisible(true);
          break;
        case "view-git":
          setActivityView("git");
          setSidebarVisible(true);
          break;
        case "view-marketplace":
          setActivityView("marketplace");
          setSidebarVisible(true);
          break;
        case "view-spaces":
          setActivityView("spaces");
          setSidebarVisible(true);
          break;
        case "view-automations":
          setActivityView("automations");
          setSidebarVisible(true);
          break;
        case "view-settings":
          setActivityView("settings");
          setSidebarVisible(true);
          break;
      }
    };

    const unlistenMenu = listenDesktopMenuCommands(handleMenuCommand);

    const onKeyDown = (e: KeyboardEvent) => {
      const meta = e.metaKey || e.ctrlKey;
      if (meta && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (meta && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarVisible((v) => !v);
      } else if ((meta && e.key.toLowerCase() === "j") || (e.ctrlKey && e.key === "`")) {
        e.preventDefault();
        setBottomVisible((v) => !v);
      } else if (meta && e.shiftKey && e.key.toLowerCase() === "i") {
        e.preventDefault();
        setInspectorVisible((v) => !v);
      } else if (meta && e.key === ",") {
        e.preventDefault();
        setActivityView("settings");
      } else if (e.key === "Escape" && paletteOpen) {
        setPaletteOpen(false);
      }
    };

    if (typeof window !== "undefined") {
      window.addEventListener("keydown", onKeyDown);
    }
    return () => {
      unlistenMenu();
      if (typeof window !== "undefined") {
        window.removeEventListener("keydown", onKeyDown);
      }
    };
  }, [
    activeEditorPath,
    applyLayoutPreset,
    handleNewSession,
    handlePickWorkspace,
    handleSaveEditorTab,
    paletteOpen,
  ]);

  const handleSendPrompt = async (overridePrompt?: string) => {
    const rawText = (overridePrompt ?? promptDraft).trim();
    if (!rawText) return;
    if (!overridePrompt) setPromptDraft("");

    const targetSessionId = activeSessionId;
    const filesPrefix =
      attachedFiles.length > 0
        ? `[Attached workspace files: ${attachedFiles.join(", ")}]\n\n`
        : "";
    const finalInput = `${filesPrefix}${rawText}`;
    const usedAttachments = [...attachedFiles];
    setAttachedFiles([]);

    setSessionStates((prev) => ({ ...prev, [targetSessionId]: "running" }));
    setMessages((prev) => [
      ...prev,
      {
        id: `usr-${Date.now()}`,
        role: "user",
        text: rawText,
        attachedFiles: usedAttachments,
        timestamp: Date.now(),
      },
    ]);
    const singleLine = rawText.replace(/\s+/g, " ").trim();
    const autoTitle =
      singleLine.length > 44 ? `${singleLine.slice(0, 44)}…` : singleLine;
    if (autoTitle) {
      setSessions((prev) =>
        prev.map((s) =>
          s.id === targetSessionId &&
          (!s.title ||
            s.title === "New Conversation" ||
            /^Thread \d+$/.test(s.title))
            ? { ...s, title: autoTitle }
            : s,
        ),
      );
    }

    try {
      const resp = (await clientRef.current!.submitTurn(
        targetSessionId,
        finalInput,
        {
          mode: queueMode,
          workspaceDir: workspaceDir ?? undefined,
        },
      )) as
        | {
            ok?: boolean;
            result?: {
              turnId?: string;
              text?: string;
              usage?: ChatMessageItem["usage"];
            };
          }
        | undefined;

      setSessionStates((prev) => ({
        ...prev,
        [targetSessionId]:
          activeSessionRef.current === targetSessionId ? "idle" : "unread_done",
      }));

      if (activeSessionRef.current === targetSessionId && resp?.result) {
        const resultTurnId = resp.result.turnId;
        const resultText = resp.result.text ?? "";
        const resultUsage = resp.result.usage;
        setMessages((prev) => {
          const targetMsgId = resultTurnId ? `asst-${resultTurnId}` : undefined;
          const idx = targetMsgId
            ? prev.findIndex((m) => m.id === targetMsgId)
            : -1;
          if (idx >= 0) {
            const copy = [...prev];
            const existing = copy[idx]!;
            const settledTools = existing.toolCalls?.map((card) =>
              card.status === "running"
                ? { ...card, status: "completed" as const }
                : card,
            );
            copy[idx] = {
              ...existing,
              text: existing.text.length > 0 ? existing.text : resultText,
              usage: existing.usage ?? resultUsage,
              ...(settledTools ? { toolCalls: settledTools } : {}),
            };
            return copy;
          }
          if (resultText.length > 0) {
            return [
              ...prev,
              {
                id: targetMsgId ?? `asst-${Date.now()}`,
                role: "assistant",
                text: resultText,
                turnId: resultTurnId,
                usage: resultUsage,
                timestamp: Date.now(),
              },
            ];
          }
          return prev;
        });
      }
    } catch (err) {
      setSessionStates((prev) => ({ ...prev, [targetSessionId]: "error" }));
      if (activeSessionRef.current === targetSessionId) {
        const recentFailure =
          Date.now() - (lastTurnFailedAtRef.current[targetSessionId] ?? 0) < 3000;
        setMessages((prev) => {
          const cleaned = prev.filter(
            (m) =>
              !(
                m.role === "assistant" &&
                m.text.length === 0 &&
                (m.toolCalls?.length ?? 0) === 0
              ),
          );
          if (recentFailure) {
            return cleaned;
          }
          return [
            ...cleaned,
            {
              id: `sys-${Date.now()}`,
              role: "system",
              text: `Failed to submit turn: ${err instanceof Error ? err.message : String(err)}`,
            },
          ];
        });
      }
    }
  };

  const handleModeChange = async (nextMode: ApprovalMode) => {
    setMode(nextMode);
    try {
      await clientRef.current!.setMode(activeSessionId, nextMode);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleModelChange = async (nextModel: string) => {
    setModelId(nextModel);
    try {
      await clientRef.current!.setModel(activeSessionId, nextModel);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInspectGitDiff = async (filePath: string) => {
    try {
      const diff = await clientRef.current!.getGitDiff(filePath);
      const entry: ProposedDiffEntry = {
        path: diff.path ?? filePath,
        before: diff.before,
        after: diff.after,
        unifiedDiff: diff.unifiedDiff,
        hunks: [],
      };
      setDiffs((prev) => {
        const idx = prev.findIndex((d) => d.path === entry.path);
        if (idx === -1) return [entry, ...prev];
        const copy = [...prev];
        copy[idx] = entry;
        return copy;
      });
      setInspectorTab("diffs");
      setInspectorVisible(true);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResolveHunk = async (
    path: string,
    hunkId: string,
    resolution: "accepted" | "rejected",
    comment?: string,
  ) => {
    let targetDiff: ProposedDiffEntry | undefined;
    let nextHunksForFile: ProposedDiffEntry["hunks"] = [];

    setDiffs((prev) =>
      prev.map((d) => {
        if (d.path !== path) return d;
        nextHunksForFile = d.hunks.map((h) =>
          h.id === hunkId ? { ...h, status: resolution } : h,
        );
        targetDiff = d;
        const nextComments = comment
          ? {
              ...(d.comments ?? {}),
              [hunkId]: [...(d.comments?.[hunkId] ?? []), comment],
            }
          : d.comments;
        return { ...d, hunks: nextHunksForFile, comments: nextComments };
      }),
    );

    try {
      await clientRef.current!.resolveDiffHunk({
        sessionId: activeSessionId,
        path,
        hunkId,
        resolution,
        comment,
      });
      if (targetDiff) {
        await clientRef.current!.applyDiffResolution({
          sessionId: activeSessionId,
          path,
          before: targetDiff.before,
          hunks: nextHunksForFile,
          hunkId,
          resolution,
          comment,
        });
        void refreshWorkspaceData();
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleKeepAllDiffs = async () => {
    for (const d of diffs) {
      const acceptedHunks = d.hunks.map((h) => ({ ...h, status: "accepted" as const }));
      await clientRef.current
        ?.applyDiffResolution({
          sessionId: activeSessionId,
          path: d.path,
          before: d.before,
          hunks: acceptedHunks,
        })
        .catch(() => {});
    }
    setDiffs([]);
    setStatusNote("Accepted all proposed file changes.");
    void refreshWorkspaceData();
  };

  const handleUndoAllDiffs = async () => {
    for (const d of diffs) {
      const rejectedHunks = d.hunks.map((h) => ({ ...h, status: "rejected" as const }));
      await clientRef.current
        ?.applyDiffResolution({
          sessionId: activeSessionId,
          path: d.path,
          before: d.before,
          hunks: rejectedHunks,
        })
        .catch(() => {});
    }
    setDiffs([]);
    setStatusNote("Reverted all proposed changes in working set.");
    void refreshWorkspaceData();
  };

  const handleCancelTurn = async () => {
    try {
      await clientRef.current?.cancelTurn(activeSessionId, "Cancelled from Desktop");
      setSessionStates((prev) => ({ ...prev, [activeSessionId]: "idle" }));
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEffortChange = async (nextEffort: EffortLevel) => {
    setEffort(nextEffort);
    try {
      const res = await clientRef.current?.setEffort(nextEffort);
      if (res?.effort) setEffort(res.effort);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePlanModeChange = async (nextMode: PlanMode) => {
    setPlanMode(nextMode);
    try {
      await clientRef.current?.setPlanMode(nextMode, activeSessionId);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompactContext = async () => {
    try {
      const res = await clientRef.current?.compactSession(activeSessionId);
      if (res) {
        setStatusNote(
          res.compacted
            ? `Compacted context (${res.tokensBefore} → ${res.tokensAfter} tokens).`
            : "Context already within budget.",
        );
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSlashCommand = (cmd: string) => {
    switch (cmd) {
      case "/plan":
        void handlePlanModeChange("plan");
        break;
      case "/act":
        void handlePlanModeChange("act");
        break;
      case "/compact":
        void handleCompactContext();
        break;
      case "/diff":
        setInspectorTab("diffs");
        setInspectorVisible(true);
        break;
      case "/worktree":
        void handleNewSession("worktree");
        break;
      case "/rewind":
        setInspectorTab("checkpoints");
        setInspectorVisible(true);
        break;
      default:
        break;
    }
  };

  const handleReviewWorktree = async () => {
    try {
      const res = await clientRef.current?.getWorktreeDiff(activeSessionId);
      if (res) {
        setDiffs([
          {
            path: res.branchName,
            before: "",
            after: res.diff,
            unifiedDiff: res.diff,
            hunks: [],
          },
        ]);
        setInspectorTab("diffs");
        setInspectorVisible(true);
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMergeWorktree = async (targetSessionId = activeSessionId) => {
    try {
      const res = await clientRef.current?.mergeWorktree(targetSessionId);
      if (res?.ok) {
        setStatusNote(
          res.merged
            ? `Merged worktree branch ${res.branchName} (${res.commitHash?.slice(0, 7) ?? ""}).`
            : `Worktree ${res.branchName} has no new commits to merge.`,
        );
        void refreshWorkspaceData();
      } else if (res?.conflict) {
        setStatusNote(
          `Merge conflict on ${(res.conflictedFiles ?? []).join(", ") || res.branchName}. Base repo kept clean.`,
        );
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDiscardWorktree = async () => {
    try {
      await clientRef.current?.deleteWorktree(activeSessionId);
      setStatusNote("Removed isolated worktree and temporary branch.");
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePermissionDecision = async (decision: PermissionDecision) => {
    if (!pendingPermission) return;
    const reqId = pendingPermission.requestId;
    setPendingPermission(null);
    try {
      await clientRef.current!.respondPermission(reqId, decision);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRewind = async (checkpointId: string) => {
    try {
      const res = await clientRef.current!.rewindCheckpoint(
        activeSessionId,
        checkpointId,
        rewindScope,
      );
      setCanRedo(res.canRedo);
      const updated = await clientRef.current!.listCheckpoints(activeSessionId);
      setCheckpoints(updated);
      void refreshWorkspaceData();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRedo = async () => {
    const latest = checkpoints[checkpoints.length - 1];
    if (!latest) return;
    await handleRewind(latest.id);
    setCanRedo(false);
  };

  const handleConfirmInstall = async () => {
    if (!installConfirm) return;
    const item = installConfirm;
    setInstallConfirm(null);
    try {
      const scope =
        item.scope === "user" ||
        item.scope === "project" ||
        item.scope === "local" ||
        item.scope === "managed"
          ? item.scope
          : "user";
      await clientRef.current!.installPlugin({ id: item.id, scope });
      setStatusNote(`Installed ${item.id} (${scope})`);
      await refreshExtensionsData();
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const activeTab =
    openTabs.find((t) => t.path === activeEditorPath) ?? openTabs[0];

  const activeProjectName = workspaceDir
    ? folderBasename(workspaceDir)
    : "Workspace";
  const activeProjectSessions = sessions.filter((s) => {
    if (!workspaceDir) return true;
    const metaBase =
      typeof s.metadata?.baseRepoDir === "string"
        ? s.metadata.baseRepoDir
        : undefined;
    return (
      metaBase === workspaceDir ||
      s.workspaceDir === workspaceDir ||
      !s.workspaceDir
    );
  });

  const sessionDiffCounts: Record<string, { additions: number; deletions: number }> =
    {};
  if (diffs.length > 0 && activeSessionId) {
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
    sessionDiffCounts[activeSessionId] = { additions, deletions };
  }

  const inboxCount =
    Object.values(sessionStates).filter(
      (s) => s === "running" || s === "approval" || s === "unread_done",
    ).length +
    subagents.filter((s) => s.status === "running").length +
    (pendingPermission ? 1 : 0);

  const isRunning = sessionStates[activeSessionId] === "running";
  const activeIsWorktree =
    activeSession?.metadata?.environment === "worktree" ||
    activeSession?.metadata?.worktree === true;

  const schedulePaneResizeSave = useCallback(
    (patch: Partial<WorkbenchSettings>) => {
      if (layoutTimerRef.current !== null) {
        clearTimeout(layoutTimerRef.current);
      }
      layoutTimerRef.current = setTimeout(() => {
        updateSettings(patch);
      }, 220);
    },
    [updateSettings],
  );

  const handleResetLayout = useCallback(() => {
    updateSettings({
      sidebarWidth: DEFAULT_WORKBENCH_SETTINGS.sidebarWidth,
      inspectorWidth: DEFAULT_WORKBENCH_SETTINGS.inspectorWidth,
      bottomHeight: DEFAULT_WORKBENCH_SETTINGS.bottomHeight,
    });
    setSidebarVisible(true);
    setBottomVisible(true);
    setLayoutEpoch((n) => n + 1);
  }, [updateSettings]);

  const renderLeftSidebar = () => {
    switch (activityView) {
      case "inbox":
        return (
          <AgentInboxView
            sessions={sessions}
            sessionStates={sessionStates}
            sessionDiffCounts={sessionDiffCounts}
            subagents={subagents}
            cronJobs={cronJobs}
            pendingPermission={pendingPermission}
            onOpenSession={(id) => {
              void handleSelectSession(id);
              setActivityView("agent");
            }}
            onInspectDiff={(id) => {
              void handleSelectSession(id);
              setInspectorTab("diffs");
              setInspectorVisible(true);
            }}
            onMergeWorktree={(id) => void handleMergeWorktree(id)}
            onResolvePermission={(decision) =>
              void handlePermissionDecision(decision)
            }
          />
        );
      case "explorer":
        return (
          <FileExplorer
            workspaceDir={workspaceDir}
            nodes={fsTree}
            gitFiles={gitStatus.files}
            activeFilePath={activeTab?.path}
            loading={fsLoading}
            onRefresh={() => void refreshWorkspaceData()}
            onOpenFolder={() => void handlePickWorkspace()}
            onOpenFile={(p) => void handleOpenFile(p)}
            onAttachFile={(p) =>
              setAttachedFiles((prev) =>
                prev.includes(p) ? prev : [...prev, p],
              )
            }
          />
        );
      case "git":
        return (
          <GitPanel
            gitStatus={gitStatus}
            onRefresh={() => void refreshWorkspaceData()}
            onInspectDiff={(p) => void handleInspectGitDiff(p)}
            onOpenFile={(p) => void handleOpenFile(p)}
          />
        );
      case "marketplace":
        return (
          <MarketplaceView
            catalog={catalog}
            registries={registries}
            agents={registeredAgents}
            skills={skills}
            onRefresh={() => void refreshExtensionsData()}
            onInstallPlugin={(id) =>
              void clientRef.current
                ?.installPlugin({ id, scope: "user" })
                .then(() => refreshExtensionsData())
            }
            onRemovePlugin={(id) =>
              void clientRef.current
                ?.removePlugin(id, "user")
                .then(() => refreshExtensionsData())
            }
            onAddRegistry={(name, pathOrUrl) =>
              void clientRef.current
                ?.addRegistry(
                  name,
                  pathOrUrl.startsWith("http") || pathOrUrl.startsWith("git@")
                    ? { source: "git", url: pathOrUrl }
                    : { source: "directory", path: pathOrUrl },
                )
                .then(() => refreshExtensionsData())
            }
          />
        );
      case "spaces":
        return (
          <SpacesView
            spaces={spaces}
            onRefresh={() => void refreshExtensionsData()}
            onCreateSpace={(input) =>
              void clientRef.current
                ?.createSpace(input)
                .then(() => refreshExtensionsData())
            }
            onDeleteSpace={(spaceId) =>
              void clientRef.current
                ?.deleteSpace(spaceId)
                .then(() => refreshExtensionsData())
            }
            onSelectSpaceSession={(space) => {
              setActiveSessionId(`space:${space.spaceId}`);
              setActivityView("agent");
            }}
          />
        );
      case "automations":
        return (
          <AutomationsView
            jobs={cronJobs}
            onRefresh={() => void refreshExtensionsData()}
            onCreateJob={(job) =>
              void clientRef.current
                ?.createCronJob(job)
                .then(() => refreshExtensionsData())
            }
            onRunJob={(id) =>
              void clientRef.current
                ?.runCronJob(id)
                .then(() => setStatusNote(`Triggered automation "${id}"`))
            }
            onDeleteJob={(id) =>
              void clientRef.current
                ?.deleteCronJob(id)
                .then(() => refreshExtensionsData())
            }
          />
        );
      case "agent":
      case "settings":
      default:
        return (
          <Sidebar
            sessions={sessions}
            activeSessionId={activeSessionId}
            subagentItems={subagents}
            daemonUrl={daemonUrl}
            projects={projects}
            activeWorkspaceDir={workspaceDir}
            sessionStates={sessionStates}
            sessionDiffCounts={sessionDiffCounts}
            inboxCount={inboxCount}
            onSelectSession={(id) => void handleSelectSession(id)}
            onNewSession={(env) => void handleNewSession(env)}
            onAddProject={() => void handlePickWorkspace()}
            onSelectProject={(path) => void switchToWorkspacePath(path)}
            onNewProjectSession={(projectPath, env) => {
              void (async () => {
                if (projectPath !== workspaceDir) {
                  await switchToWorkspacePath(projectPath);
                }
                await handleNewSession(env, projectPath);
              })();
            }}
            onOpenInbox={() => {
              setActivityView("inbox");
              setSidebarVisible(true);
            }}
            onSwitchDaemonUrl={(nextUrl) => {
              setDaemonUrl(nextUrl);
              setDaemonManaged(false);
            }}
          />
        );
    }
  };

  // Listen for native right-click Explorer context actions
  useEffect(() => {
    const bridge = getElectronDesktopBridge();
    if (!bridge?.onFileContextAction) return;
    return bridge.onFileContextAction(({ action, relativePath }) => {
      if (action === "open") {
        void handleOpenFile(relativePath);
      } else if (action === "attach") {
        setAttachedFiles((prev) =>
          prev.includes(relativePath) ? prev : [...prev, relativePath],
        );
      } else if (action === "diff") {
        void handleInspectGitDiff(relativePath);
      } else if (action === "new-window" && workspaceDir) {
        const cleanRoot = workspaceDir.replace(/[\\/]+$/, "");
        const targetDir =
          relativePath === "." ? cleanRoot : `${cleanRoot}/${relativePath}`;
        void bridge.openNewWindow?.(targetDir);
      }
    });
  }, [handleOpenFile, workspaceDir]);

  const handleSaveProviderSecret = async (envVar: string, value: string) => {
    const bridge = getElectronDesktopBridge();
    if (!bridge?.setProviderSecret) return;
    await bridge.setProviderSecret(envVar, value);
    if (bridge.listProviderSecrets) {
      const res = await bridge.listProviderSecrets();
      setKeychainAvailable(res.available);
      setProviderSecrets(res.secrets);
    }
    if (bridge.getDaemonConnection) {
      const conn = await bridge.getDaemonConnection();
      setDaemonUrl(conn.daemonUrl);
      setDaemonToken(conn.daemonToken);
    }
    setStatusNote(`Saved ${envVar} securely in OS Keychain & reloaded daemon.`);
  };

  const handleDeleteProviderSecret = async (envVar: string) => {
    const bridge = getElectronDesktopBridge();
    if (!bridge?.deleteProviderSecret) return;
    await bridge.deleteProviderSecret(envVar);
    if (bridge.listProviderSecrets) {
      const res = await bridge.listProviderSecrets();
      setKeychainAvailable(res.available);
      setProviderSecrets(res.secrets);
    }
    if (bridge.getDaemonConnection) {
      const conn = await bridge.getDaemonConnection();
      setDaemonUrl(conn.daemonUrl);
      setDaemonToken(conn.daemonToken);
    }
    setStatusNote(`Removed ${envVar} from OS Keychain.`);
  };

  const handleChangeGlobalShortcut = async (accelerator: string) => {
    const bridge = getElectronDesktopBridge();
    if (!bridge?.setGlobalShortcut) return;
    const res = await bridge.setGlobalShortcut(accelerator);
    if (res.ok) {
      setGlobalShortcut(res.accelerator);
    } else if (res.error) {
      setStatusNote(res.error);
    }
  };

  const handleWorkbenchDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;

    const bridge = getElectronDesktopBridge();
    const resolvedPaths = files
      .map((f) => bridge?.getPathForFile?.(f) ?? "")
      .filter((p) => p.length > 0);
    if (resolvedPaths.length === 0) return;

    const first = resolvedPaths[0]!;
    const meta = await bridge?.inspectLocalPath?.(first);
    if (meta?.isDir) {
      await switchToWorkspacePath(meta.path);
      return;
    }

    const rootNorm = workspaceDir?.replace(/[\\/]+$/, "");
    const nextAttachments: string[] = [];
    for (const absPath of resolvedPaths) {
      if (rootNorm && absPath.startsWith(`${rootNorm}/`)) {
        nextAttachments.push(absPath.slice(rootNorm.length + 1));
      } else {
        nextAttachments.push(absPath);
      }
    }
    setAttachedFiles((prev) => [
      ...prev,
      ...nextAttachments.filter((p) => !prev.includes(p)),
    ]);
  };

  return (
    <div
      className="workbench-root"
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) {
          setDragActive(false);
        }
      }}
      onDrop={(e) => void handleWorkbenchDrop(e)}
    >
      <TitleBar
        isMac={isMac}
        workspaceDir={workspaceDir}
        gitStatus={gitStatus}
        connectionState={connectionState}
        daemonUrl={daemonUrl}
        layoutPreset={layoutPreset}
        sidebarVisible={sidebarVisible}
        bottomVisible={bottomVisible}
        inspectorVisible={inspectorVisible}
        previewActive={inspectorVisible && inspectorTab === "preview"}
        codeRightActive={inspectorVisible && inspectorTab === "code"}
        onPickWorkspace={() => void handlePickWorkspace()}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onSelectLayout={applyLayoutPreset}
        onToggleSidebar={() => setSidebarVisible((v) => !v)}
        onToggleBottom={() => setBottomVisible((v) => !v)}
        onToggleInspector={() => setInspectorVisible((v) => !v)}
        onToggleCodeRight={() => {
          if (inspectorVisible && inspectorTab === "code") {
            setInspectorVisible(false);
          } else {
            setInspectorTab("code");
            setInspectorVisible(true);
          }
        }}
        onTogglePreview={() => {
          if (inspectorVisible && inspectorTab === "preview") {
            setInspectorVisible(false);
          } else {
            setInspectorTab("preview");
            setInspectorVisible(true);
          }
        }}
        onSwitchDaemonUrl={(nextUrl) => {
          setDaemonUrl(nextUrl);
          setDaemonManaged(false);
        }}
        onRestartDaemon={() => {
          const bridge = getElectronDesktopBridge();
          if (!bridge?.restartDaemon) return;
          void bridge
            .restartDaemon(workspaceDir ?? undefined)
            .then((conn) => {
              setDaemonUrl(conn.daemonUrl);
              setDaemonToken(conn.daemonToken);
              setDaemonManaged(conn.managed);
            });
        }}
        onResetLayout={handleResetLayout}
      />

      <div className="workbench-body">
        <ActivityBar
          activeView={activityView}
          inboxCount={inboxCount}
          gitChangesCount={gitStatus.files.length}
          spacesCount={spaces.length}
          cronCount={cronJobs.length}
          onSelectView={(view) => {
            if (view === "settings") {
              if (activityView === "settings") {
                setActivityView(lastNonSettingsViewRef.current);
              } else {
                lastNonSettingsViewRef.current = activityView;
                setActivityView("settings");
              }
              return;
            }
            lastNonSettingsViewRef.current = view;
            if (view === activityView && sidebarVisible) {
              setSidebarVisible(false);
            } else {
              setActivityView(view);
              setSidebarVisible(true);
            }
          }}
        />

        <div className="workbench-split-host">
          {activityView === "settings" ? (
            <SettingsView
              settings={settings}
              activeCategory={settingsCategory}
              workspaceDir={workspaceDir}
              daemonUrl={daemonUrl}
              daemonManaged={daemonManaged}
              mode={mode}
              approvalModes={APPROVAL_MODES}
              modelId={modelId}
              availableModels={availableModels}
              mcpServers={mcpServers}
              skills={skills}
              providerSecrets={providerSecrets}
              keychainAvailable={keychainAvailable}
              globalShortcut={globalShortcut}
              onCategoryChange={setSettingsCategory}
              onUpdateSettings={updateSettings}
              onResetSettings={resetSettings}
              onPickWorkspace={() => void handlePickWorkspace()}
              onSaveProviderSecret={handleSaveProviderSecret}
              onDeleteProviderSecret={handleDeleteProviderSecret}
              onChangeGlobalShortcut={handleChangeGlobalShortcut}
              onSwitchDaemonTarget={(url, tok) => {
                setDaemonUrl(url);
                if (tok !== undefined) setDaemonToken(tok);
                setDaemonManaged(false);
              }}
              onRestartManagedDaemon={() => {
                const bridge = getElectronDesktopBridge();
                if (!bridge?.restartDaemon) return;
                void bridge
                  .restartDaemon(workspaceDir ?? undefined)
                  .then((conn) => {
                    setDaemonUrl(conn.daemonUrl);
                    setDaemonToken(conn.daemonToken);
                    setDaemonManaged(conn.managed);
                  });
              }}
              onModeChange={(m) => void handleModeChange(m)}
              onModelChange={(m) => void handleModelChange(m)}
              onOpenMarketplace={() => {
                lastNonSettingsViewRef.current = "marketplace";
                setActivityView("marketplace");
                setSidebarVisible(true);
              }}
              onClose={() => setActivityView(lastNonSettingsViewRef.current)}
            />
          ) : (
            <Allotment
              key={`outer-${layoutEpoch}`}
              onChange={(sizes) => {
                const nextPatch: Partial<WorkbenchSettings> = {};
                if (sidebarVisible && typeof sizes[0] === "number" && sizes[0] >= 156) {
                  nextPatch.sidebarWidth = Math.round(sizes[0]);
                }
                if (
                  inspectorVisible &&
                  sizes.length >= 2 &&
                  typeof sizes[sizes.length - 1] === "number" &&
                  sizes[sizes.length - 1]! >= 240
                ) {
                  nextPatch.inspectorWidth = Math.round(sizes[sizes.length - 1]!);
                }
                if (
                  nextPatch.sidebarWidth !== undefined ||
                  nextPatch.inspectorWidth !== undefined
                ) {
                  schedulePaneResizeSave(nextPatch);
                }
              }}
            >
              {sidebarVisible && (
                <Allotment.Pane
                  preferredSize={Math.min(Math.max(settings.sidebarWidth, 236), 280)}
                  minSize={216}
                  maxSize={360}
                  snap
                >
                  {renderLeftSidebar()}
                </Allotment.Pane>
              )}

              <Allotment.Pane minSize={480}>
                <Allotment
                  vertical
                  onChange={(sizes) => {
                    if (
                      bottomVisible &&
                      sizes.length >= 2 &&
                      typeof sizes[1] === "number" &&
                      sizes[1] >= 100
                    ) {
                      schedulePaneResizeSave({ bottomHeight: Math.round(sizes[1]) });
                    }
                  }}
                >
                  <Allotment.Pane minSize={220}>
                    {layoutPreset === "ide" ? (
                      <Allotment>
                        <Allotment.Pane minSize={280}>
                          <MonacoCodeEditor
                            tabs={openTabs}
                            activePath={activeTab?.path}
                            preferences={{
                              theme: settings.theme,
                              fontSize: settings.editorFontSize,
                              tabSize: settings.editorTabSize,
                              wordWrap: settings.editorWordWrap,
                              minimap: settings.editorMinimap,
                              lineNumbers: settings.editorLineNumbers,
                            }}
                            onSelectTab={setActiveEditorPath}
                            onCloseTab={(p) =>
                              setOpenTabs((prev) =>
                                prev.filter((t) => t.path !== p),
                              )
                            }
                            onChangeContent={(p, content) =>
                              setOpenTabs((prev) =>
                                prev.map((t) =>
                                  t.path === p
                                    ? {
                                        ...t,
                                        content,
                                        dirty: content !== t.savedContent,
                                      }
                                    : t,
                                ),
                              )
                            }
                            onSaveFile={(p) => void handleSaveEditorTab(p)}
                            onAttachToAgent={(p) =>
                              setAttachedFiles((prev) =>
                                prev.includes(p) ? prev : [...prev, p],
                              )
                            }
                            onCursorChange={setCursorPos}
                          />
                        </Allotment.Pane>
                        <Allotment.Pane minSize={320} preferredSize="46%">
                          <AgentChatPane
                            session={activeSession}
                            projectName={activeProjectName}
                            projectSessions={activeProjectSessions}
                            sessionStates={sessionStates}
                            messages={messages}
                            promptDraft={promptDraft}
                            attachedFiles={attachedFiles}
                            activeEditorPath={activeTab?.path}
                            workspaceDir={workspaceDir}
                            files={fsTree}
                            diffs={diffs}
                            planSteps={planSteps}
                            mode={mode}
                            approvalModes={APPROVAL_MODES}
                            modelId={modelId}
                            availableModels={availableModels}
                            effort={effort}
                            planMode={planMode}
                            queueMode={queueMode}
                            isRunning={isRunning}
                            contextTelemetry={contextTelemetry}
                            showThinkingTraces={settings.showThinkingTraces}
                            showTokenUsage={settings.showTokenUsage}
                            showWelcomePrompts={settings.showWelcomePrompts}
                            statusNote={statusNote}
                            onSelectSession={(id) => void handleSelectSession(id)}
                            onNewConversation={(env) => void handleNewSession(env)}
                            onPromptDraftChange={setPromptDraft}
                            onSendPrompt={(p) => void handleSendPrompt(p)}
                            onCancelTurn={() => void handleCancelTurn()}
                            onAttachFile={(p) =>
                              setAttachedFiles((prev) =>
                                prev.includes(p) ? prev : [...prev, p],
                              )
                            }
                            onRemoveAttachment={(p) =>
                              setAttachedFiles((prev) => prev.filter((x) => x !== p))
                            }
                            onAttachActiveFile={() => {
                              if (activeTab?.path) {
                                setAttachedFiles((prev) =>
                                  prev.includes(activeTab.path)
                                    ? prev
                                    : [...prev, activeTab.path],
                                );
                              }
                            }}
                            onModeChange={(m) => void handleModeChange(m)}
                            onModelChange={(m) => void handleModelChange(m)}
                            onEffortChange={(e) => void handleEffortChange(e)}
                            onPlanModeChange={(pm) => void handlePlanModeChange(pm)}
                            onQueueModeChange={setQueueMode}
                            onCompactContext={() => void handleCompactContext()}
                            onSlashCommand={handleSlashCommand}
                            onNewThread={() => void handleNewSession("local")}
                            onOpenFilePath={(p) => void handleOpenFile(p, "right")}
                            onReviewDiff={() => {
                              setInspectorTab("diffs");
                              setInspectorVisible(true);
                            }}
                            onOpenCodeRight={(p) => void handleOpenFile(p, "right")}
                            onKeepAllDiffs={() => void handleKeepAllDiffs()}
                            onUndoAllDiffs={() => void handleUndoAllDiffs()}
                            onReviewWorktree={
                              activeIsWorktree
                                ? () => void handleReviewWorktree()
                                : undefined
                            }
                            onMergeWorktree={
                              activeIsWorktree
                                ? () => void handleMergeWorktree(activeSessionId)
                                : undefined
                            }
                            onDiscardWorktree={
                              activeIsWorktree
                                ? () => void handleDiscardWorktree()
                                : undefined
                            }
                          />
                        </Allotment.Pane>
                      </Allotment>
                    ) : layoutPreset === "review" && openTabs.length > 0 ? (
                      <MonacoCodeEditor
                        tabs={openTabs}
                        activePath={activeTab?.path}
                        preferences={{
                          theme: settings.theme,
                          fontSize: settings.editorFontSize,
                          tabSize: settings.editorTabSize,
                          wordWrap: settings.editorWordWrap,
                          minimap: settings.editorMinimap,
                          lineNumbers: settings.editorLineNumbers,
                        }}
                        onSelectTab={setActiveEditorPath}
                        onCloseTab={(p) =>
                          setOpenTabs((prev) => prev.filter((t) => t.path !== p))
                        }
                        onChangeContent={(p, content) =>
                          setOpenTabs((prev) =>
                            prev.map((t) =>
                              t.path === p
                                ? {
                                    ...t,
                                    content,
                                    dirty: content !== t.savedContent,
                                  }
                                : t,
                            ),
                          )
                        }
                        onSaveFile={(p) => void handleSaveEditorTab(p)}
                        onAttachToAgent={(p) =>
                          setAttachedFiles((prev) =>
                            prev.includes(p) ? prev : [...prev, p],
                          )
                        }
                        onCursorChange={setCursorPos}
                      />
                    ) : (
                      <AgentChatPane
                        session={activeSession}
                        projectName={activeProjectName}
                        projectSessions={activeProjectSessions}
                        sessionStates={sessionStates}
                        messages={messages}
                        promptDraft={promptDraft}
                        attachedFiles={attachedFiles}
                        activeEditorPath={activeTab?.path}
                        workspaceDir={workspaceDir}
                        files={fsTree}
                        diffs={diffs}
                        planSteps={planSteps}
                        mode={mode}
                        approvalModes={APPROVAL_MODES}
                        modelId={modelId}
                        availableModels={availableModels}
                        effort={effort}
                        planMode={planMode}
                        queueMode={queueMode}
                        isRunning={isRunning}
                        contextTelemetry={contextTelemetry}
                        showThinkingTraces={settings.showThinkingTraces}
                        showTokenUsage={settings.showTokenUsage}
                        showWelcomePrompts={settings.showWelcomePrompts}
                        statusNote={statusNote}
                        onSelectSession={(id) => void handleSelectSession(id)}
                        onNewConversation={(env) => void handleNewSession(env)}
                        onPromptDraftChange={setPromptDraft}
                        onSendPrompt={(p) => void handleSendPrompt(p)}
                        onCancelTurn={() => void handleCancelTurn()}
                        onAttachFile={(p) =>
                          setAttachedFiles((prev) =>
                            prev.includes(p) ? prev : [...prev, p],
                          )
                        }
                        onRemoveAttachment={(p) =>
                          setAttachedFiles((prev) => prev.filter((x) => x !== p))
                        }
                        onAttachActiveFile={() => {
                          if (activeTab?.path) {
                            setAttachedFiles((prev) =>
                              prev.includes(activeTab.path)
                                ? prev
                                : [...prev, activeTab.path],
                            );
                          }
                        }}
                        onModeChange={(m) => void handleModeChange(m)}
                        onModelChange={(m) => void handleModelChange(m)}
                        onEffortChange={(e) => void handleEffortChange(e)}
                        onPlanModeChange={(pm) => void handlePlanModeChange(pm)}
                        onQueueModeChange={setQueueMode}
                        onCompactContext={() => void handleCompactContext()}
                        onSlashCommand={handleSlashCommand}
                        onNewThread={() => void handleNewSession("local")}
                        onOpenFilePath={(p) => void handleOpenFile(p, "right")}
                        onReviewDiff={() => {
                          setInspectorTab("diffs");
                          setInspectorVisible(true);
                        }}
                        onOpenCodeRight={(p) => void handleOpenFile(p, "right")}
                        onKeepAllDiffs={() => void handleKeepAllDiffs()}
                        onUndoAllDiffs={() => void handleUndoAllDiffs()}
                        onReviewWorktree={
                          activeIsWorktree
                            ? () => void handleReviewWorktree()
                            : undefined
                        }
                        onMergeWorktree={
                          activeIsWorktree
                            ? () => void handleMergeWorktree(activeSessionId)
                            : undefined
                        }
                        onDiscardWorktree={
                          activeIsWorktree
                            ? () => void handleDiscardWorktree()
                            : undefined
                        }
                      />
                    )}
                  </Allotment.Pane>

                  {bottomVisible && (
                    <Allotment.Pane
                      preferredSize={settings.bottomHeight}
                      minSize={100}
                      maxSize={600}
                      snap
                    >
                      <XtermTerminal
                        activeTab={bottomTab}
                        getPtyWsUrl={(cols, rows, cwd) =>
                          clientRef.current!.getPtyWsUrl(cols, rows, cwd)
                        }
                        toolEntries={terminalEntries}
                        daemonLogs={daemonLogs}
                        workspaceDir={workspaceDir}
                        preferences={{
                          theme: settings.theme,
                          fontSize: settings.terminalFontSize,
                          cursorBlink: settings.terminalCursorBlink,
                          cursorStyle: settings.terminalCursorStyle,
                          scrollback: settings.terminalScrollback,
                        }}
                        onChangeTab={setBottomTab}
                      />
                    </Allotment.Pane>
                  )}
                </Allotment>
              </Allotment.Pane>

              {inspectorVisible && (
                <Allotment.Pane
                  preferredSize={
                    inspectorTab === "code"
                      ? Math.min(Math.max(settings.inspectorWidth, 480), 660)
                      : Math.min(Math.max(settings.inspectorWidth, 380), 440)
                  }
                  minSize={260}
                  maxSize={760}
                  snap
                >
                  <aside className="aux-pane" aria-label="Workspace Inspector">
                    <div className="aux-tabs" role="tablist">
                      {(
                        [
                          { id: "diffs", label: `Diffs (${diffs.length})` },
                          { id: "code", label: "Code" },
                          { id: "preview", label: "Preview" },
                          { id: "canvas", label: `Canvas (${canvases.length})` },
                          {
                            id: "checkpoints",
                            label: `Checkpoints (${checkpoints.length})`,
                          },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={inspectorTab === tab.id}
                          className={`aux-tab ${inspectorTab === tab.id ? "active" : ""}`}
                          onClick={() => setInspectorTab(tab.id)}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    <div className="aux-content">
                      {inspectorTab === "diffs" && (
                        <DiffViewer
                          diffs={diffs}
                          onOpenSource={(p) => void handleOpenFile(p, "right")}
                          onResolveHunk={(p, h, r, c) =>
                            void handleResolveHunk(p, h, r, c)
                          }
                          onSaveFileEdit={(filePath, content) => {
                            setDiffs((prev) =>
                              prev.map((d) =>
                                d.path === filePath
                                  ? { ...d, after: content }
                                  : d,
                              ),
                            );
                          }}
                        />
                      )}

                      {inspectorTab === "code" && (
                        <RightCodePane
                          tree={fsTree}
                          tabs={openTabs}
                          activePath={activeTab?.path}
                          preferences={{
                            theme: settings.theme,
                            fontSize: settings.editorFontSize,
                            tabSize: settings.editorTabSize,
                            wordWrap: settings.editorWordWrap,
                            minimap: settings.editorMinimap,
                            lineNumbers: settings.editorLineNumbers,
                          }}
                          onOpenFile={(p) => void handleOpenFile(p, "right")}
                          onSelectTab={setActiveEditorPath}
                          onCloseTab={(p) =>
                            setOpenTabs((prev) => prev.filter((t) => t.path !== p))
                          }
                          onChangeContent={(p, content) =>
                            setOpenTabs((prev) =>
                              prev.map((t) =>
                                t.path === p
                                  ? {
                                      ...t,
                                      content,
                                      dirty: content !== t.savedContent,
                                    }
                                  : t,
                              ),
                            )
                          }
                          onSaveFile={(p) => void handleSaveEditorTab(p)}
                          onAttachToAgent={(p) =>
                            setAttachedFiles((prev) =>
                              prev.includes(p) ? prev : [...prev, p],
                            )
                          }
                          onCursorChange={setCursorPos}
                        />
                      )}

                      {inspectorTab === "preview" && (
                        <BrowserPreviewPane
                          initialUrl={settings.defaultPreviewUrl}
                        />
                      )}

                      {inspectorTab === "canvas" && (
                        <CanvasHost
                          surfaces={canvases}
                          activeCanvasId={activeCanvasId}
                          onSelectCanvas={setActiveCanvasId}
                          onCanvasRpc={(canvasId: string, rpcFrame: Record<string, unknown>) =>
                            clientRef.current!.sendCanvasRpc(canvasId, rpcFrame)
                          }
                        />
                      )}

                      {inspectorTab === "checkpoints" && (
                        <RewindDrawer
                          checkpoints={checkpoints}
                          scope={rewindScope}
                          canRedo={canRedo}
                          onScopeChange={setRewindScope}
                          onRewind={(id) => void handleRewind(id)}
                          onRedo={() => void handleRedo()}
                          onFork={(checkpointId) => {
                            setStatusNote(
                              `Forked thread from checkpoint ${checkpointId.slice(0, 8)}`,
                            );
                            void handleNewSession("local");
                          }}
                        />
                      )}
                    </div>
                  </aside>
                </Allotment.Pane>
              )}
            </Allotment>
          )}
        </div>
      </div>

      <StatusBar
        connectionState={connectionState}
        gitStatus={gitStatus}
        modelId={modelId}
        mode={mode}
        activeFilePath={activeTab?.path}
        activeLanguage={activeTab?.language}
        cursor={cursorPos}
        onToggleTerminal={() => setBottomVisible((v) => !v)}
        onOpenPalette={() => setPaletteOpen(true)}
      />

      <CommandPalette
        open={paletteOpen}
        files={fsTree}
        sessions={sessions}
        models={availableModels}
        approvalModes={APPROVAL_MODES}
        onClose={() => setPaletteOpen(false)}
        onNewThread={() => void handleNewSession("local")}
        onNewWindow={() =>
          void getElectronDesktopBridge()?.openNewWindow?.(
            workspaceDir ?? undefined,
          )
        }
        onPickWorkspace={() => void handlePickWorkspace()}
        onToggleSidebar={() => setSidebarVisible((v) => !v)}
        onToggleBottom={() => setBottomVisible((v) => !v)}
        onToggleInspector={() => setInspectorVisible((v) => !v)}
        onTogglePreview={() => {
          setInspectorTab("preview");
          setInspectorVisible(true);
        }}
        onSelectLayout={applyLayoutPreset}
        onSelectView={(v) => {
          setActivityView(v);
          setSidebarVisible(true);
        }}
        onSelectSession={(id) => void handleSelectSession(id)}
        onOpenFile={(p) => void handleOpenFile(p)}
        onSelectModel={(m) => void handleModelChange(m)}
        onSelectMode={(m) => void handleModeChange(m)}
      />

      {dragActive && (
        <div className="workbench-drop-overlay" aria-hidden="true">
          <div className="workbench-drop-card">
            <div className="workbench-drop-title">Drop files or workspace folder</div>
            <div className="hint-text">
              Folders switch the active workspace; files attach to your Agent HQ prompt.
            </div>
          </div>
        </div>
      )}

      <ApprovalModal
        permissionRequest={pendingPermission}
        installConfirmation={installConfirm}
        onResolvePermission={(_reqId, decision) =>
          void handlePermissionDecision(decision)
        }
        onConfirmInstall={() => void handleConfirmInstall()}
        onCancelInstall={() => setInstallConfirm(null)}
      />
    </div>
  );
}

export { applyHunkResolutions };
