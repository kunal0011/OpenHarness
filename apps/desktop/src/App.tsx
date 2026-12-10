import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_LOCAL_DAEMON_URL,
  DaemonClient,
  type ConnectionState,
} from "./lib/daemon-client";
import {
  fetchTauriDaemonConnection,
  listenTauriDeepLinks,
} from "./lib/tauri-bridge";
import type {
  ApprovalMode,
  CanvasSurfaceItem,
  DesktopCheckpointRecord,
  DesktopSessionRecord,
  HarnessEvent,
  InstallDeepLinkConfirmation,
  PendingPermissionPrompt,
  PermissionDecision,
  ProposedDiffEntry,
  RewindScope,
  SubagentInboxItem,
  TerminalLogEntry,
} from "./lib/types";
import { Sidebar, type SessionEnvironment } from "./components/Sidebar";
import { DiffViewer } from "./components/DiffViewer";
import { CanvasHost } from "./components/CanvasHost";
import { TerminalPane } from "./components/TerminalPane";
import { ApprovalModal } from "./components/ApprovalModal";
import { RewindDrawer } from "./components/RewindDrawer";

export type AuxTab = "diffs" | "canvas" | "terminal" | "checkpoints";

export interface ChatMessageItem {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  turnId?: string;
}

export interface AppProps {
  initialDaemonUrl?: string;
  initialSessionId?: string;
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
}: AppProps): React.JSX.Element {
  const clientRef = useRef<DaemonClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new DaemonClient({ baseUrl: initialDaemonUrl });
  }

  const [daemonUrl, setDaemonUrl] = useState(initialDaemonUrl);
  const [daemonToken, setDaemonToken] = useState<string | undefined>(undefined);
  const [tauriResolved, setTauriResolved] = useState<boolean>(false);
  const [connectionState, setConnectionState] =
    useState<ConnectionState>("disconnected");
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
  const [activeTab, setActiveTab] = useState<AuxTab>("diffs");

  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [promptDraft, setPromptDraft] = useState("");
  const [diffs, setDiffs] = useState<ProposedDiffEntry[]>([]);
  const [canvases, setCanvases] = useState<CanvasSurfaceItem[]>([]);
  const [activeCanvasId, setActiveCanvasId] = useState<string | undefined>();
  const [terminalEntries, setTerminalEntries] = useState<TerminalLogEntry[]>([]);
  const [checkpoints, setCheckpoints] = useState<DesktopCheckpointRecord[]>([]);
  const [rewindScope, setRewindScope] = useState<RewindScope>("both");
  const [canRedo, setCanRedo] = useState(false);
  const [subagents, setSubagents] = useState<SubagentInboxItem[]>([]);
  const [pendingPermission, setPendingPermission] =
    useState<PendingPermissionPrompt | null>(null);
  const [installConfirm, setInstallConfirm] =
    useState<InstallDeepLinkConfirmation | null>(null);
  const [statusNote, setStatusNote] = useState<string>("");

  const handleHarnessEvent = useCallback((ev: HarnessEvent) => {
    switch (ev.type) {
      case "turn.started": {
        setMessages((prev) => [
          ...prev,
          {
            id: `asst-${ev.turnId}`,
            role: "assistant",
            text: "",
            turnId: ev.turnId,
          },
        ]);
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
        setTerminalEntries((prev) => [
          ...prev,
          {
            id: ev.toolCallId,
            toolName: ev.toolName,
            status: "running",
            argsPreview: JSON.stringify(ev.args),
            timestamp: ev.timestamp,
          },
        ]);
        break;
      }
      case "tool.call_completed": {
        setTerminalEntries((prev) => {
          const idx = prev.findIndex((item) => item.id === ev.toolCallId);
          const updated: TerminalLogEntry = {
            id: ev.toolCallId,
            toolName: ev.toolName,
            status: ev.ok ? "completed" : "failed",
            output: ev.error ?? ev.resultPreview,
            durationMs: ev.durationMs,
            timestamp: ev.timestamp,
            argsPreview: idx >= 0 ? prev[idx]?.argsPreview : undefined,
          };
          if (idx === -1) return [...prev, updated];
          const copy = [...prev];
          copy[idx] = updated;
          return copy;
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
        setActiveTab("diffs");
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
                  [ev.hunkId]: [...(d.comments?.[ev.hunkId] ?? []), ev.comment],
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
        if (ev.entrypoint !== "inline") {
          setActiveTab("canvas");
        }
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
      default:
        break;
    }
  }, []);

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
      } catch (err) {
        setStatusNote(
          err instanceof Error ? err.message : "Daemon offline — awaiting connection",
        );
      }
    },
    [],
  );

  useEffect(() => {
    let active = true;
    void fetchTauriDaemonConnection().then((conn) => {
      if (!active) return;
      if (conn) {
        setDaemonUrl(conn.url);
        setDaemonToken(conn.token);
      }
      setTauriResolved(true);
    });

    const unlistenDeepLinks = listenTauriDeepLinks((payload) => {
      if (payload.intent === "install") {
        const scope =
          payload.scope === "user" ||
          payload.scope === "project" ||
          payload.scope === "local" ||
          payload.scope === "managed"
            ? payload.scope
            : undefined;
        const params = new URLSearchParams({
          type: payload.kind,
          id: payload.id,
        });
        if (payload.source) params.set("source", payload.source);
        if (scope) params.set("scope", scope);
        setInstallConfirm({
          type: payload.kind,
          id: payload.id,
          ...(payload.source ? { source: payload.source } : {}),
          ...(scope ? { scope } : {}),
          rawUri: `harness://install?${params.toString()}`,
        });
      }
    });

    return () => {
      active = false;
      unlistenDeepLinks();
    };
  }, []);

  useEffect(() => {
    if (!tauriResolved) {
      return;
    }
    const client = clientRef.current!;
    const unsubEvent = client.onEvent(handleHarnessEvent);
    const unsubPerm = client.onPermissionRequest((req) =>
      setPendingPermission(req),
    );
    const unsubConn = client.onConnectionChange(setConnectionState);

    void connectAndHydrate(daemonUrl, activeSessionId, daemonToken);

    return () => {
      unsubEvent();
      unsubPerm();
      unsubConn();
      client.disconnect();
    };
  }, [connectAndHydrate, daemonUrl, daemonToken, tauriResolved, activeSessionId, handleHarnessEvent]);

  const inlineCanvases = useMemo(
    () => canvases.filter((c) => c.entrypoint === "inline"),
    [canvases],
  );

  const handleSubmitPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    const input = promptDraft.trim();
    if (!input) return;
    setPromptDraft("");

    setMessages((prev) => [
      ...prev,
      { id: `user-${Date.now()}`, role: "user", text: input },
    ]);

    if (input.startsWith("/mode ")) {
      const next = input.slice("/mode ".length).trim() as ApprovalMode;
      if (APPROVAL_MODES.includes(next)) {
        await handleModeChange(next);
      }
      return;
    }
    if (input.startsWith("/model ")) {
      const nextModel = input.slice("/model ".length).trim();
      if (nextModel) {
        await handleModelChange(nextModel);
      }
      return;
    }

    try {
      await clientRef.current?.submitTurn(activeSessionId, input);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (last?.role === "system" && last.text.includes(message)) {
          return prev;
        }
        return [
          ...prev,
          {
            id: `sys-${Date.now()}`,
            role: "system",
            text: message,
          },
        ];
      });
    }
  };

  const handleModeChange = async (nextMode: ApprovalMode) => {
    setMode(nextMode);
    try {
      await clientRef.current?.setMode(activeSessionId, nextMode);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleModelChange = async (nextModelId: string) => {
    setModelId(nextModelId);
    try {
      const res = await clientRef.current?.setModel(activeSessionId, nextModelId);
      if (res?.modelId) setModelId(res.modelId);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleNewSession = async (environment: SessionEnvironment) => {
    const title =
      environment === "worktree"
        ? "Worktree Session"
        : environment === "cloud"
          ? "Cloud Space Session"
          : "Local Session";
    try {
      const created = await clientRef.current?.createSession({
        title,
        metadata: { environment },
      });
      if (created) {
        setSessions((prev) => [created, ...prev]);
        setActiveSessionId(created.id);
        setMessages([]);
        clientRef.current?.subscribeSession(created.id);
      }
    } catch {
      const localFallback: DesktopSessionRecord = {
        id: `local-${Date.now()}`,
        title,
        channel: "web",
        workspaceDir: null,
        headEntryId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        metadata: { environment },
      };
      setSessions((prev) => [localFallback, ...prev]);
      setActiveSessionId(localFallback.id);
      setMessages([]);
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
      await clientRef.current?.resolveDiffHunk({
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

  const handleResolvePermission = async (
    requestId: string,
    decision: PermissionDecision,
  ) => {
    setPendingPermission(null);
    try {
      await clientRef.current?.respondPermission(requestId, decision);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConfirmInstall = async (
    confirmation: InstallDeepLinkConfirmation,
  ) => {
    setInstallConfirm(null);
    try {
      const scope =
        confirmation.scope === "project" ||
        confirmation.scope === "local" ||
        confirmation.scope === "managed"
          ? confirmation.scope
          : "user";
      await clientRef.current?.installPlugin({
        id: confirmation.id,
        scope,
      });
      setStatusNote(`Installed ${confirmation.id}`);
    } catch (err) {
      setStatusNote(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="workbench-shell">
      <Sidebar
        sessions={sessions}
        activeSessionId={activeSessionId}
        subagentItems={subagents}
        daemonUrl={daemonUrl}
        onSelectSession={(id) => {
          setActiveSessionId(id);
          clientRef.current?.subscribeSession(id);
        }}
        onNewSession={(env) => void handleNewSession(env)}
        onSwitchDaemonUrl={(nextUrl) => setDaemonUrl(nextUrl)}
      />

      <main className="workbench-main">
        <header className="workbench-header">
          <div className="header-left">
            <span
              className={`conn-dot conn-${connectionState}`}
              title={`Connection: ${connectionState}`}
            />
            <span className="session-pill">{activeSessionId}</span>
            {statusNote && <span className="status-note">{statusNote}</span>}
          </div>

          <div className="header-controls">
            <label className="inline-select-label">
              <span>/mode</span>
              <select
                aria-label="Approval Mode"
                className="select-input"
                value={mode}
                onChange={(e) =>
                  void handleModeChange(e.target.value as ApprovalMode)
                }
              >
                {APPROVAL_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>

            <label className="inline-select-label">
              <span>/model</span>
              <select
                aria-label="Model Selector"
                className="select-input"
                value={modelId}
                onChange={(e) => void handleModelChange(e.target.value)}
              >
                {availableModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </header>

        <div className="workbench-body">
          <section className="chat-pane" aria-label="Conversation">
            <div className="chat-stream">
              {messages.length === 0 ? (
                <div className="pane-empty">
                  Start a turn, use `/mode` or `/model`, or inspect diffs and
                  Plugin Canvases in the auxiliary pane.
                </div>
              ) : (
                messages.map((msg) => (
                  <div key={msg.id} className={`chat-msg chat-msg-${msg.role}`}>
                    <div className="chat-msg-role">{msg.role}</div>
                    <div className="chat-msg-body">{msg.text}</div>
                  </div>
                ))
              )}

              {inlineCanvases.length > 0 && (
                <div className="inline-canvas-strip">
                  <CanvasHost
                    surfaces={inlineCanvases}
                    activeCanvasId={activeCanvasId}
                    onSelectCanvas={setActiveCanvasId}
                    onCanvasRpc={(canvasId, frame) =>
                      clientRef.current?.sendCanvasRpc(canvasId, frame)
                    }
                    onOpenSidecar={(uri) =>
                      setStatusNote(`Sidecar requested: ${uri}`)
                    }
                  />
                </div>
              )}
            </div>

            <form className="composer" onSubmit={(e) => void handleSubmitPrompt(e)}>
              <textarea
                className="composer-input"
                rows={2}
                value={promptDraft}
                onChange={(e) => setPromptDraft(e.target.value)}
                placeholder="Ask Harness or type /mode, /model..."
              />
              <button type="submit" className="btn btn-primary">
                Send
              </button>
            </form>
          </section>

          <aside className="aux-pane" aria-label="Auxiliary Workbench">
            <div className="aux-tabs" role="tablist">
              {(
                [
                  { id: "diffs", label: "Diffs", count: diffs.length },
                  { id: "canvas", label: "Canvas", count: canvases.length },
                  {
                    id: "terminal",
                    label: "Terminal",
                    count: terminalEntries.length,
                  },
                  {
                    id: "checkpoints",
                    label: "Checkpoints",
                    count: checkpoints.length,
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  className={`aux-tab ${activeTab === tab.id ? "active" : ""}`}
                  onClick={() => setActiveTab(tab.id)}
                >
                  <span>{tab.label}</span>
                  {tab.count > 0 && <span className="badge">{tab.count}</span>}
                </button>
              ))}
            </div>

            <div className="aux-content">
              {activeTab === "diffs" && (
                <DiffViewer
                  diffs={diffs}
                  onResolveHunk={(path, hunkId, res, comment) =>
                    void handleResolveHunk(path, hunkId, res, comment)
                  }
                />
              )}
              {activeTab === "canvas" && (
                <CanvasHost
                  surfaces={canvases}
                  activeCanvasId={activeCanvasId}
                  onSelectCanvas={setActiveCanvasId}
                  onCanvasRpc={(canvasId, frame) =>
                    clientRef.current?.sendCanvasRpc(canvasId, frame)
                  }
                  onOpenSidecar={(uri) =>
                    setStatusNote(`Sidecar requested: ${uri}`)
                  }
                />
              )}
              {activeTab === "terminal" && (
                <TerminalPane
                  entries={terminalEntries}
                  onClear={() => setTerminalEntries([])}
                />
              )}
              {activeTab === "checkpoints" && (
                <RewindDrawer
                  checkpoints={checkpoints}
                  scope={rewindScope}
                  canRedo={canRedo}
                  onScopeChange={setRewindScope}
                  onRewind={(cpId, scope) => {
                    void clientRef.current
                      ?.rewindCheckpoint(activeSessionId, cpId, scope)
                      .then((res) => {
                        setCanRedo(Boolean(res.canRedo));
                        return clientRef.current?.listCheckpoints(activeSessionId);
                      })
                      .then((list) => {
                        if (list) setCheckpoints(list);
                      })
                      .catch((err) =>
                        setStatusNote(
                          err instanceof Error ? err.message : String(err),
                        ),
                      );
                  }}
                  onRedo={() => {
                    void clientRef.current
                      ?.submitTurn(activeSessionId, "/rewind redo")
                      .catch(() => {});
                  }}
                  onFork={(cpId) => {
                    void clientRef.current
                      ?.submitTurn(activeSessionId, `/fork ${cpId}`)
                      .catch(() => {});
                  }}
                />
              )}
            </div>
          </aside>
        </div>
      </main>

      <ApprovalModal
        permissionRequest={pendingPermission}
        installConfirmation={installConfirm}
        onResolvePermission={(reqId, decision) =>
          void handleResolvePermission(reqId, decision)
        }
        onConfirmInstall={(conf) => void handleConfirmInstall(conf)}
        onCancelInstall={() => setInstallConfirm(null)}
      />
    </div>
  );
}
