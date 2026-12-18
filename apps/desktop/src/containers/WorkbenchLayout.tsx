import React, { useRef, useState } from "react";
import { Allotment } from "allotment";
import type {
  ConnectionState,
  DaemonClient,
  RoomApprovalRecord,
  RoomAwarenessEntry,
} from "../lib/daemon-client";
import { getElectronDesktopBridge } from "../lib/desktop-bridge";
import {
  DEFAULT_KEYBINDINGS,
  formatShortcutHint,
  type KeybindingCommandId,
  type KeybindingConflict,
} from "../lib/keybindings";
import type { SettingsCategoryId, WorkbenchSettings } from "../lib/settings-store";
import type { TimelineStoreState } from "../lib/turn-items-reducer";
import type {
  ApprovalMode,
  BottomTab,
  CanvasSurfaceItem,
  ContextTelemetry,
  CronJobRecord,
  DaemonLogRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  EffortLevel,
  GitStatusInfo,
  InspectorTab,
  InspectorTabItem,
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
  ResponsiveBreakpoint,
  RewindScope,
  SkillSummary,
  SlashCommandEntry,
  SpaceSummary,
  SubagentInboxItem,
  TaskRecord,
  ThreadProgressState,
  ToolCallTurnItem,
  TurnView,
  WorkspaceTreeNode,
} from "../lib/types";
import { TitleBar } from "../components/TitleBar";
import {
  OverviewMenu,
  ThreadActionsMenu,
  type OverviewArtifactEntry,
  type OverviewSubagentEntry,
} from "../components/OverviewMenu";
import { Sidebar } from "../components/Sidebar";
import { AgentInboxView } from "../components/AgentInboxView";
import { SettingsView } from "../components/SettingsView";
import { AgentChatPane } from "../components/AgentChatPane";
import { Inspector } from "../components/RightCodePane";
import { XtermTerminal, type AttachedTaskLog } from "../components/XtermTerminal";
import { ApprovalModal } from "../components/ApprovalModal";
import { CommandPalette } from "../components/CommandPalette";
import { StatusBar } from "../components/StatusBar";
import { TasksDrawer } from "../components/TasksDrawer";
import { OnboardingModal } from "../components/OnboardingModal";
import { ToastViewport, type ToastItem, type ToastTone } from "../components/Toast";

export interface WorkbenchLayoutProps {
  settings: WorkbenchSettings;
  isMac: boolean;
  breakpoint: ResponsiveBreakpoint;
  daemonUrl: string;
  daemonManaged: boolean;
  connectionState: ConnectionState;
  cloudSpacesAvailable: boolean;
  clientRef: React.MutableRefObject<DaemonClient | null>;

  sidebarVisible: boolean;
  setSidebarVisible: React.Dispatch<React.SetStateAction<boolean>>;
  inspectorVisible: boolean;
  setInspectorVisible: React.Dispatch<React.SetStateAction<boolean>>;
  liveInspectorWidth: number;
  setLiveInspectorWidth: React.Dispatch<React.SetStateAction<number>>;
  bottomVisible: boolean;
  setBottomVisible: React.Dispatch<React.SetStateAction<boolean>>;
  focusReviewMode: boolean;
  setFocusReviewMode: React.Dispatch<React.SetStateAction<boolean>>;

  settingsOpen: boolean;
  setSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  settingsCategory: SettingsCategoryId;
  setSettingsCategory: React.Dispatch<React.SetStateAction<SettingsCategoryId>>;
  inspectorTab: InspectorTab;
  setInspectorTab: React.Dispatch<React.SetStateAction<InspectorTab>>;
  bottomTab: BottomTab;
  setBottomTab: React.Dispatch<React.SetStateAction<BottomTab>>;
  paletteOpen: boolean;
  setPaletteOpen: React.Dispatch<React.SetStateAction<boolean>>;
  tasksDrawerOpen: boolean;
  setTasksDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onboardingOpen: boolean;
  setOnboardingOpen: React.Dispatch<React.SetStateAction<boolean>>;

  workspaceDir: string | null;
  projects: readonly ProjectEntry[];
  gitStatus: GitStatusInfo;
  fsTree: readonly WorkspaceTreeNode[];
  sessions: readonly DesktopSessionRecord[];
  activeSession?: DesktopSessionRecord;
  activeSessionId: string;
  activeSessionRef: React.MutableRefObject<string>;
  sessionStates: Record<string, ThreadProgressState>;
  timelineStore: TimelineStoreState;
  activeTurns: readonly TurnView[];
  isRunning: boolean;

  promptDraft: string;
  setPromptDraft: React.Dispatch<React.SetStateAction<string>>;
  attachedFiles: readonly string[];
  setAttachedFiles: React.Dispatch<React.SetStateAction<string[]>>;
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  setMode: React.Dispatch<React.SetStateAction<ApprovalMode>>;
  modelId: string;
  setModelId: React.Dispatch<React.SetStateAction<string>>;
  availableModels: readonly string[];
  effort: EffortLevel;
  setEffort: React.Dispatch<React.SetStateAction<EffortLevel>>;
  planMode: PlanMode;
  setPlanMode: React.Dispatch<React.SetStateAction<PlanMode>>;
  queueMode: "followUp" | "steer";
  setQueueMode: React.Dispatch<React.SetStateAction<"followUp" | "steer">>;
  newThreadEnv: "local" | "worktree" | "cloud";
  setNewThreadEnv: React.Dispatch<React.SetStateAction<"local" | "worktree" | "cloud">>;
  statusNote?: string;
  setStatusNote: React.Dispatch<React.SetStateAction<string | undefined>>;
  contextTelemetry: ContextTelemetry | null;
  planStepsBySession: Record<string, PlanStepItem[]>;
  slashCommands: readonly SlashCommandEntry[];

  diffs: readonly ProposedDiffEntry[];
  activeDiffPath?: string;
  setActiveDiffPath: React.Dispatch<React.SetStateAction<string | undefined>>;
  editorTabs: readonly OpenEditorTab[];
  setEditorTabs: React.Dispatch<React.SetStateAction<OpenEditorTab[]>>;
  activeEditorPath?: string;
  setActiveEditorPath: React.Dispatch<React.SetStateAction<string | undefined>>;
  canvases: readonly CanvasSurfaceItem[];
  activeCanvasId?: string;
  setActiveCanvasId: React.Dispatch<React.SetStateAction<string | undefined>>;
  checkpoints: readonly DesktopCheckpointRecord[];
  setCheckpoints: React.Dispatch<React.SetStateAction<DesktopCheckpointRecord[]>>;
  rewindScope: RewindScope;
  setRewindScope: React.Dispatch<React.SetStateAction<RewindScope>>;
  canRedo: boolean;
  previewEnabled: boolean;
  setPreviewEnabled: React.Dispatch<React.SetStateAction<boolean>>;
  attachedTaskLog: AttachedTaskLog | null;
  setAttachedTaskLog: React.Dispatch<React.SetStateAction<AttachedTaskLog | null>>;

  openInspectorTabs: readonly InspectorTabItem[];
  activeInspectorTabId: string | null;
  openInspectorTab: (tab: InspectorTabItem) => void;
  handleSelectInspectorTabItem: (tabId: string) => void;
  handleCloseInspectorTabItem: (tabId: string) => void;
  inspectedSubagent: {
    childSessionId: string;
    role: string;
    prompt?: string;
    loading?: boolean;
    turns: readonly TurnView[];
  } | null;
  handleLoadSubagentTurns: (childSessionId: string) => Promise<void>;
  handleInspectSubagent: (childSessionId: string, role: string, prompt?: string) => void;

  backgroundPermission: PendingPermissionPrompt | null;
  activeApproval: PendingPermissionPrompt | null;
  installConfirmation: InstallDeepLinkConfirmation | null;
  setInstallConfirmation: React.Dispatch<React.SetStateAction<InstallDeepLinkConfirmation | null>>;

  marketplaceCatalog: readonly MarketplaceCatalogItem[];
  marketplaceRegistries: readonly MarketplaceRegistryRecord[];
  registeredAgents: readonly RegisteredAgentSummary[];
  skills: readonly SkillSummary[];
  mcpServers: readonly McpServerSummary[];
  spaces: readonly SpaceSummary[];
  cronJobs: readonly CronJobRecord[];
  allTasks: readonly TaskRecord[];
  runningTasksCount: number;
  setGlobalTasks: React.Dispatch<React.SetStateAction<TaskRecord[]>>;
  daemonLogs: readonly DaemonLogRecord[];
  providerSecrets: readonly ProviderSecretStatus[];
  setProviderSecrets: React.Dispatch<React.SetStateAction<ProviderSecretStatus[]>>;
  keychainAvailable: boolean;
  globalShortcut: string;
  setGlobalShortcut: React.Dispatch<React.SetStateAction<string>>;
  keybindings: Record<KeybindingCommandId, string>;
  keybindingConflicts: readonly KeybindingConflict[];
  invalidKeybindings: ReadonlyArray<{ command: string; chord: string; reason: string }>;
  activeRoomSpaceId: string | null;
  roomAwareness: readonly RoomAwarenessEntry[];
  roomApprovals: readonly RoomApprovalRecord[];
  onJoinSpaceRoom: (space: SpaceSummary) => Promise<{
    spaceId: string;
    snapshot: number[];
    awareness: RoomAwarenessEntry[];
    approvals: RoomApprovalRecord[];
  } | null>;
  onResolveRoomApproval: (
    spaceId: string,
    approvalId: string,
    decision: "allow" | "deny",
  ) => Promise<void>;

  toasts: readonly ToastItem[];
  pushToast: (title: string, options?: { message?: string; tone?: ToastTone }) => void;
  dismissToast: (id: string) => void;

  updateSettings: (patch: Partial<WorkbenchSettings>) => void;
  resetSettings: () => void;
  openInspector: (tab?: InspectorTab) => void;
  closeInspector: () => void;
  toggleInspector: () => void;
  toggleFocusReview: () => void;
  connectToDaemon: (url: string, token?: string, uiCapToken?: string) => Promise<void>;
  setDaemonUrl: React.Dispatch<React.SetStateAction<string>>;
  refreshWorkspaceData: () => Promise<void>;
  refreshSettingsData: () => Promise<void>;
  setTimelineStore: React.Dispatch<React.SetStateAction<TimelineStoreState>>;
  setSessions: React.Dispatch<React.SetStateAction<DesktopSessionRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string>>;

  handleSelectSession: (sessionId: string) => void;
  handleNewSession: (
    env?: "local" | "worktree" | "cloud",
    targetWorkspaceDir?: string,
    standalone?: boolean,
  ) => Promise<void>;
  handleDeleteSession: (sessionId: string) => Promise<void>;
  handleSendPrompt: (
    overridePrompt?: string,
    overrideQueueMode?: "followUp" | "steer",
  ) => Promise<void>;
  handleRunUserCommand: (command: string) => Promise<void>;
  handleCancelTurn: () => Promise<void>;
  handleResolvePermission: (
    requestId: string,
    decision: PermissionDecision,
    scope?: string,
  ) => Promise<void>;
  handleSaveFileEdit: (filePath: string, content: string) => Promise<boolean>;
  handleResolveHunk: (
    filePath: string,
    hunkId: string,
    resolution: "accepted" | "rejected",
    comment?: string,
  ) => Promise<void>;
  handleRemoveProject: (projectPath: string) => Promise<void>;
  handleOpenFile: (filePath: string) => Promise<void>;
  handleRewind: (checkpointId: string, scopeOverride?: RewindScope) => Promise<void>;
  handleRedo: () => Promise<void>;
  handleForkFromCheckpoint: (checkpointId: string) => Promise<void>;
  handlePickWorkspace: () => Promise<void>;
  handleOpenSidecar: (uri: string) => void;

  diffTotals: { additions: number; deletions: number };
  overviewSubagents: readonly OverviewSubagentEntry[];
  overviewBackgroundTasks: readonly TaskRecord[];
  overviewArtifacts: readonly OverviewArtifactEntry[];
}

export function WorkbenchLayout(props: WorkbenchLayoutProps): React.JSX.Element {
  const {
    settings,
    isMac,
    breakpoint,
    daemonUrl,
    daemonManaged,
    connectionState,
    cloudSpacesAvailable,
    clientRef,
    sidebarVisible,
    setSidebarVisible,
    inspectorVisible,
    setInspectorVisible,
    liveInspectorWidth,
    setLiveInspectorWidth,
    bottomVisible,
    setBottomVisible,
    setFocusReviewMode,
    focusReviewMode,
    settingsOpen,
    setSettingsOpen,
    settingsCategory,
    setSettingsCategory,
    inspectorTab,
    setInspectorTab,
    bottomTab,
    setBottomTab,
    paletteOpen,
    setPaletteOpen,
    tasksDrawerOpen,
    setTasksDrawerOpen,
    onboardingOpen,
    setOnboardingOpen,
    workspaceDir,
    projects,
    gitStatus,
    fsTree,
    sessions,
    activeSession,
    activeSessionId,
    activeSessionRef,
    sessionStates,
    timelineStore,
    activeTurns,
    isRunning,
    promptDraft,
    setPromptDraft,
    attachedFiles,
    setAttachedFiles,
    mode,
    approvalModes,
    setMode,
    modelId,
    setModelId,
    availableModels,
    effort,
    setEffort,
    planMode,
    setPlanMode,
    queueMode,
    setQueueMode,
    newThreadEnv,
    setNewThreadEnv,
    statusNote,
    setStatusNote,
    contextTelemetry,
    planStepsBySession,
    slashCommands,
    diffs,
    activeDiffPath,
    setActiveDiffPath,
    editorTabs,
    setEditorTabs,
    activeEditorPath,
    setActiveEditorPath,
    canvases,
    activeCanvasId,
    setActiveCanvasId,
    checkpoints,
    setCheckpoints,
    rewindScope,
    setRewindScope,
    canRedo,
    previewEnabled,
    setPreviewEnabled,
    attachedTaskLog,
    setAttachedTaskLog,
    openInspectorTabs,
    activeInspectorTabId,
    openInspectorTab,
    handleSelectInspectorTabItem,
    handleCloseInspectorTabItem,
    inspectedSubagent,
    handleLoadSubagentTurns,
    handleInspectSubagent,
    backgroundPermission,
    activeApproval,
    installConfirmation,
    setInstallConfirmation,
    marketplaceCatalog,
    marketplaceRegistries,
    registeredAgents,
    skills,
    mcpServers,
    spaces,
    cronJobs,
    allTasks,
    runningTasksCount,
    setGlobalTasks,
    daemonLogs,
    providerSecrets,
    setProviderSecrets,
    keychainAvailable,
    globalShortcut,
    setGlobalShortcut,
    keybindings,
    keybindingConflicts,
    invalidKeybindings,
    activeRoomSpaceId,
    roomAwareness,
    roomApprovals,
    onJoinSpaceRoom,
    onResolveRoomApproval,
    toasts,
    pushToast,
    dismissToast,
    updateSettings,
    resetSettings,
    openInspector,
    closeInspector,
    toggleInspector,
    toggleFocusReview,
    connectToDaemon,
    setDaemonUrl,
    refreshWorkspaceData,
    refreshSettingsData,
    setTimelineStore,
    setSessions,
    setActiveSessionId,
    handleSelectSession,
    handleNewSession,
    handleDeleteSession,
    handleSendPrompt,
    handleRunUserCommand,
    handleCancelTurn,
    handleResolvePermission,
    handleSaveFileEdit,
    handleResolveHunk,
    handleRemoveProject,
    handleOpenFile,
    handleRewind,
    handleRedo,
    handleForkFromCheckpoint,
    handlePickWorkspace,
    handleOpenSidecar,
    diffTotals,
    overviewSubagents,
    overviewBackgroundTasks,
    overviewArtifacts,
  } = props;

  const [sidebarInboxOpen, setSidebarInboxOpen] = useState(false);
  const [liveBottomHeight, setLiveBottomHeight] = useState(settings.bottomHeight);
  const layoutPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const schedulePanePersist = (patch: Partial<WorkbenchSettings>) => {
    if (layoutPersistTimerRef.current) {
      clearTimeout(layoutPersistTimerRef.current);
    }
    layoutPersistTimerRef.current = setTimeout(() => {
      updateSettings(patch);
    }, 240);
  };

  const startBottomResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = liveBottomHeight;
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(120, Math.min(560, startH + (startY - ev.clientY)));
      setLiveBottomHeight(next);
    };
    const onUp = (ev: MouseEvent) => {
      const finalH = Math.max(120, Math.min(560, startH + (startY - ev.clientY)));
      setLiveBottomHeight(finalH);
      updateSettings({ bottomHeight: Math.round(finalH) });
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const isOverlaySidebar = breakpoint === "compact" || breakpoint === "narrow";

  const subagentInboxItems: SubagentInboxItem[] = overviewSubagents.map((s) => ({
    childSessionId: s.childSessionId,
    role: s.role,
    status: s.status === "failed" ? "failed" : s.status === "completed" ? "completed" : "running",
  }));

  const sidebarElement = sidebarInboxOpen ? (
    <div className="sidebar-inbox-wrap">
      <div className="sidebar-section-header">
        <button
          type="button"
          className="btn btn-sm btn-subtle"
          onClick={() => setSidebarInboxOpen(false)}
        >
          Back to Threads
        </button>
      </div>
      <AgentInboxView
        sessions={sessions}
        sessionStates={sessionStates}
        subagents={subagentInboxItems}
        cronJobs={cronJobs}
        pendingPermission={activeApproval ?? backgroundPermission}
        onOpenSession={(sid) => {
          setSidebarInboxOpen(false);
          handleSelectSession(sid);
        }}
        onInspectDiff={(sid) => {
          setSidebarInboxOpen(false);
          handleSelectSession(sid);
          openInspector("diffs");
        }}
        onResolvePermission={(decision) => {
          const target = activeApproval ?? backgroundPermission;
          if (target) {
            void handleResolvePermission(target.requestId, decision);
          }
        }}
      />
    </div>
  ) : (
    <Sidebar
      sessions={sessions}
      activeSessionId={activeSessionId}
      projects={projects}
      activeWorkspaceDir={workspaceDir}
      sessionStates={sessionStates}
      cronJobs={cronJobs}
      subagentItems={subagentInboxItems}
      inboxCount={(activeApproval || backgroundPermission ? 1 : 0) + runningTasksCount}
      cloudSpacesAvailable={cloudSpacesAvailable}
      onSelectSession={handleSelectSession}
      onDeleteSession={(id) => void handleDeleteSession(id)}
      onRenameSession={(id, nextTitle) => {
        setSessions((prev) =>
          prev.map((s) => (s.id === id ? { ...s, title: nextTitle } : s)),
        );
        pushToast(`Renamed thread to "${nextTitle}"`, { tone: "neutral" });
      }}
      onNewSession={(env, wsDir, standalone) =>
        void handleNewSession(env, wsDir, standalone)
      }
      onAddProject={() => void handlePickWorkspace()}
      onRemoveProject={(path) => void handleRemoveProject(path)}
      onOpenInbox={() => setSidebarInboxOpen(true)}
      onOpenSettings={() => {
        setSettingsCategory("general");
        setSettingsOpen(true);
      }}
      onOpenAutomations={() => {
        setSettingsCategory("automations");
        setSettingsOpen(true);
      }}
      onOpenPlugins={() => {
        setSettingsCategory("extensions");
        setSettingsOpen(true);
      }}
    />
  );

  const inspectorElement = (
    <Inspector
      activeTab={inspectorTab}
      openTabs={openInspectorTabs}
      activeTabId={activeInspectorTabId}
      onSelectInspectorTabItem={handleSelectInspectorTabItem}
      onCloseInspectorTabItem={handleCloseInspectorTabItem}
      compactMode={isOverlaySidebar}
      inspectedSubagent={inspectedSubagent}
      terminalSlot={
        <XtermTerminal
          visible={inspectorVisible && inspectorTab === "terminal"}
          activeTab="pty"
          getPtyWsUrl={(c, r, _cwd, ptyId) =>
            clientRef.current?.getPtyWsUrl(c, r, undefined, ptyId) ??
            `ws://127.0.0.1:18789/ws/pty?cols=${c}&rows=${r}`
          }
          getPtyWsProtocols={() => clientRef.current?.getWsProtocols()}
          workspaceDir={activeSession?.workspaceDir ?? workspaceDir}
          preferences={{
            theme: settings.theme,
            fontSize: settings.terminalFontSize,
            cursorBlink: settings.terminalCursorBlink,
            cursorStyle: settings.terminalCursorStyle,
            scrollback: settings.terminalScrollback,
          }}
          onCreatePty={(cwd) =>
            clientRef.current?.createPty({
              sessionId: activeSessionRef.current,
              cwd,
            }) ?? Promise.resolve(null)
          }
          onRestartPty={(ptyId) =>
            clientRef.current?.restartPty(ptyId) ?? Promise.resolve(false)
          }
          onDeletePty={(ptyId) =>
            clientRef.current?.deletePty(ptyId) ?? Promise.resolve(false)
          }
          onSendSelectionToAgent={(snippet) => {
            setPromptDraft((prev) =>
              prev ? `${prev}\n\n\`\`\`\n${snippet}\n\`\`\`` : `\`\`\`\n${snippet}\n\`\`\``,
            );
            pushToast("Attached terminal selection to composer");
          }}
          onChangeTab={() => {}}
        />
      }
      workspaceDir={workspaceDir}
      gitStatus={gitStatus}
      sessions={sessions}
      sessionStates={sessionStates}
      subagents={subagentInboxItems}
      cronJobs={cronJobs}
      pendingPermission={activeApproval ?? backgroundPermission}
      onRefreshWorkspace={() => void refreshWorkspaceData()}
      onOpenFolder={() => void handlePickWorkspace()}
      onSelectSession={handleSelectSession}
      onResolvePermission={(decision) => {
        const target = activeApproval ?? backgroundPermission;
        if (target) {
          void handleResolvePermission(target.requestId, decision);
        }
      }}
      onOpenSidecar={handleOpenSidecar}
      diffs={diffs}
      activeDiffPath={activeDiffPath}
      autoSaveFiles={settings.autoSaveFiles}
      tree={fsTree}
      tabs={editorTabs}
      activeEditorPath={activeEditorPath}
      editorPreferences={{
        theme: settings.theme,
        fontSize: settings.editorFontSize,
        tabSize: settings.editorTabSize,
        wordWrap: settings.editorWordWrap,
        minimap: settings.editorMinimap,
        lineNumbers: settings.editorLineNumbers,
      }}
      previewUrl={settings.defaultPreviewUrl}
      previewEnabled={previewEnabled}
      canvases={canvases}
      activeCanvasId={activeCanvasId}
      checkpoints={checkpoints}
      rewindScope={rewindScope}
      canRedo={canRedo}
      onSelectTab={setInspectorTab}
      onClose={closeInspector}
      onSelectDiffPath={setActiveDiffPath}
      onResolveHunk={(p, hId, res, c) => void handleResolveHunk(p, hId, res, c)}
      onSaveFileEdit={handleSaveFileEdit}
      onKeepAllDiffs={() => {
        for (const d of diffs) {
          for (const h of d.hunks) {
            if (h.status === "pending") {
              void handleResolveHunk(d.path, h.id, "accepted");
            }
          }
        }
      }}
      onUndoAllDiffs={() => {
        for (const d of diffs) {
          for (const h of d.hunks) {
            if (h.status !== "rejected") {
              void handleResolveHunk(d.path, h.id, "rejected");
            }
          }
        }
      }}
      onCommentToSteerDiff={(path, line, comment) => {
        void handleSendPrompt(
          `In ${path}:${line}, please change: ${comment}`,
          isRunning ? "steer" : "followUp",
        );
      }}
      onOpenFile={(p) => void handleOpenFile(p)}
      onSelectEditorTab={setActiveEditorPath}
      onCloseEditorTab={(p) => {
        setEditorTabs((prev) => prev.filter((t) => t.path !== p));
        if (activeEditorPath === p) setActiveEditorPath(undefined);
      }}
      onChangeEditorContent={(p, content) => {
        setEditorTabs((prev) =>
          prev.map((t) =>
            t.path === p ? { ...t, content, dirty: content !== t.savedContent } : t,
          ),
        );
      }}
      onSaveEditorFile={(p) => {
        const tab = editorTabs.find((t) => t.path === p);
        if (!tab) return;
        void handleSaveFileEdit(p, tab.content).then((ok) => {
          if (ok) {
            setEditorTabs((prev) =>
              prev.map((t) =>
                t.path === p ? { ...t, savedContent: tab.content, dirty: false } : t,
              ),
            );
          }
        });
      }}
      onAttachToAgent={(p) => {
        setAttachedFiles((prev) => (prev.includes(p) ? prev : [...prev, p]));
      }}
      onSelectCanvas={setActiveCanvasId}
      onCanvasRpc={(cid, frame) =>
        clientRef.current?.sendCanvasRpc(cid, frame) ?? Promise.resolve(undefined)
      }
      onCommentToSteerCanvas={(surface, comment) => {
        void handleSendPrompt(
          `Regarding artifact "${surface.title}" (${surface.resourceUri}): ${comment}`,
          isRunning ? "steer" : "followUp",
        );
      }}
      onRewindScopeChange={setRewindScope}
      onRewind={(cpId) => void handleRewind(cpId)}
      onRedo={() => void handleRedo()}
      onFork={(cpId) => void handleForkFromCheckpoint(cpId)}
      onOpenExternal={(url) => void getElectronDesktopBridge()?.openExternal?.(url)}
    />
  );

  const centerColumn = (
    <div className="workbench-center-column">
      <div className="workbench-chat-area">
        <AgentChatPane
          session={activeSession}
          projectName={
            workspaceDir
              ? workspaceDir.split("/").filter(Boolean).pop()
              : undefined
          }
          turns={activeTurns}
          checkpoints={checkpoints}
          gitStatus={gitStatus}
          promptDraft={promptDraft}
          attachedFiles={attachedFiles}
          activeEditorPath={activeEditorPath}
          workspaceDir={workspaceDir}
          files={fsTree}
          diffs={diffs}
          planSteps={planStepsBySession[activeSessionId] ?? []}
          mode={mode}
          approvalModes={APPROVAL_MODES_CONST}
          modelId={modelId}
          availableModels={availableModels}
          effort={effort}
          planMode={planMode}
          queueMode={queueMode}
          environment={newThreadEnv}
          cloudSpacesAvailable={cloudSpacesAvailable}
          isRunning={isRunning}
          contextTelemetry={contextTelemetry}
          slashCommands={slashCommands}
          showThinkingTraces={settings.showThinkingTraces}
          showWelcomePrompts={settings.showWelcomePrompts}
          statusNote={statusNote}
          activeApprovalAnnouncement={
            activeApproval
              ? `Approval required for ${activeApproval.toolName}`
              : undefined
          }
          onSearchWorkspace={(query, kind) =>
            clientRef.current
              ? clientRef.current.searchWorkspace(
                  query,
                  30,
                  kind ?? "files",
                  activeSessionRef.current,
                )
              : Promise.resolve({
                  kind: kind ?? "files",
                  files: [],
                  symbols: [],
                  totalMatched: 0,
                  truncated: false,
                })
          }
          onEnvironmentChange={(env) => {
            if (env === "cloud" && !cloudSpacesAvailable) {
              pushToast("Cloud Spaces unavailable", {
                message: "Configure a cloud gateway to launch cloud threads.",
                tone: "warn",
              });
              return;
            }
            setNewThreadEnv(env);
          }}
          onPromptDraftChange={setPromptDraft}
          onSendPrompt={(p, qm) => void handleSendPrompt(p, qm)}
          onRunUserCommand={(cmd) => void handleRunUserCommand(cmd)}
          onCancelTurn={() => void handleCancelTurn()}
          onAttachFile={(p) =>
            setAttachedFiles((prev) => (prev.includes(p) ? prev : [...prev, p]))
          }
          onRemoveAttachment={(p) =>
            setAttachedFiles((prev) => prev.filter((item) => item !== p))
          }
          onAttachActiveFile={() => {
            if (activeEditorPath) {
              setAttachedFiles((prev) =>
                prev.includes(activeEditorPath)
                  ? prev
                  : [...prev, activeEditorPath],
              );
            }
          }}
          onModeChange={(nextMode) => {
            setMode(nextMode);
            void clientRef.current?.setMode(activeSessionRef.current, nextMode);
          }}
          onModelChange={(nextModel) => {
            setModelId(nextModel);
            void clientRef.current?.setModel(activeSessionRef.current, nextModel);
          }}
          onEffortChange={(nextEffort) => {
            setEffort(nextEffort);
            void clientRef.current?.setEffort(nextEffort, activeSessionRef.current);
          }}
          onPlanModeChange={(nextPlan) => {
            setPlanMode(nextPlan);
            void clientRef.current?.setPlanMode(nextPlan, activeSessionRef.current);
          }}
          onQueueModeChange={setQueueMode}
          onCompactContext={async () => {
            setStatusNote("Compacting context…");
            try {
              const res = await clientRef.current?.compactSession(
                activeSessionRef.current,
              );
              if (res?.compacted) {
                pushToast("Context compacted", {
                  message: `${res.tokensBefore} → ${res.tokensAfter} tokens (${res.tier})`,
                  tone: "success",
                });
              } else {
                pushToast("Nothing to compact yet", { tone: "neutral" });
              }
            } catch (err) {
              pushToast("Compact failed", {
                message: err instanceof Error ? err.message : String(err),
                tone: "danger",
              });
            } finally {
              setStatusNote(undefined);
            }
          }}
          onSlashCommand={(cmd) => {
            const client = clientRef.current;
            if (cmd === "/rewind") {
              openInspector("checkpoints");
            } else if (cmd === "/tasks" || cmd === "/swarm") {
              setTasksDrawerOpen(true);
              if (cmd === "/swarm") {
                pushToast("Swarm & coordinator tasks", {
                  message: "Use spawn_subagent or inspect active tasks here.",
                  tone: "neutral",
                });
              }
            } else if (cmd === "/clear") {
              void handleNewSession("local");
            } else if (cmd === "/fork") {
              void handleForkFromCheckpoint("");
            } else if (cmd === "/redo") {
              void handleRedo();
            } else if (cmd === "/cost") {
              const tel = contextTelemetry;
              const pct = tel?.utilizationPct ?? 0;
              const used = (tel?.inputTokens ?? 0) + (tel?.outputTokens ?? 0);
              const budget = tel?.contextWindow ?? 0;
              const cost =
                typeof tel?.costUsd === "number"
                  ? `$${tel.costUsd.toFixed(4)}`
                  : "$0.0000";
              pushToast("Session usage & cost", {
                message: `${used}/${budget} tokens (${pct}%) · ${cost}`,
                tone: "neutral",
              });
            } else if (cmd === "/help") {
              pushToast("Slash commands & shortcuts", {
                message:
                  "/plan, /act, /compact, /rewind, /fork, /redo, /clear, /tasks, /cost, /mode, /model, /doctor, /handoff · ⌘K palette · ⌘B sidebar",
                tone: "neutral",
              });
            } else if (cmd === "/mode") {
              pushToast("Approval & plan mode", {
                message: `Current: ${mode} (${planMode} mode)`,
                tone: "neutral",
              });
              setSettingsCategory("general");
              setSettingsOpen(true);
            } else if (cmd === "/model") {
              pushToast("Active model", {
                message: modelId,
                tone: "neutral",
              });
              setSettingsCategory("models");
              setSettingsOpen(true);
            } else if (cmd === "/doctor") {
              void (async () => {
                if (!client) {
                  pushToast("Doctor: Offline", {
                    message: "Gateway client is not connected.",
                    tone: "warn",
                  });
                  return;
                }
                try {
                  const [health, mcps] = await Promise.all([
                    client.checkHealth(),
                    client.listMcpServers(),
                  ]);
                  pushToast("Doctor: Runtime healthy", {
                    message: `Gateway ${health.ok ? "ok" : "error"} · Model: ${modelId} · MCP servers: ${mcps.length}`,
                    tone: "success",
                  });
                } catch (err) {
                  pushToast("Doctor check failed", {
                    message: err instanceof Error ? err.message : String(err),
                    tone: "danger",
                  });
                }
              })();
            } else if (cmd === "/handoff") {
              const lastTurn = activeTurns[activeTurns.length - 1];
              const summary = lastTurn?.items
                .filter((i) => i.kind === "agent_message")
                .map((i) => (i.kind === "agent_message" ? i.text : ""))
                .join("\n")
                .slice(0, 400);
              void (async () => {
                await handleNewSession("local");
                if (summary) {
                  setPromptDraft(`Continue from previous thread summary:\n${summary}`);
                }
                pushToast("Created handoff thread", { tone: "success" });
              })();
            } else if (cmd === "/init") {
              void handleSendPrompt(
                "Inspect the workspace structure and initialize or update AGENTS.md and .harness/settings.json if needed.",
              );
            } else {
              void handleSendPrompt(cmd);
            }
          }}
          onNewThread={() => void handleNewSession("local")}
          onOpenFilePath={(p) => void handleOpenFile(p)}
          onOpenCodeRight={(p) => void handleOpenFile(p)}
          onKeepAllDiffs={() => {
            for (const d of diffs) {
              for (const h of d.hunks) {
                if (h.status === "pending") {
                  void handleResolveHunk(d.path, h.id, "accepted");
                }
              }
            }
          }}
          onUndoAllDiffs={() => {
            for (const d of diffs) {
              for (const h of d.hunks) {
                if (h.status !== "rejected") {
                  void handleResolveHunk(d.path, h.id, "rejected");
                }
              }
            }
          }}
          onReviewDiff={(p) => {
            if (p) setActiveDiffPath(p);
            openInspector("diffs");
          }}
          onOpenCanvas={(cid) => {
            setActiveCanvasId(cid);
            openInspector("canvas");
          }}
          onResolvePermission={(reqId, dec, sc) =>
            void handleResolvePermission(reqId, dec, sc)
          }
          onOpenInTerminal={(item: ToolCallTurnItem) => {
            setAttachedTaskLog({
              taskId: item.taskId ?? item.id,
              title: String(item.args?.command ?? item.toolName).slice(0, 32),
              output: item.output ?? item.resultPreview ?? "",
            });
            setBottomVisible(true);
          }}
          onMoveToBackground={(taskId) => {
            void clientRef.current?.backgroundTask(taskId).then(() => {
              pushToast("Moved command to background", { tone: "neutral" });
              void clientRef.current?.listTasks().then(setGlobalTasks);
            });
          }}
          onStopTask={(taskId) => {
            void clientRef.current?.stopTask(taskId).then(() => {
              pushToast("Stopped task", { tone: "warn" });
              void clientRef.current?.listTasks().then(setGlobalTasks);
            });
          }}
          getSubagentTurns={(childId) =>
            timelineStore.get(childId)?.turns ?? []
          }
          onLoadSubagentTurns={(childId) =>
            void handleLoadSubagentTurns(childId)
          }
          onInspectSubagent={handleInspectSubagent}
          onRewindCheckpoint={(cpId, sc) => void handleRewind(cpId, sc)}
          onForkCheckpoint={(cpId) => void handleForkFromCheckpoint(cpId)}
          onCopyText={(txt) => {
            void getElectronDesktopBridge()?.copyToClipboard?.(txt);
            if (!getElectronDesktopBridge() && typeof navigator !== "undefined") {
              void navigator.clipboard?.writeText(txt).catch(() => {});
            }
          }}
          onReviewWorktree={async () => {
            try {
              const info = await clientRef.current?.getWorktreeDiff(
                activeSessionRef.current,
              );
              if (info?.diff) {
                openInspector("diffs");
              }
            } catch {
              // Ignore
            }
          }}
          onMergeWorktree={async () => {
            try {
              const res = await clientRef.current?.mergeWorktree(
                activeSessionRef.current,
              );
              pushToast(
                res?.merged ? "Merged worktree branch" : "Worktree merge conflict",
                { tone: res?.merged ? "success" : "warn" },
              );
            } catch (err) {
              pushToast("Worktree merge failed", {
                message: err instanceof Error ? err.message : String(err),
                tone: "danger",
              });
            }
          }}
          onDiscardWorktree={async () => {
            await clientRef.current?.deleteWorktree(activeSessionRef.current);
            pushToast("Worktree discarded");
          }}
        />
      </div>

      {/* Single persistent Terminal Dock (stays alive via CSS + persists bottomHeight) */}
      <div
        className={`workbench-terminal-slot ${bottomVisible ? "is-open" : "is-closed"}`}
        style={bottomVisible ? { height: `${liveBottomHeight}px` } : undefined}
      >
        {bottomVisible && (
          <div
            className="terminal-resize-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize terminal height"
            onMouseDown={startBottomResize}
          />
        )}
        <XtermTerminal
          visible={bottomVisible}
          activeTab={bottomTab}
          getPtyWsUrl={(c, r, _cwd, ptyId) =>
            clientRef.current?.getPtyWsUrl(c, r, undefined, ptyId) ??
            `ws://127.0.0.1:18789/ws/pty?cols=${c}&rows=${r}`
          }
          getPtyWsProtocols={() => clientRef.current?.getWsProtocols()}
          workspaceDir={activeSession?.workspaceDir ?? workspaceDir}
          preferences={{
            theme: settings.theme,
            fontSize: settings.terminalFontSize,
            cursorBlink: settings.terminalCursorBlink,
            cursorStyle: settings.terminalCursorStyle,
            scrollback: settings.terminalScrollback,
          }}
          attachedTaskLog={attachedTaskLog}
          onCreatePty={(cwd) =>
            clientRef.current?.createPty({
              sessionId: activeSessionRef.current,
              cwd,
            }) ?? Promise.resolve(null)
          }
          onRestartPty={(ptyId) =>
            clientRef.current?.restartPty(ptyId) ?? Promise.resolve(false)
          }
          onDeletePty={(ptyId) =>
            clientRef.current?.deletePty(ptyId) ?? Promise.resolve(false)
          }
          onSendSelectionToAgent={(snippet) => {
            setPromptDraft((prev) =>
              prev ? `${prev}\n\n\`\`\`\n${snippet}\n\`\`\`` : `\`\`\`\n${snippet}\n\`\`\``,
            );
            pushToast("Attached terminal selection to composer");
          }}
          onCloseAttachedTask={() => setAttachedTaskLog(null)}
          onChangeTab={setBottomTab}
          onCloseDock={() => setBottomVisible(false)}
        />
      </div>
    </div>
  );

  return (
    <div className={`workbench-root bp-${breakpoint}`}>
      <TitleBar
        isMac={isMac}
        workspaceDir={workspaceDir}
        threadTitle={activeTurns.length > 0 ? activeSession?.title : null}
        gitStatus={gitStatus}
        connectionState={connectionState}
        sidebarVisible={sidebarVisible}
        inspectorVisible={inspectorVisible}
        inspectorWidthPx={
          inspectorVisible && !isOverlaySidebar ? liveInspectorWidth : 0
        }
        paletteShortcutHint={formatShortcutHint(
          keybindings.command_palette ?? DEFAULT_KEYBINDINGS.command_palette.chord,
          isMac,
        )}
        overviewSlot={
          <>
            <ThreadActionsMenu
              canFork={checkpoints.length > 0}
              onCopyThread={() => {
                const txt = activeTurns
                  .flatMap((t) =>
                    t.items
                      .filter((i) => i.kind === "agent_message")
                      .map((i) => (i.kind === "agent_message" ? i.text : "")),
                  )
                  .join("\n\n");
                if (txt && typeof navigator !== "undefined") {
                  void navigator.clipboard?.writeText(txt).catch(() => {});
                }
                pushToast("Copied thread response", { tone: "neutral" });
              }}
              onFork={() => {
                void handleForkFromCheckpoint("");
              }}
              onPlugins={() => {
                setSettingsCategory("extensions");
                setSettingsOpen(true);
              }}
            />
            <OverviewMenu
              additions={diffTotals.additions}
              deletions={diffTotals.deletions}
              subagents={overviewSubagents}
              backgroundTasks={overviewBackgroundTasks}
              artifacts={overviewArtifacts}
              canvases={canvases}
              onOpenReview={() =>
                openInspectorTab({
                  id: "review",
                  kind: "diffs",
                  title: "Review",
                })
              }
              onOpenFiles={() =>
                openInspectorTab({
                  id: "files",
                  kind: "code",
                  title: "Files",
                })
              }
              onOpenTerminal={() =>
                openInspectorTab({
                  id: "terminal",
                  kind: "terminal",
                  title: "Terminal",
                })
              }
              onOpenPlugins={() => {
                setSettingsCategory("extensions");
                setSettingsOpen(true);
              }}
              onInspectSubagent={(sub) =>
                handleInspectSubagent(sub.childSessionId, sub.role, sub.prompt)
              }
              onInspectTask={async (task) => {
                const out = await clientRef.current?.getTaskOutput(task.id);
                setAttachedTaskLog({
                  taskId: task.id,
                  title: task.title || task.id,
                  output: out?.output ?? "",
                  status: task.status,
                });
                setBottomTab("logs");
                setBottomVisible(true);
              }}
              onOpenArtifact={(art) => {
                if (art.kind === "canvas" && art.canvasId) {
                  setActiveCanvasId(art.canvasId);
                  openInspectorTab({
                    id: `canvas:${art.canvasId}`,
                    kind: "canvas",
                    title: art.title,
                    canvasId: art.canvasId,
                  });
                } else if (art.kind === "file" && art.filePath) {
                  void (async () => {
                    await handleOpenFile(art.filePath!);
                    openInspectorTab({
                      id: `file:${art.filePath}`,
                      kind: "code",
                      title: art.title,
                      filePath: art.filePath,
                    });
                  })();
                }
              }}
              onSeeAllTasks={() => setTasksDrawerOpen(true)}
            />
          </>
        }
        onPickWorkspace={() => void handlePickWorkspace()}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onToggleSidebar={() => setSidebarVisible((v) => !v)}
        onToggleInspector={toggleInspector}
      />

      <div className="workbench-body">
        {settingsOpen ? (
          <SettingsView
            settings={settings}
            activeCategory={settingsCategory}
            workspaceDir={workspaceDir}
            daemonUrl={daemonUrl}
            daemonManaged={daemonManaged}
            mode={mode}
            approvalModes={approvalModes}
            modelId={modelId}
            availableModels={availableModels}
            mcpServers={mcpServers}
            globalShortcut={globalShortcut}
            keychainAvailable={keychainAvailable}
            providerSecrets={providerSecrets}
            daemonLogs={daemonLogs}
            keybindings={keybindings}
            keybindingConflicts={keybindingConflicts}
            invalidKeybindings={invalidKeybindings}
            activeRoomSpaceId={activeRoomSpaceId}
            roomAwareness={roomAwareness}
            roomApprovals={roomApprovals}
            marketplaceCatalog={marketplaceCatalog}
            marketplaceRegistries={marketplaceRegistries}
            registeredAgents={registeredAgents}
            skills={skills}
            spaces={spaces}
            cloudSpacesAvailable={cloudSpacesAvailable}
            cronJobs={cronJobs}
            onSelectCategory={setSettingsCategory}
            onClose={() => setSettingsOpen(false)}
            onUpdateSettings={updateSettings}
            onResetSettings={resetSettings}
            onPickWorkspace={() => void handlePickWorkspace()}
            onSwitchDaemonTarget={(url: string, token?: string, uiCapToken?: string) => {
              setDaemonUrl(url);
              void (async () => {
                let resolvedUiCap = uiCapToken;
                if (!resolvedUiCap) {
                  const conn = await getElectronDesktopBridge()?.getDaemonConnection?.();
                  if (conn?.daemonUrl && conn.uiCapToken) {
                    try {
                      if (new URL(conn.daemonUrl).origin === new URL(url).origin) {
                        resolvedUiCap = conn.uiCapToken;
                      }
                    } catch {
                      // Invalid URL; connectToDaemon will handle
                    }
                  }
                }
                await connectToDaemon(url, token, resolvedUiCap);
              })();
            }}
            onRestartDaemon={async () => {
              const conn = await getElectronDesktopBridge()?.restartDaemon?.(
                workspaceDir ?? undefined,
              );
              if (conn) {
                void connectToDaemon(
                  conn.daemonUrl,
                  conn.daemonToken,
                  conn.uiCapToken,
                );
                pushToast("Daemon restarted", { tone: "success" });
              }
            }}
            onUpdateOllamaHost={async (host) => {
              const bridge = getElectronDesktopBridge();
              if (bridge?.updateOllamaHost) {
                const res = await bridge.updateOllamaHost(host);
                pushToast(
                  res.ok ? "Updated Ollama host" : "Failed to update Ollama host",
                  { message: res.error, tone: res.ok ? "success" : "danger" },
                );
              } else {
                await clientRef.current?.updateOllamaHost(host).catch(() => {});
              }
            }}
            onUpdateOpenAiCompatible={async (baseUrl, apiKey) => {
              const res = await clientRef.current?.updateDaemonSettings({
                openaiCompatibleBaseUrl: baseUrl,
                ...(apiKey ? { openaiCompatibleApiKey: apiKey } : {}),
              });
              pushToast(
                res?.ok
                  ? "Updated OpenAI-Compatible endpoint"
                  : "Failed to update OpenAI-Compatible endpoint",
                { tone: res?.ok ? "success" : "danger" },
              );
            }}
            onModeChange={(nextMode) => {
              setMode(nextMode);
              void clientRef.current?.setMode(activeSessionRef.current, nextMode);
            }}
            onModelChange={(nextModel) => {
              setModelId(nextModel);
              void clientRef.current?.setModel(activeSessionRef.current, nextModel);
            }}
            onChangeGlobalShortcut={async (sc) => {
              const res = await getElectronDesktopBridge()?.setGlobalShortcut?.(sc);
              if (res?.ok) setGlobalShortcut(res.accelerator);
            }}
            onSaveProviderSecret={async (envVar, val) => {
              const bridge = getElectronDesktopBridge();
              if (bridge?.setProviderSecret) {
                await bridge.setProviderSecret(envVar, val);
                const list = await bridge.listProviderSecrets?.();
                if (list) setProviderSecrets(list.secrets);
                pushToast(`Saved ${envVar} (hot-reloaded)`, { tone: "success" });
              } else {
                await clientRef.current?.reloadSecrets({ [envVar]: val });
                setProviderSecrets((prev) =>
                  prev.map((s) =>
                    s.envVar === envVar
                      ? {
                          ...s,
                          configured: true,
                          maskedHint:
                            val.length >= 4 ? `…${val.slice(-4)}` : "stored",
                        }
                      : s,
                  ),
                );
                pushToast(`Saved ${envVar} to daemon`, { tone: "success" });
              }
            }}
            onDeleteProviderSecret={async (envVar) => {
              const bridge = getElectronDesktopBridge();
              if (bridge?.deleteProviderSecret) {
                await bridge.deleteProviderSecret(envVar);
                const list = await bridge.listProviderSecrets?.();
                if (list) setProviderSecrets(list.secrets);
                pushToast(`Removed ${envVar}`);
              } else {
                await clientRef.current?.reloadSecrets({ [envVar]: "" });
                setProviderSecrets((prev) =>
                  prev.map((s) =>
                    s.envVar === envVar
                      ? { ...s, configured: false, maskedHint: undefined }
                      : s,
                  ),
                );
                pushToast(`Removed ${envVar}`);
              }
            }}
            onTestConnection={(payload) =>
              clientRef.current?.testProviderConnection(payload) ??
              Promise.resolve({ ok: false, message: "Daemon offline" })
            }
            onRefreshMarketplace={() => void refreshSettingsData()}
            onInstallPlugin={async (id, scope) => {
              await clientRef.current?.installPlugin({
                id,
                scope,
                projectPath: workspaceDir ?? undefined,
              });
              await refreshSettingsData();
            }}
            onRemovePlugin={async (id, scope) => {
              await clientRef.current?.removePlugin(id, scope);
              await refreshSettingsData();
            }}
            onAddRegistry={async (name, source, scope) => {
              try {
                await clientRef.current?.addRegistry(name, source, scope);
                await refreshSettingsData();
                pushToast(`Added registry "${name}"`, { tone: "success" });
              } catch (err) {
                pushToast("Failed to add registry", {
                  message: err instanceof Error ? err.message : String(err),
                  tone: "danger",
                });
              }
            }}
            onAddMcpServer={async (config) => {
              try {
                await clientRef.current?.addMcpServer(config);
                await refreshSettingsData();
                pushToast(`Connected MCP server "${config.name}"`, { tone: "success" });
                return true;
              } catch (err) {
                pushToast("Failed to add MCP server", {
                  message: err instanceof Error ? err.message : String(err),
                  tone: "danger",
                });
                return false;
              }
            }}
            onRemoveMcpServer={async (name) => {
              try {
                await clientRef.current?.removeMcpServer(name);
                await refreshSettingsData();
                pushToast(`Disconnected MCP server "${name}"`, { tone: "neutral" });
              } catch (err) {
                pushToast("Failed to disconnect MCP server", {
                  message: err instanceof Error ? err.message : String(err),
                  tone: "danger",
                });
              }
            }}
            onRefreshSpaces={() => void refreshSettingsData()}
            onCreateSpace={async (input) => {
              await clientRef.current?.createSpace(input);
              await refreshSettingsData();
            }}
            onDeleteSpace={async (id) => {
              await clientRef.current?.deleteSpace(id);
              await refreshSettingsData();
            }}
            onSelectSpaceSession={(space) => {
              void (async () => {
                const joined = await onJoinSpaceRoom(space);
                const client = clientRef.current;
                if (client) {
                  const existing = sessions.find(
                    (s) => s.metadata?.spaceId === space.spaceId,
                  );
                  if (existing) {
                    handleSelectSession(existing.id);
                  } else {
                    try {
                      const created = await client.createSession({
                        title: `Space: ${space.name}`,
                        workspaceDir: workspaceDir ?? undefined,
                        metadata: {
                          environment: cloudSpacesAvailable ? "cloud" : "local",
                          spaceId: space.spaceId,
                        },
                      });
                      setSessions((prev) => [created, ...prev]);
                      handleSelectSession(created.id);
                    } catch {
                      // Room still joined even if session creation falls back
                    }
                  }
                }
                if (joined) {
                  pushToast(`Connected to Space "${space.name}"`, {
                    message: `${joined.awareness.length} active participant(s)`,
                    tone: "success",
                  });
                }
                setSettingsOpen(false);
              })();
            }}
            onResolveRoomApproval={(spaceId, approvalId, decision) =>
              void onResolveRoomApproval(spaceId, approvalId, decision)
            }
            onRefreshCron={() => void refreshSettingsData()}
            onCreateCronJob={async (job) => {
              await clientRef.current?.createCronJob(job);
              await refreshSettingsData();
            }}
            onRunCronJob={async (id) => {
              try {
                const res = await clientRef.current?.runCronJob(id);
                if (res?.ok === false || res?.result?.skipped) {
                  const reason = res?.result?.reason ?? "precheck_false";
                  pushToast(`Automation skipped (${reason})`, { tone: "warn" });
                } else {
                  pushToast("Triggered automation", { tone: "success" });
                }
              } catch (err) {
                pushToast("Failed to trigger automation", {
                  message: err instanceof Error ? err.message : String(err),
                  tone: "danger",
                });
              }
            }}
            onDeleteCronJob={async (id) => {
              await clientRef.current?.deleteCronJob(id);
              await refreshSettingsData();
            }}
          />
        ) : (
          <div className="workbench-split-host">
            {isOverlaySidebar ? (
              <>
                {sidebarVisible && (
                  <>
                    <div
                      className="sidebar-overlay-scrim"
                      onClick={() => setSidebarVisible(false)}
                    />
                    <div className="sidebar-drawer">{sidebarElement}</div>
                  </>
                )}
                {centerColumn}
                {inspectorVisible && inspectorElement}
              </>
            ) : (
              <Allotment
                proportionalLayout={false}
                onChange={(sizes) => {
                  const leftSize = sizes[0];
                  const rightSize = sizes[2];
                  const patch: Partial<WorkbenchSettings> = {};
                  if (
                    sidebarVisible &&
                    typeof leftSize === "number" &&
                    leftSize >= 156
                  ) {
                    patch.sidebarWidth = Math.round(leftSize);
                  }
                  if (
                    inspectorVisible &&
                    typeof rightSize === "number" &&
                    rightSize > 0
                  ) {
                    setLiveInspectorWidth(rightSize);
                    patch.inspectorWidth = Math.round(rightSize);
                  }
                  if (Object.keys(patch).length > 0) {
                    schedulePanePersist(patch);
                  }
                }}
              >
                <Allotment.Pane
                  visible={sidebarVisible}
                  minSize={220}
                  maxSize={360}
                  preferredSize={settings.sidebarWidth}
                  snap
                >
                  {sidebarElement}
                </Allotment.Pane>

                <Allotment.Pane minSize={focusReviewMode ? 360 : 420}>
                  {centerColumn}
                </Allotment.Pane>

                <Allotment.Pane
                  visible={inspectorVisible}
                  minSize={360}
                  preferredSize={settings.inspectorWidth}
                  snap
                >
                  {inspectorElement}
                </Allotment.Pane>
              </Allotment>
            )}
          </div>
        )}
      </div>

      <TasksDrawer
        tasks={allTasks}
        open={tasksDrawerOpen}
        onToggleOpen={() => setTasksDrawerOpen((v) => !v)}
        onStopTask={(taskId) => {
          void clientRef.current?.stopTask(taskId).then(() => {
            pushToast("Stopped task", { tone: "warn" });
            void clientRef.current?.listTasks().then(setGlobalTasks);
          });
        }}
        onInspectTask={async (task) => {
          const out = await clientRef.current?.getTaskOutput(task.id);
          setAttachedTaskLog({
            taskId: task.id,
            title: task.title || task.id,
            output: out?.output ?? "",
            status: task.status,
          });
          setBottomTab("logs");
          setBottomVisible(true);
          setTasksDrawerOpen(false);
        }}
        onRefresh={() => {
          void clientRef.current?.listTasks().then(setGlobalTasks);
        }}
      />

      <StatusBar
        visible={settings.showDeveloperStatusBar}
        connectionState={connectionState}
        runningTasksCount={runningTasksCount}
        onToggleTerminal={() => setBottomVisible((v) => !v)}
        onOpenTasks={() => setTasksDrawerOpen(true)}
        onOpenPalette={() => setPaletteOpen(true)}
      />

      <CommandPalette
        open={paletteOpen}
        files={fsTree}
        sessions={sessions}
        models={availableModels}
        approvalModes={APPROVAL_MODES_CONST}
        keybindings={keybindings}
        isMac={isMac}
        onClose={() => setPaletteOpen(false)}
        onNewThread={() => void handleNewSession("local")}
        onNewWindow={() => void getElectronDesktopBridge()?.openNewWindow?.()}
        onPickWorkspace={() => void handlePickWorkspace()}
        onToggleSidebar={() => setSidebarVisible((v) => !v)}
        onToggleBottom={() => setBottomVisible((v) => !v)}
        onToggleInspector={toggleInspector}
        onTogglePreview={() => {
          setPreviewEnabled(true);
          openInspector("preview");
        }}
        onOpenCode={() => openInspector("code")}
        onOpenReview={() => openInspector("diffs")}
        onFocusReview={toggleFocusReview}
        onResetLayout={() => {
          setSettingsOpen(false);
          setFocusReviewMode(false);
          setSidebarVisible(true);
          setInspectorVisible(false);
          setBottomVisible(false);
        }}
        onOpenTasks={() => setTasksDrawerOpen(true)}
        onShowDaemonLogs={() => {
          setSettingsCategory("advanced");
          setSettingsOpen(true);
        }}
        onSelectLayout={(preset: LayoutPreset) => {
          setSettingsOpen(false);
          if (preset === "review") openInspector("diffs");
          else if (preset === "ide") {
            openInspector("code");
            setBottomVisible(true);
          } else {
            setInspectorVisible(false);
            setBottomVisible(false);
          }
        }}
        onSelectView={(view) => {
          if (view === "settings") {
            setSettingsCategory("general");
            setSettingsOpen(true);
          } else if (view === "marketplace") {
            setSettingsCategory("extensions");
            setSettingsOpen(true);
          } else if (view === "spaces") {
            setSettingsCategory("environments");
            setSettingsOpen(true);
          } else if (view === "automations") {
            setSettingsCategory("automations");
            setSettingsOpen(true);
          } else if (view === "inbox") {
            setSettingsOpen(false);
            setSidebarVisible(true);
            setSidebarInboxOpen(true);
          } else if (view === "explorer") {
            openInspector("code");
          } else if (view === "git") {
            openInspector("diffs");
          } else {
            setSettingsOpen(false);
          }
        }}
        onSelectSession={handleSelectSession}
        onOpenFile={(p) => void handleOpenFile(p)}
        onSelectModel={(m) => {
          setModelId(m);
          void clientRef.current?.setModel(activeSessionRef.current, m);
        }}
        onSelectMode={(am) => {
          setMode(am);
          void clientRef.current?.setMode(activeSessionRef.current, am);
        }}
      />

      {/* Modal ONLY for background-thread approval requests or deep-link plugin installs */}
      <ApprovalModal
        permissionRequest={backgroundPermission}
        installConfirmation={installConfirmation}
        onResolvePermission={(reqId, decision) =>
          void handleResolvePermission(reqId, decision)
        }
        onConfirmInstall={async (conf) => {
          setInstallConfirmation(null);
          await clientRef.current?.installPlugin({
            id: conf.id,
            scope: (conf.scope as "user" | "project" | "local") ?? "user",
            projectPath: workspaceDir ?? undefined,
          });
          pushToast(`Installed ${conf.id}`, { tone: "success" });
        }}
        onCancelInstall={() => setInstallConfirmation(null)}
      />

      <OnboardingModal
        open={onboardingOpen}
        workspaceDir={workspaceDir}
        ollamaHost={settings.ollamaHost}
        onPickWorkspace={() => void handlePickWorkspace()}
        onSaveProviderKey={async (envVar, val) => {
          await getElectronDesktopBridge()?.setProviderSecret?.(envVar, val);
        }}
        onTestConnection={(payload) =>
          clientRef.current?.testProviderConnection(payload) ??
          Promise.resolve({ ok: false, message: "Daemon offline" })
        }
        onDismiss={() => {
          setOnboardingOpen(false);
          updateSettings({ onboardingDismissed: true });
        }}
      />

      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

const APPROVAL_MODES_CONST: readonly ApprovalMode[] = [
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
];
