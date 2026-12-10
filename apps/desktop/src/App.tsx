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
  CronJobRecord,
  DaemonLogRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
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
  ProposedDiffEntry,
  RegisteredAgentSummary,
  RewindScope,
  SkillSummary,
  SpaceSummary,
  SubagentInboxItem,
  TerminalLogEntry,
  WorkspaceTreeNode,
} from "./lib/types";
import { TitleBar } from "./components/TitleBar";
import { ActivityBar } from "./components/ActivityBar";
import { Sidebar, type SessionEnvironment } from "./components/Sidebar";
import { FileExplorer } from "./components/FileExplorer";
import { GitPanel } from "./components/GitPanel";
import { MarketplaceView } from "./components/MarketplaceView";
import { SpacesView } from "./components/SpacesView";
import { AutomationsView } from "./components/AutomationsView";
import { SettingsView } from "./components/SettingsView";
import { AgentChatPane } from "./components/AgentChatPane";
import { MonacoCodeEditor } from "./components/MonacoCodeEditor";
import { XtermTerminal } from "./components/XtermTerminal";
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

export function App({
  initialDaemonUrl = DEFAULT_LOCAL_DAEMON_URL,
  initialSessionId = "desktop-default",
  initialView,
}: AppProps): React.JSX.Element {
  const clientRef = useRef<DaemonClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new DaemonClient({ baseUrl: initialDaemonUrl });
  }

  const [settings, setSettings] = useState<WorkbenchSettings>(() =>
    loadWorkbenchSettings(),
  );
  const [settingsCategory, setSettingsCategory] =
    useState<SettingsCategoryId>("appearance");

  const resolvedInitialView: ActivityView = (() => {
    if (initialView) return initialView;
    if (typeof window !== "undefined") {
      const h = window.location.hash.replace(/^#/, "");
      if (
        h === "settings" ||
        h === "explorer" ||
        h === "git" ||
        h === "marketplace" ||
        h === "spaces" ||
        h === "automations"
      ) {
        return h;
      }
    }
    return "agent";
  })();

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
    settings.defaultLayout === "review",
  );
  const [inspectorTab, setInspectorTab] = useState<AuxTab>("diffs");
  const [bottomTab, setBottomTab] = useState<BottomTab>("pty");
  const [paletteOpen, setPaletteOpen] = useState(false);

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
  const [activeSessionId, setActiveSessionId] = useState(initialSessionId);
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
  }, [settings]);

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
        setGitStatus(wsInfo.git);
      }
      setFsTree(tree);
    } finally {
      setFsLoading(false);
    }
  }, []);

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
          setMessages((prev) => [
            ...prev,
            {
              id: `asst-${ev.turnId}`,
              role: "assistant",
              text: "",
              turnId: ev.turnId,
              toolCalls: [],
              timestamp: ev.timestamp,
            },
          ]);
          break;
        }
        case "thinking.delta": {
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
          if (ev.usage) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === `asst-${ev.turnId}` ? { ...m, usage: ev.usage } : m,
              ),
            );
          }
          void refreshWorkspaceData();
          break;
        }
        case "turn.failed": {
          setMessages((prev) => [
            ...prev.filter(
              (m) => !(m.id === `asst-${ev.turnId}` && m.text.length === 0),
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
          setMessages((prev) =>
            prev.map((m) =>
              m.id === `asst-${ev.turnId}`
                ? {
                    ...m,
                    toolCalls: [
                      ...(m.toolCalls ?? []),
                      {
                        id: ev.toolCallId,
                        turnId: ev.turnId,
                        toolName: ev.toolName,
                        argsPreview,
                        status: "running",
                      },
                    ],
                  }
                : m,
            ),
          );
          break;
        }
        case "tool.call_completed": {
          const output = ev.error ?? ev.resultPreview;
          setTerminalEntries((prev) => {
            const idx = prev.findIndex((item) => item.id === ev.toolCallId);
            const updated: TerminalLogEntry = {
              id: ev.toolCallId,
              toolName: ev.toolName,
              status: ev.ok ? "completed" : "failed",
              output,
              durationMs: ev.durationMs,
              timestamp: ev.timestamp,
              argsPreview: idx >= 0 ? prev[idx]?.argsPreview : undefined,
            };
            if (idx === -1) return [...prev, updated];
            const copy = [...prev];
            copy[idx] = updated;
            return copy;
          });
          setMessages((prev) =>
            prev.map((m) =>
              m.id === `asst-${ev.turnId}`
                ? {
                    ...m,
                    toolCalls: (m.toolCalls ?? []).map((card) =>
                      card.id === ev.toolCallId
                        ? {
                            ...card,
                            status: ev.ok ? "completed" : "failed",
                            output,
                            durationMs: ev.durationMs,
                          }
                        : card,
                    ),
                  }
                : m,
            ),
          );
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
          if (settings.autoOpenDiffOnProposal) {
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

  const connectAndHydrate = useCallback(
    async (targetUrl: string, sessionId: string, token?: string) => {
      const client = clientRef.current!;
      client.setTarget(targetUrl, token);
      try {
        await client.connect(sessionId);
        const [loadedSessions, loadedCheckpoints, modeState, modelState] =
          await Promise.all([
            client.listSessions().catch(() => []),
            client.listCheckpoints(sessionId).catch(() => []),
            client.getModeState().catch(() => null),
            client.getModelState().catch(() => null),
          ]);
        if (loadedSessions.length > 0) {
          setSessions(loadedSessions);
        }
        setCheckpoints(loadedCheckpoints);
        if (modeState?.mode) {
          setMode(modeState.mode);
        }
        if (modelState) {
          if (modelState.modelId) {
            setModelId(modelState.modelId);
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
    [refreshExtensionsData, refreshWorkspaceData],
  );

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

    const unlistenLogs = bridge?.onDaemonLog
      ? bridge.onDaemonLog((entry) => {
          setDaemonLogs((prev) => [...prev.slice(-249), entry]);
        })
      : () => {};

    const unlistenDeepLinks = listenDesktopDeepLinks((payload) => {
      setInstallConfirm(payload);
    }, bridge);

    return () => {
      active = false;
      unlistenLogs();
      unlistenDeepLinks();
    };
  }, []);

  useEffect(() => {
    const client = clientRef.current!;
    const unsubEvent = client.onEvent(handleHarnessEvent);
    const unsubState = client.onConnectionChange(setConnectionState);
    const unsubPerm = client.onPermissionRequest(setPendingPermission);

    if (bridgeResolved) {
      void connectAndHydrate(daemonUrl, activeSessionId, daemonToken);
    }

    return () => {
      unsubEvent();
      unsubState();
      unsubPerm();
      client.disconnect();
    };
  }, [
    activeSessionId,
    bridgeResolved,
    connectAndHydrate,
    daemonToken,
    daemonUrl,
    handleHarnessEvent,
  ]);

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

  const handleOpenFile = useCallback(async (relPath: string) => {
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
      setLayoutPreset((curr) => (curr === "agent" ? "ide" : curr));
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  }, []);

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

  const handlePickWorkspace = useCallback(async () => {
    const selected = await pickWorkspaceDirectory();
    if (!selected) return;
    try {
      const info = await clientRef.current?.setWorkspace(selected);
      if (info) {
        setWorkspaceDir(info.workspaceDir);
        setGitStatus(info.git);
        setOpenTabs([]);
        setActiveEditorPath(undefined);
        await refreshWorkspaceData();
      }
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  }, [refreshWorkspaceData]);

  const handleNewSession = useCallback(
    async (environment: SessionEnvironment = "local") => {
      const client = clientRef.current!;
      try {
        const created = await client.createSession({
          title: `${environment.toUpperCase()} Thread`,
          channel: "web",
          workspaceDir: workspaceDir ?? undefined,
          metadata: { environment },
        });
        setSessions((prev) => [created, ...prev]);
        setActiveSessionId(created.id);
        setMessages([]);
        setActivityView("agent");
      } catch (err) {
        setStatusNote(err instanceof Error ? err.message : String(err));
      }
    },
    [workspaceDir],
  );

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

    const filesPrefix =
      attachedFiles.length > 0
        ? `[Attached workspace files: ${attachedFiles.join(", ")}]\n\n`
        : "";
    const finalInput = `${filesPrefix}${rawText}`;
    const usedAttachments = [...attachedFiles];
    setAttachedFiles([]);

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

    try {
      await clientRef.current!.submitTurn(activeSessionId, finalInput, {
        mode: queueMode,
        workspaceDir: workspaceDir ?? undefined,
      });
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `sys-${Date.now()}`,
          role: "system",
          text: `Failed to submit turn: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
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
    setDiffs((prev) =>
      prev.map((d) => {
        if (d.path !== path) return d;
        return {
          ...d,
          hunks: d.hunks.map((h) =>
            h.id === hunkId ? { ...h, status: resolution } : h,
          ),
          comments: comment
            ? {
                ...(d.comments ?? {}),
                [hunkId]: [...(d.comments?.[hunkId] ?? []), comment],
              }
            : d.comments,
        };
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

  const renderLeftSidebar = () => {
    switch (activityView) {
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
            onSelectSession={setActiveSessionId}
            onNewSession={(env) => void handleNewSession(env)}
            onSwitchDaemonUrl={(nextUrl) => {
              setDaemonUrl(nextUrl);
              setDaemonManaged(false);
            }}
          />
        );
    }
  };

  return (
    <div className="workbench-root">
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
        onPickWorkspace={() => void handlePickWorkspace()}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onSelectLayout={applyLayoutPreset}
        onToggleSidebar={() => setSidebarVisible((v) => !v)}
        onToggleBottom={() => setBottomVisible((v) => !v)}
        onToggleInspector={() => setInspectorVisible((v) => !v)}
      />

      <div className="workbench-body">
        <ActivityBar
          activeView={activityView}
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
              onCategoryChange={setSettingsCategory}
              onUpdateSettings={updateSettings}
              onResetSettings={resetSettings}
              onPickWorkspace={() => void handlePickWorkspace()}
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
            <Allotment>
              {sidebarVisible && (
                <Allotment.Pane preferredSize={276} minSize={210} maxSize={460}>
                  {renderLeftSidebar()}
                </Allotment.Pane>
              )}

              <Allotment.Pane>
                <Allotment vertical>
                  <Allotment.Pane>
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
                            messages={messages}
                            promptDraft={promptDraft}
                            attachedFiles={attachedFiles}
                            activeEditorPath={activeTab?.path}
                            workspaceDir={workspaceDir}
                            mode={mode}
                            approvalModes={APPROVAL_MODES}
                            modelId={modelId}
                            availableModels={availableModels}
                            queueMode={queueMode}
                            showThinkingTraces={settings.showThinkingTraces}
                            showTokenUsage={settings.showTokenUsage}
                            showWelcomePrompts={settings.showWelcomePrompts}
                            statusNote={statusNote}
                            onPromptDraftChange={setPromptDraft}
                            onSendPrompt={(p) => void handleSendPrompt(p)}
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
                            onQueueModeChange={setQueueMode}
                            onNewThread={() => void handleNewSession("local")}
                            onOpenFilePath={(p) => void handleOpenFile(p)}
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
                        messages={messages}
                        promptDraft={promptDraft}
                        attachedFiles={attachedFiles}
                        activeEditorPath={activeTab?.path}
                        workspaceDir={workspaceDir}
                        mode={mode}
                        approvalModes={APPROVAL_MODES}
                        modelId={modelId}
                        availableModels={availableModels}
                        queueMode={queueMode}
                        showThinkingTraces={settings.showThinkingTraces}
                        showTokenUsage={settings.showTokenUsage}
                        showWelcomePrompts={settings.showWelcomePrompts}
                        statusNote={statusNote}
                        onPromptDraftChange={setPromptDraft}
                        onSendPrompt={(p) => void handleSendPrompt(p)}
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
                        onQueueModeChange={setQueueMode}
                        onNewThread={() => void handleNewSession("local")}
                        onOpenFilePath={(p) => void handleOpenFile(p)}
                      />
                    )}
                  </Allotment.Pane>

                  {bottomVisible && (
                    <Allotment.Pane preferredSize={210} minSize={110} maxSize={480}>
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
                <Allotment.Pane preferredSize={420} minSize={280}>
                  <aside className="aux-pane" aria-label="Workspace Inspector">
                    <div className="aux-tabs" role="tablist">
                      {(
                        [
                          { id: "diffs", label: `Diffs (${diffs.length})` },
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
        onPickWorkspace={() => void handlePickWorkspace()}
        onToggleSidebar={() => setSidebarVisible((v) => !v)}
        onToggleBottom={() => setBottomVisible((v) => !v)}
        onToggleInspector={() => setInspectorVisible((v) => !v)}
        onSelectLayout={applyLayoutPreset}
        onSelectView={(v) => {
          setActivityView(v);
          setSidebarVisible(true);
        }}
        onSelectSession={setActiveSessionId}
        onOpenFile={(p) => void handleOpenFile(p)}
        onSelectModel={(m) => void handleModelChange(m)}
        onSelectMode={(m) => void handleModeChange(m)}
      />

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
