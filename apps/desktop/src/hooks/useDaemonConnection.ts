import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_LOCAL_DAEMON_URL,
  DaemonClient,
  type ConnectionState,
  type RoomApprovalRecord,
  type RoomAwarenessEntry,
} from "../lib/daemon-client";
import {
  fetchDesktopDaemonConnection,
  getElectronDesktopBridge,
} from "../lib/desktop-bridge";
import {
  hydrateSessionFromLegacyMessages,
  hydrateSessionTurns,
  reduceTimelineEvent,
  type TimelineStoreState,
} from "../lib/turn-items-reducer";
import type { WorkbenchSettings } from "../lib/settings-store";
import type {
  ApprovalMode,
  CanvasSurfaceItem,
  ContextTelemetry,
  CronJobRecord,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  EffortLevel,
  GitStatusInfo,
  HarnessEvent,
  InspectorTab,
  MarketplaceCatalogItem,
  MarketplaceRegistryRecord,
  McpServerSummary,
  PendingPermissionPrompt,
  PlanMode,
  PlanStepItem,
  ProjectEntry,
  ProposedDiffEntry,
  RegisteredAgentSummary,
  SkillSummary,
  SlashCommandEntry,
  SpaceSummary,
  TaskRecord,
  WorkspaceTreeNode,
} from "../lib/types";
import type { ToastTone } from "../components/Toast";

export const DEFAULT_MODELS: readonly string[] = [
  "anthropic/claude-opus-5-5",
  "anthropic/claude-sonnet-5-5",
  "anthropic/claude-sonnet-4-6",
  "anthropic/claude-haiku-4-5",
  "openai/gpt-5",
  "openai/gpt-5-mini",
  "openai/o3",
  "openai/o4-mini",
  "openai/gpt-4o",
  "google/gemini-3.5-flash-lite",
  "google/gemini-3.5-flash",
  "google/gemini-2.5-pro",
  "ollama/inkling-2-mini:UD-Q3_K_XL",
];

function mergeAvailableModels(
  activeModelId: string | undefined,
  discoveredIds: readonly string[] = [],
  existingIds: readonly string[] = DEFAULT_MODELS,
): string[] {
  const curated = new Set<string>(DEFAULT_MODELS);
  const isAllowedModel = (id: string): boolean =>
    curated.has(id) ||
    (id.startsWith("ollama/") && id.toLowerCase().includes("inkling"));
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
    if (id.startsWith("ollama/") && id.toLowerCase().includes("inkling")) {
      push(id);
    }
  }
  for (const id of discoveredIds) {
    if (isAllowedModel(id)) push(id);
  }
  for (const id of existingIds) {
    if (isAllowedModel(id)) push(id);
  }
  for (const id of DEFAULT_MODELS) push(id);
  return ordered;
}

export interface UseDaemonConnectionOptions {
  initialDaemonUrl?: string;
  activeSessionRef: React.MutableRefObject<string>;
  settingsRef: React.MutableRefObject<WorkbenchSettings>;
  timelineStoreRef: React.MutableRefObject<TimelineStoreState>;
  savePersistedProjects: (projects: readonly ProjectEntry[]) => void;
  setSessions: React.Dispatch<React.SetStateAction<DesktopSessionRecord[]>>;
  setActiveSessionId: React.Dispatch<React.SetStateAction<string>>;
  setTimelineStore: React.Dispatch<React.SetStateAction<TimelineStoreState>>;
  setCheckpoints: React.Dispatch<React.SetStateAction<DesktopCheckpointRecord[]>>;
  setWorkspaceDir: React.Dispatch<React.SetStateAction<string | null>>;
  setGitStatus: React.Dispatch<React.SetStateAction<GitStatusInfo>>;
  setProjects: React.Dispatch<React.SetStateAction<ProjectEntry[]>>;
  setFsTree: React.Dispatch<React.SetStateAction<WorkspaceTreeNode[]>>;
  setMode: React.Dispatch<React.SetStateAction<ApprovalMode>>;
  setModelId: React.Dispatch<React.SetStateAction<string>>;
  setAvailableModels: React.Dispatch<React.SetStateAction<string[]>>;
  setEffort: React.Dispatch<React.SetStateAction<EffortLevel>>;
  setPlanMode: React.Dispatch<React.SetStateAction<PlanMode>>;
  setContextTelemetry: React.Dispatch<React.SetStateAction<ContextTelemetry | null>>;
  setPlanStepsBySession: React.Dispatch<React.SetStateAction<Record<string, PlanStepItem[]>>>;
  setDiffs: React.Dispatch<React.SetStateAction<ProposedDiffEntry[]>>;
  setActiveDiffPath: React.Dispatch<React.SetStateAction<string | undefined>>;
  setCanvases: React.Dispatch<React.SetStateAction<CanvasSurfaceItem[]>>;
  setActiveCanvasId: React.Dispatch<React.SetStateAction<string | undefined>>;
  setInspectorTab: React.Dispatch<React.SetStateAction<InspectorTab>>;
  setInspectorVisible: React.Dispatch<React.SetStateAction<boolean>>;
  setPermissionQueue: React.Dispatch<React.SetStateAction<PendingPermissionPrompt[]>>;
  setMarketplaceCatalog: React.Dispatch<React.SetStateAction<MarketplaceCatalogItem[]>>;
  setMarketplaceRegistries: React.Dispatch<React.SetStateAction<MarketplaceRegistryRecord[]>>;
  setRegisteredAgents: React.Dispatch<React.SetStateAction<RegisteredAgentSummary[]>>;
  setSkills: React.Dispatch<React.SetStateAction<SkillSummary[]>>;
  setMcpServers: React.Dispatch<React.SetStateAction<McpServerSummary[]>>;
  setSpaces: React.Dispatch<React.SetStateAction<SpaceSummary[]>>;
  setCronJobs: React.Dispatch<React.SetStateAction<CronJobRecord[]>>;
  setGlobalTasks: React.Dispatch<React.SetStateAction<TaskRecord[]>>;
  setSlashCommands: React.Dispatch<React.SetStateAction<SlashCommandEntry[]>>;
  setOnboardingOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pushToast: (title: string, options?: { message?: string; tone?: ToastTone }) => void;
}

export function useDaemonConnection(opts: UseDaemonConnectionOptions) {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const clientRef = useRef<DaemonClient | null>(null);
  const checkpointLoadSeqRef = useRef(0);
  const managedConnRef = useRef<{
    daemonUrl: string;
    daemonToken?: string;
    uiCapToken?: string;
  } | null>(null);
  const uiCapByOriginRef = useRef<Map<string, string>>(new Map());

  const [daemonUrl, setDaemonUrl] = useState(
    opts.initialDaemonUrl ?? DEFAULT_LOCAL_DAEMON_URL,
  );
  const [daemonManaged, setDaemonManaged] = useState(true);
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("disconnected");
  const [cloudSpacesAvailable, setCloudSpacesAvailable] = useState(false);

  // Live multiplayer RoomActor CRDT & presence state (`V4-E09-S01`)
  const [activeRoomSpaceId, setActiveRoomSpaceId] = useState<string | null>(null);
  const [roomAwareness, setRoomAwareness] = useState<RoomAwarenessEntry[]>([]);
  const [roomApprovals, setRoomApprovals] = useState<RoomApprovalRecord[]>([]);
  const [roomSnapshot, setRoomSnapshot] = useState<number[]>([]);
  const [roomYjsUpdates, setRoomYjsUpdates] = useState<
    Array<{ actorId: string; update: number[]; receivedAt: number }>
  >([]);

  const refreshSessionTimeline = useCallback(async (sessionId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const seq = ++checkpointLoadSeqRef.current;

    const [turnsRes, cpList] = await Promise.all([
      client
        .getSessionTurns(sessionId)
        .catch(() => ({ turns: null as null, lastSeq: undefined })),
      client.listCheckpoints(sessionId).catch(() => []),
    ]);
    const { turns, lastSeq } = turnsRes;

    if (
      seq !== checkpointLoadSeqRef.current &&
      optsRef.current.activeSessionRef.current !== sessionId
    ) {
      return;
    }

    if (turns !== null) {
      optsRef.current.setTimelineStore((prev) =>
        hydrateSessionTurns(prev, sessionId, turns, lastSeq),
      );
    } else {
      const legacyMsgs = await client
        .getSessionMessages(sessionId)
        .catch(() => []);
      optsRef.current.setTimelineStore((prev) =>
        hydrateSessionFromLegacyMessages(prev, sessionId, legacyMsgs),
      );
    }

    if (optsRef.current.activeSessionRef.current === sessionId) {
      optsRef.current.setCheckpoints(cpList);
    }
  }, []);

  const refreshWorkspaceData = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const [wsInfo, tree] = await Promise.all([
      client.getWorkspace().catch(() => null),
      client.listFsTree(".", 3).catch(() => []),
    ]);
    if (wsInfo) {
      optsRef.current.setWorkspaceDir(wsInfo.workspaceDir);
      optsRef.current.setGitStatus(wsInfo.git);
      const name =
        wsInfo.workspaceDir.split("/").filter(Boolean).pop() ??
        wsInfo.workspaceDir;
      optsRef.current.setProjects((prev) => {
        if (prev.some((p) => p.path === wsInfo.workspaceDir)) return prev;
        const next = [
          ...prev,
          { path: wsInfo.workspaceDir, name, addedAt: Date.now() },
        ];
        optsRef.current.savePersistedProjects(next);
        return next;
      });
      void getElectronDesktopBridge()?.watchWorkspace?.(wsInfo.workspaceDir);
    }
    optsRef.current.setFsTree(tree);
  }, []);

  const refreshSettingsData = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const [catalog, registries, agents, sk, mcps, sp, crons, tasks, cmds] =
      await Promise.all([
        client.listMarketplaceCatalog().catch(() => []),
        client.listRegistries().catch(() => []),
        client.listAgents().catch(() => []),
        client.listSkills().catch(() => []),
        client.listMcpServers().catch(() => []),
        client.listSpaces().catch(() => []),
        client
          .listCronJobs()
          .catch(() => ({ configured: false, running: false, jobs: [] })),
        client.listTasks().catch(() => []),
        client.listCommands().catch(() => []),
      ]);
    optsRef.current.setMarketplaceCatalog(catalog);
    optsRef.current.setMarketplaceRegistries(registries);
    optsRef.current.setRegisteredAgents(agents);
    optsRef.current.setSkills(sk);
    optsRef.current.setMcpServers(mcps);
    optsRef.current.setSpaces(sp);
    optsRef.current.setCronJobs(crons.jobs ?? []);
    optsRef.current.setGlobalTasks(tasks);
    if (cmds.length > 0) optsRef.current.setSlashCommands(cmds);
  }, []);

  const connectToDaemon = useCallback(
    async (targetUrl: string, token?: string, uiCapToken?: string) => {
      clientRef.current?.disconnect();
      let targetOrigin = targetUrl;
      try {
        targetOrigin = new URL(targetUrl).origin;
      } catch {
        // Fallback to raw target string
      }
      if (uiCapToken) {
        uiCapByOriginRef.current.set(targetOrigin, uiCapToken);
      }
      const managed = managedConnRef.current;
      let sameManagedOrigin = false;
      if (managed) {
        try {
          sameManagedOrigin = new URL(managed.daemonUrl).origin === targetOrigin;
        } catch {
          sameManagedOrigin = managed.daemonUrl === targetUrl;
        }
      }
      const effectiveToken = token ?? (sameManagedOrigin ? managed?.daemonToken : undefined);
      const effectiveUiCap =
        uiCapToken ??
        (sameManagedOrigin ? managed?.uiCapToken : undefined) ??
        uiCapByOriginRef.current.get(targetOrigin);

      const client = new DaemonClient({
        baseUrl: targetUrl,
        token: effectiveToken,
        uiCapToken: effectiveUiCap,
        autoReconnect: true,
      });
      clientRef.current = client;

      client.onConnectionChange((st) => setConnectionState(st));

      client.onPermissionRequest((prompt) => {
        optsRef.current.setPermissionQueue((prev) =>
          prev.some((p) => p.requestId === prompt.requestId)
            ? prev
            : [...prev, prompt],
        );
        if (
          prompt.sessionId !== optsRef.current.activeSessionRef.current &&
          optsRef.current.settingsRef.current.enableNotifications
        ) {
          void getElectronDesktopBridge()?.showNotification?.({
            title: `Approval needed: ${prompt.toolName}`,
            body: prompt.reason || "A background agent thread is waiting for approval.",
            sessionId: prompt.sessionId,
            urgent: true,
          });
        }
      });

      client.onRoomEvent((roomEv) => {
        if (roomEv.type === "room.joined") {
          setActiveRoomSpaceId(roomEv.spaceId);
          setRoomAwareness(roomEv.awareness ?? []);
          setRoomApprovals(roomEv.approvals ?? []);
          setRoomSnapshot(roomEv.snapshot ?? []);
          setRoomYjsUpdates([]);
        } else if (roomEv.type === "room.yjs_updated") {
          setRoomYjsUpdates((prev) => [
            ...prev.slice(-49),
            {
              actorId: roomEv.actorId,
              update: roomEv.update,
              receivedAt: Date.now(),
            },
          ]);
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent("harness:room-yjs-updated", { detail: roomEv }),
            );
          }
        } else if (roomEv.type === "room.awareness_updated") {
          setRoomAwareness((prev) => {
            const filtered = prev.filter(
              (a) => a.actorId !== roomEv.entry.actorId,
            );
            return [...filtered, roomEv.entry];
          });
        } else if (roomEv.type === "room.approval_enqueued") {
          setRoomApprovals((prev) =>
            prev.some((a) => a.approvalId === roomEv.approvalId)
              ? prev
              : [...prev, roomEv.approval],
          );
        } else if (roomEv.type === "room.approval_resolved") {
          setRoomApprovals((prev) =>
            prev.map((a) =>
              a.approvalId === roomEv.approval.approvalId ? roomEv.approval : a,
            ),
          );
        }
      });

      client.onEvent((ev: HarnessEvent) => {
        const cur = optsRef.current;
        cur.setTimelineStore((prev) => reduceTimelineEvent(prev, ev));

        const isActive = ev.sessionId === cur.activeSessionRef.current;

        switch (ev.type) {
          case "permission.requested": {
            cur.setPermissionQueue((prev) =>
              prev.some((p) => p.requestId === ev.requestId)
                ? prev
                : [
                    ...prev,
                    {
                      requestId: ev.requestId,
                      sessionId: ev.sessionId,
                      turnId: ev.turnId,
                      toolCallId: ev.toolCallId,
                      toolName: ev.toolName,
                      args: ev.args,
                      reason: ev.reason,
                    },
                  ],
            );
            if (!isActive && cur.settingsRef.current.enableNotifications) {
              void getElectronDesktopBridge()?.showNotification?.({
                title: `Approval needed: ${ev.toolName}`,
                body: ev.reason || "Action requires approval",
                sessionId: ev.sessionId,
                urgent: true,
              });
            }
            break;
          }
          case "permission.resolved": {
            cur.setPermissionQueue((prev) =>
              prev.filter((p) => p.requestId !== ev.requestId),
            );
            break;
          }
          case "turn.diff_updated": {
            if (isActive && Array.isArray(ev.diffs) && ev.diffs.length > 0) {
              cur.setDiffs((prev) => {
                const map = new Map(prev.map((d) => [d.path, d]));
                for (const d of ev.diffs) {
                  map.set(d.path, {
                    path: d.path,
                    before: d.before ?? "",
                    after: d.after ?? "",
                    unifiedDiff: d.unifiedDiff,
                    hunks: d.hunks,
                  });
                }
                return Array.from(map.values());
              });
              cur.setActiveDiffPath((curr) => curr ?? ev.diffs[0]?.path);
              if (cur.settingsRef.current.autoOpenDiffOnProposal) {
                cur.setInspectorTab("diffs");
                cur.setInspectorVisible(true);
              }
            }
            break;
          }
          case "diff.proposed": {
            if (isActive) {
              cur.setDiffs((prev) => {
                const entry: ProposedDiffEntry = {
                  path: ev.path,
                  before: ev.before,
                  after: ev.after,
                  unifiedDiff: ev.unifiedDiff,
                  hunks: ev.hunks,
                };
                const idx = prev.findIndex((d) => d.path === ev.path);
                if (idx >= 0) {
                  return prev.map((d, i) => (i === idx ? entry : d));
                }
                return [...prev, entry];
              });
              cur.setActiveDiffPath((curr) => curr ?? ev.path);
              if (cur.settingsRef.current.autoOpenDiffOnProposal) {
                cur.setInspectorTab("diffs");
                cur.setInspectorVisible(true);
              }
            }
            break;
          }
          case "canvas.render": {
            if (isActive) {
              cur.setCanvases((prev) => {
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
                if (idx >= 0) return prev.map((c, i) => (i === idx ? item : c));
                return [...prev, item];
              });
              cur.setActiveCanvasId(ev.canvasId);
              if (cur.settingsRef.current.autoOpenDiffOnProposal) {
                cur.setInspectorTab("canvas");
                cur.setInspectorVisible(true);
              }
            }
            break;
          }
          case "plan.updated":
          case "turn.plan_updated": {
            cur.setPlanStepsBySession((prev) => ({
              ...prev,
              [ev.sessionId]: ev.steps,
            }));
            break;
          }
          case "plan_mode.changed": {
            if (isActive) cur.setPlanMode(ev.mode);
            break;
          }
          case "mode.changed": {
            if (isActive) cur.setMode(ev.mode);
            break;
          }
          case "model.changed": {
            if (isActive) {
              cur.setModelId(ev.modelId);
              if (ev.effort) cur.setEffort(ev.effort);
            }
            break;
          }
          case "context.updated": {
            if (isActive) {
              cur.setContextTelemetry({
                inputTokens: ev.inputTokens,
                outputTokens: ev.outputTokens,
                contextWindow: ev.contextWindow,
                utilizationPct: ev.utilizationPct,
                costUsd: ev.costUsd,
              });
            }
            break;
          }
          case "turn.usage_updated": {
            if (isActive) {
              const cacheRead = ev.usage.cacheReadTokens ?? 0;
              const cacheHitPct =
                ev.usage.inputTokens > 0
                  ? (cacheRead / ev.usage.inputTokens) * 100
                  : undefined;
              cur.setContextTelemetry({
                inputTokens: ev.usage.inputTokens,
                outputTokens: ev.usage.outputTokens,
                contextWindow: ev.contextWindow,
                utilizationPct: ev.utilizationPct,
                costUsd: ev.costUsd,
                cacheReadTokens: ev.usage.cacheReadTokens,
                cacheWriteTokens: ev.usage.cacheWriteTokens,
                cacheHitPct,
              });
            }
            break;
          }
          case "session.rewound": {
            void refreshSessionTimeline(ev.sessionId);
            void refreshWorkspaceData();
            break;
          }
          case "checkpoint.created": {
            if (isActive) {
              void client
                .listCheckpoints(ev.sessionId)
                .then(cur.setCheckpoints)
                .catch(() => {});
            }
            break;
          }
          case "turn.completed": {
            void refreshWorkspaceData();
            if (!isActive && cur.settingsRef.current.enableNotifications) {
              cur.pushToast("Background thread completed", { tone: "success" });
              void getElectronDesktopBridge()?.showNotification?.({
                title: "OpenHarness thread completed",
                body: `Session ${ev.sessionId} finished its turn.`,
                sessionId: ev.sessionId,
              });
            }
            break;
          }
          case "task.started":
          case "task.updated":
          case "task.completed": {
            void client.listTasks().then(cur.setGlobalTasks).catch(() => {});
            break;
          }
          default:
            break;
        }
      });

      try {
        await client.connect(undefined);

        const [health, sessList, modeState, modelState] = await Promise.all([
          client.checkHealth().catch(() => null),
          client.listSessions().catch(() => []),
          client.getModeState().catch(() => null),
          client.getModelState().catch(() => null),
        ]);

        const cur = optsRef.current;
        setCloudSpacesAvailable(Boolean(health?.capabilities?.cloudSpaces));
        if (modeState) cur.setMode(modeState.mode);
        if (modelState) {
          cur.setModelId(modelState.modelId);
          if (modelState.effort) cur.setEffort(modelState.effort);
          if (modelState.planMode) cur.setPlanMode(modelState.planMode);
          const merged = mergeAvailableModels(
            modelState.modelId,
            modelState.models.map((m) => m.id),
          );
          cur.setAvailableModels(merged);
          if (
            modelState.models.length === 0 &&
            !cur.settingsRef.current.onboardingDismissed
          ) {
            cur.setOnboardingOpen(true);
          }
        }

        // Propagate persisted autoCheckpoints setting to daemon on connect
        void client.updateDaemonSettings({
          autoCheckpoints: cur.settingsRef.current.autoCheckpoints,
        });

        if (sessList.length > 0) {
          cur.setSessions(sessList);
          const targetSid = sessList.some(
            (s) => s.id === cur.activeSessionRef.current,
          )
            ? cur.activeSessionRef.current
            : sessList[0]!.id;
          cur.setActiveSessionId(targetSid);
          const hasLiveRunning = (
            cur.timelineStoreRef.current.get(targetSid)?.turns ?? []
          ).some((t) => t.status === "running");
          if (!hasLiveRunning) {
            await refreshSessionTimeline(targetSid);
          }
        }

        await Promise.all([refreshWorkspaceData(), refreshSettingsData()]);
      } catch {
        setConnectionState("disconnected");
      }
    },
    [refreshSessionTimeline, refreshSettingsData, refreshWorkspaceData],
  );

  // Initial daemon connection bootstrap
  useEffect(() => {
    let mounted = true;
    void fetchDesktopDaemonConnection().then((conn) => {
      if (!mounted) return;
      if (conn) {
        managedConnRef.current = {
          daemonUrl: conn.daemonUrl,
          daemonToken: conn.daemonToken,
          uiCapToken: conn.uiCapToken,
        };
        setDaemonUrl(conn.daemonUrl);
        setDaemonManaged(conn.managed);
        if (conn.workspaceDir) {
          optsRef.current.setWorkspaceDir(conn.workspaceDir);
        }
        void connectToDaemon(conn.daemonUrl, conn.daemonToken, conn.uiCapToken);
      } else if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        const queryUrl = params.get("daemonUrl")?.trim();
        const queryToken = params.get("token")?.trim() || undefined;
        const queryUiCap = params.get("uiCap")?.trim() || undefined;
        const target =
          optsRef.current.initialDaemonUrl ??
          queryUrl ??
          DEFAULT_LOCAL_DAEMON_URL;
        setDaemonUrl(target);
        setDaemonManaged(false);
        void connectToDaemon(target, queryToken, queryUiCap);
      }
    });

    return () => {
      mounted = false;
      clientRef.current?.disconnect();
    };
  }, [connectToDaemon]);

  const joinSpaceRoom = useCallback(async (space: SpaceSummary) => {
    const client = clientRef.current;
    if (!client) return null;
    try {
      const joined = await client.joinRoom(space.spaceId);
      setActiveRoomSpaceId(joined.spaceId);
      setRoomAwareness(joined.awareness);
      setRoomApprovals(joined.approvals);
      setRoomSnapshot(joined.snapshot);
      setRoomYjsUpdates([]);
      void client.sendRoomAwareness(space.spaceId, {
        status: "active",
        view: "desktop",
      });
      return joined;
    } catch (err) {
      optsRef.current.pushToast("Failed to join Space room", {
        message: err instanceof Error ? err.message : String(err),
        tone: "danger",
      });
      return null;
    }
  }, []);

  const resolveRoomApproval = useCallback(
    async (spaceId: string, approvalId: string, decision: "allow" | "deny") => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const updated = await client.resolveRoomApproval(
          spaceId,
          approvalId,
          decision,
        );
        if (updated) {
          setRoomApprovals((prev) =>
            prev.map((a) =>
              a.approvalId === updated.approvalId ? updated : a,
            ),
          );
        }
      } catch (err) {
        optsRef.current.pushToast("Failed to resolve room approval", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
      }
    },
    [],
  );

  const sendRoomYjsUpdate = useCallback(
    async (spaceId: string, update: number[] | string) => {
      const client = clientRef.current;
      if (!client) return null;
      try {
        const res = await client.sendRoomYjsUpdate(spaceId, update);
        if (res.applied && Array.isArray(res.stateVector)) {
          setRoomSnapshot(res.stateVector);
        }
        return res;
      } catch (err) {
        optsRef.current.pushToast("Failed to sync room CRDT update", {
          message: err instanceof Error ? err.message : String(err),
          tone: "danger",
        });
        return null;
      }
    },
    [],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleSend = (ev: Event) => {
      const detail = (ev as CustomEvent<{ spaceId?: string; update?: number[] | string }>).detail;
      if (!detail?.spaceId || detail.update === undefined) return;
      void sendRoomYjsUpdate(detail.spaceId, detail.update);
    };
    window.addEventListener("harness:room-yjs-send", handleSend);
    return () => window.removeEventListener("harness:room-yjs-send", handleSend);
  }, [sendRoomYjsUpdate]);

  return {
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
    roomSnapshot,
    roomYjsUpdates,
    joinSpaceRoom,
    sendRoomYjsUpdate,
    resolveRoomApproval,
  };
}
