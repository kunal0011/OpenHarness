import { Box, Text, render, useApp, useInput, type RenderOptions } from "ink";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentEngine,
  ApprovalMode,
  CompactionBudget,
  CompactionPipeline,
  EventBus,
  HarnessEvent,
  LaneScheduler,
  MaybePromise,
  SessionId,
  SessionStoreLike,
  TranscriptTreeLike,
} from "@harness/core";
import { hydrateTurnsFromJsonlEntries } from "@harness/gateway";
import type { ShadowGit } from "@harness/storage";
import {
  capturePostTurnSnapshot,
  ensureBaselineSnapshot,
  executeSlashCommand,
  recordPostTurnCheckpoint,
  type CheckpointManagerLike,
  type MarketplaceManagerLike,
  type SlashCommandContext,
} from "./commands";

export interface ToolActivity {
  toolCallId: string;
  toolName: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  error?: string;
}

export interface TranscriptItem {
  id: string;
  role: "user" | "assistant" | "system" | "error";
  text: string;
  tools?: ToolActivity[];
}

export type ApprovalGrantChoice = "allow_once" | "allow_session" | "deny";

export interface PendingApprovalRequest {
  requestId: string;
  sessionId: SessionId;
  turnId?: string;
  toolName: string;
  args: Record<string, unknown>;
  reason?: string;
}

const APPROVAL_MODE_CYCLE: readonly ApprovalMode[] = [
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
];

export const MAX_TUI_TRANSCRIPT_ITEMS = 500;

interface TreeWithLeaves extends TranscriptTreeLike {
  getLeaves?: () => MaybePromise<Array<{ id: string }>>;
}

async function loadSessionTranscriptItems(
  sessionId: SessionId,
  opts: {
    store?: SessionStoreLike;
    tree?: TranscriptTreeLike;
    getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
    maxItems: number;
  },
): Promise<TranscriptItem[]> {
  const sessionTree = opts.getTree ? await opts.getTree(sessionId) : opts.tree;
  if (!sessionTree) {
    return [];
  }
  const sessionRecord = opts.store ? await opts.store.getSession(sessionId) : null;
  let headEntryId = sessionRecord?.headEntryId ?? null;
  if (!headEntryId) {
    const leaves = await (sessionTree as TreeWithLeaves).getLeaves?.();
    if (leaves && leaves.length > 0) {
      headEntryId = leaves[leaves.length - 1]?.id ?? null;
    }
  }
  if (!headEntryId) {
    return [];
  }
  const branch = await sessionTree.getBranch(headEntryId);
  const turns = hydrateTurnsFromJsonlEntries(sessionId, branch);
  const loaded: TranscriptItem[] = [];
  for (const turn of turns) {
    let turnTools: ToolActivity[] = [];
    for (const item of turn.items) {
      if (item.kind === "user_message") {
        if (turnTools.length > 0) {
          loaded.push({
            id: crypto.randomUUID(),
            role: "assistant",
            text: "",
            tools: turnTools,
          });
          turnTools = [];
        }
        loaded.push({
          id: item.id || crypto.randomUUID(),
          role: "user",
          text: item.text,
        });
      } else if (item.kind === "tool_call") {
        turnTools.push({
          toolCallId: item.toolCallId,
          toolName: item.toolName,
          status:
            item.status === "completed"
              ? "done"
              : item.status === "failed" || item.status === "cancelled"
                ? "error"
                : "running",
          durationMs: item.durationMs,
          error: item.error,
        });
      } else if (item.kind === "agent_message") {
        loaded.push({
          id: item.id || crypto.randomUUID(),
          role: "assistant",
          text: item.text,
          ...(turnTools.length > 0 ? { tools: turnTools } : {}),
        });
        turnTools = [];
      }
    }
    if (turnTools.length > 0) {
      loaded.push({
        id: crypto.randomUUID(),
        role: "assistant",
        text: "",
        tools: turnTools,
      });
    }
  }
  return loaded.length > opts.maxItems
    ? loaded.slice(loaded.length - opts.maxItems)
    : loaded;
}

export interface AppProps {
  engine: AgentEngine;
  eventBus: EventBus;
  sessionId: SessionId;
  workspaceDir: string;
  laneScheduler?: LaneScheduler;
  shadowGit?: ShadowGit;
  checkpointManager?: CheckpointManagerLike;
  marketplaceManager?: MarketplaceManagerLike;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => MaybePromise<TranscriptTreeLike>;
  compaction?: CompactionPipeline;
  contextBudget?: CompactionBudget;
  maxTranscriptItems?: number;
  initialPrompt?: string;
  initialMode?: ApprovalMode;
  initialModelId?: string;
  onModeChange?: SlashCommandContext["onModeChange"];
  onModelChange?: SlashCommandContext["onModelChange"];
  onPermissionResponse?: (
    request: PendingApprovalRequest,
    choice: ApprovalGrantChoice,
  ) => Promise<void> | void;
  pendingApprovals?: PendingApprovalRequest[];
  onExit?: () => void;
}

export function App(props: AppProps): React.JSX.Element {
  const {
    engine,
    eventBus,
    workspaceDir,
    laneScheduler,
    shadowGit,
    checkpointManager,
    marketplaceManager,
    store,
    tree,
    getTree,
    compaction,
    contextBudget,
    initialPrompt,
    initialMode,
    initialModelId,
    onModeChange,
    onModelChange,
    onPermissionResponse,
    pendingApprovals,
    onExit,
  } = props;

  const { exit } = useApp();
  const [activeSessionId, setActiveSessionId] = useState<SessionId>(
    props.sessionId,
  );
  const activeSessionRef = useRef<SessionId>(props.sessionId);
  activeSessionRef.current = activeSessionId;

  const resolvedInitialMode: ApprovalMode =
    initialMode ??
    (typeof (engine as Partial<AgentEngine>).getApprovalMode === "function"
      ? engine.getApprovalMode(props.sessionId)
      : "manual");
  const resolvedInitialModelId: string =
    initialModelId ??
    (typeof (engine as Partial<AgentEngine>).getModelId === "function"
      ? engine.getModelId(props.sessionId)
      : "default");

  const [mode, setMode] = useState<ApprovalMode>(resolvedInitialMode);
  const modeRef = useRef<ApprovalMode>(resolvedInitialMode);
  modeRef.current = mode;

  const [modelId, setModelId] = useState<string>(resolvedInitialModelId);
  const modelIdRef = useRef<string>(resolvedInitialModelId);
  modelIdRef.current = modelId;

  const [approvalQueue, setApprovalQueue] = useState<PendingApprovalRequest[]>(
    [],
  );
  const activeApproval = pendingApprovals?.[0] ?? approvalQueue[0] ?? null;
  const activeApprovalRef = useRef<PendingApprovalRequest | null>(null);
  activeApprovalRef.current = activeApproval;

  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [status, setStatus] = useState<"idle" | "running" | "error">("idle");
  const statusRef = useRef<"idle" | "running" | "error">("idle");
  statusRef.current = status;

  const [inputBuffer, setInputBuffer] = useState<string>("");
  const inputBufferRef = useRef<string>("");

  const [streamingText, setStreamingText] = useState<string>("");
  const streamingTextRef = useRef<string>("");
  const [streamingThinking, setStreamingThinking] = useState<string>("");
  const [activeTools, setActiveTools] = useState<ToolActivity[]>([]);
  const activeToolsRef = useRef<ToolActivity[]>([]);

  const activeControllersRef = useRef<Set<AbortController>>(new Set());
  const pendingTurnsRef = useRef<number>(0);
  const turnDispatchedPromiseRef = useRef<Promise<void>>(Promise.resolve());
  const turnQueueRef = useRef<Promise<void>>(Promise.resolve());
  const initialRanRef = useRef<boolean>(false);

  const maxTranscriptItems = Math.max(
    1,
    props.maxTranscriptItems ?? MAX_TUI_TRANSCRIPT_ITEMS,
  );

  const appendItem = useCallback(
    (item: Omit<TranscriptItem, "id">) => {
      setItems((prev) => {
        const next = [...prev, { ...item, id: crypto.randomUUID() }];
        return next.length > maxTranscriptItems
          ? next.slice(next.length - maxTranscriptItems)
          : next;
      });
    },
    [maxTranscriptItems],
  );

  const applyModeChange = useCallback(
    async (nextMode: ApprovalMode) => {
      try {
        if (onModeChange) {
          const res = await onModeChange(nextMode);
          if (res && typeof res === "object" && res.ok === false) {
            throw new Error(
              res.message ?? `Failed to switch approval mode to ${nextMode}.`,
            );
          }
        } else if (
          typeof (engine as Partial<AgentEngine>).setApprovalMode === "function"
        ) {
          engine.setApprovalMode(nextMode, activeSessionRef.current);
        }
        modeRef.current = nextMode;
        setMode(nextMode);
      } catch (err) {
        appendItem({
          role: "error",
          text: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
    [appendItem, engine, onModeChange],
  );

  const applyModelChange = useCallback(
    async (nextModelId: string) => {
      let resolvedId = nextModelId;
      let outcome:
        | Awaited<ReturnType<NonNullable<SlashCommandContext["onModelChange"]>>>
        | undefined;
      if (onModelChange) {
        outcome = await onModelChange(nextModelId);
        if (outcome && typeof outcome === "object") {
          if (outcome.ok === false) {
            throw new Error(
              outcome.message ?? `Failed to switch model to ${nextModelId}.`,
            );
          }
          if (outcome.modelId) {
            resolvedId = outcome.modelId;
          }
        }
      } else if (typeof (engine as Partial<AgentEngine>).setModel === "function") {
        engine.setModel(nextModelId, activeSessionRef.current);
        resolvedId =
          typeof (engine as Partial<AgentEngine>).getModelId === "function"
            ? engine.getModelId(activeSessionRef.current)
            : nextModelId;
      }
      modelIdRef.current = resolvedId;
      setModelId(resolvedId);
      return outcome;
    },
    [engine, onModelChange],
  );

  useEffect(() => {
    let sawV2TextDelta = false;
    let sawV2ThinkingDelta = false;

    const unsubscribe = eventBus.subscribe("*", (event: HarnessEvent) => {
      if (event.sessionId !== activeSessionRef.current) {
        return;
      }

      switch (event.type) {
        case "turn.started": {
          sawV2TextDelta = false;
          sawV2ThinkingDelta = false;
          statusRef.current = "running";
          setStatus("running");
          streamingTextRef.current = "";
          setStreamingText("");
          setStreamingThinking("");
          activeToolsRef.current = [];
          setActiveTools([]);
          break;
        }
        case "thinking.delta": {
          if (!sawV2ThinkingDelta) {
            setStreamingThinking((prev) => prev + event.delta);
          }
          break;
        }
        case "text.delta": {
          if (!sawV2TextDelta) {
            streamingTextRef.current += event.delta;
            setStreamingText(streamingTextRef.current);
          }
          break;
        }
        case "item.started": {
          const item = event.item;
          if (item.kind === "tool_call") {
            const exists = activeToolsRef.current.some(
              (t) => t.toolCallId === item.toolCallId,
            );
            if (!exists) {
              const next: ToolActivity = {
                toolCallId: item.toolCallId,
                toolName: item.toolName,
                status: "running",
              };
              activeToolsRef.current = [...activeToolsRef.current, next];
              setActiveTools(activeToolsRef.current);
            }
          }
          break;
        }
        case "item.delta": {
          if (event.field === "text") {
            if (!sawV2TextDelta) {
              sawV2TextDelta = true;
            }
            streamingTextRef.current += event.delta;
            setStreamingText(streamingTextRef.current);
          } else if (event.field === "summary" || event.field === "raw") {
            if (!sawV2ThinkingDelta) {
              sawV2ThinkingDelta = true;
            }
            setStreamingThinking((prev) => prev + event.delta);
          }
          break;
        }
        case "item.updated": {
          const patch = event.patch as Partial<{
            toolCallId?: string;
            status?: string;
            durationMs?: number;
            error?: string;
          }>;
          if (patch.toolCallId) {
            const statusVal: ToolActivity["status"] =
              patch.status === "completed"
                ? "done"
                : patch.status === "failed" || patch.status === "cancelled"
                  ? "error"
                  : "running";
            activeToolsRef.current = activeToolsRef.current.map((tool) =>
              tool.toolCallId === patch.toolCallId
                ? {
                    ...tool,
                    status: statusVal,
                    durationMs: patch.durationMs ?? tool.durationMs,
                    error: patch.error ?? tool.error,
                  }
                : tool,
            );
            setActiveTools(activeToolsRef.current);
          }
          break;
        }
        case "item.completed": {
          const item = event.item;
          if (item.kind === "tool_call") {
            const statusVal: ToolActivity["status"] =
              item.status === "completed"
                ? "done"
                : item.status === "failed" || item.status === "cancelled"
                  ? "error"
                  : "running";
            const exists = activeToolsRef.current.some(
              (t) => t.toolCallId === item.toolCallId,
            );
            if (exists) {
              activeToolsRef.current = activeToolsRef.current.map((tool) =>
                tool.toolCallId === item.toolCallId
                  ? {
                      ...tool,
                      status: statusVal,
                      durationMs: item.durationMs ?? tool.durationMs,
                      error: item.error ?? tool.error,
                    }
                  : tool,
              );
            } else {
              activeToolsRef.current = [
                ...activeToolsRef.current,
                {
                  toolCallId: item.toolCallId,
                  toolName: item.toolName,
                  status: statusVal,
                  durationMs: item.durationMs,
                  error: item.error,
                },
              ];
            }
            setActiveTools(activeToolsRef.current);
          } else if (
            item.kind === "agent_message" &&
            streamingTextRef.current.length === 0 &&
            item.text.length > 0
          ) {
            streamingTextRef.current = item.text;
            setStreamingText(item.text);
          }
          break;
        }
        case "step.retrying": {
          appendItem({
            role: "system",
            text: `[retry] step ${event.stepIndex} attempt ${event.attempt}: ${event.reason}`,
          });
          break;
        }
        case "turn.plan_updated": {
          if (event.steps.length > 0) {
            const summary = event.steps
              .map((s) => `[${s.status}] ${s.title}`)
              .join(" · ");
            appendItem({
              role: "system",
              text: `[plan] ${summary}`,
            });
          }
          break;
        }
        case "tool.call_started": {
          if (
            !activeToolsRef.current.some(
              (t) => t.toolCallId === event.toolCallId,
            )
          ) {
            const next: ToolActivity = {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              status: "running",
            };
            activeToolsRef.current = [...activeToolsRef.current, next];
            setActiveTools(activeToolsRef.current);
          }
          break;
        }
        case "tool.call_completed": {
          activeToolsRef.current = activeToolsRef.current.map((tool) =>
            tool.toolCallId === event.toolCallId
              ? {
                  ...tool,
                  status: event.ok ? "done" : "error",
                  durationMs: event.durationMs,
                  error: event.error,
                }
              : tool,
          );
          setActiveTools(activeToolsRef.current);
          break;
        }
        case "compaction.triggered": {
          appendItem({
            role: "system",
            text: `[compaction:${event.tier}] ${event.tokensBefore} -> ${event.tokensAfter} tokens`,
          });
          break;
        }
        case "session.queued": {
          appendItem({
            role: "system",
            text: `[queued:${event.mode}] depth=${event.queueDepth}`,
          });
          break;
        }
        case "turn.completed": {
          const finalText = streamingTextRef.current;
          const finalTools = activeToolsRef.current;
          if (finalText.length > 0 || finalTools.length > 0) {
            appendItem({
              role: "assistant",
              text: finalText,
              tools: finalTools.length > 0 ? finalTools : undefined,
            });
          }
          streamingTextRef.current = "";
          setStreamingText("");
          setStreamingThinking("");
          activeToolsRef.current = [];
          setActiveTools([]);
          statusRef.current = "idle";
          setStatus("idle");
          break;
        }
        case "turn.failed": {
          if (streamingTextRef.current.length > 0) {
            appendItem({
              role: "assistant",
              text: streamingTextRef.current,
              tools:
                activeToolsRef.current.length > 0
                  ? activeToolsRef.current
                  : undefined,
            });
          }
          appendItem({
            role: "error",
            text: `Turn failed: ${event.error}`,
          });
          streamingTextRef.current = "";
          setStreamingText("");
          setStreamingThinking("");
          activeToolsRef.current = [];
          setActiveTools([]);
          statusRef.current = "error";
          setStatus("error");
          break;
        }
        case "error": {
          appendItem({
            role: "error",
            text: event.message,
          });
          break;
        }
        case "mode.changed": {
          modeRef.current = event.mode;
          setMode(event.mode);
          break;
        }
        case "model.changed": {
          modelIdRef.current = event.modelId;
          setModelId(event.modelId);
          break;
        }
        case "permission.requested": {
          setApprovalQueue((prev) => {
            if (prev.some((req) => req.requestId === event.requestId)) {
              return prev;
            }
            return [
              ...prev,
              {
                requestId: event.requestId,
                sessionId: event.sessionId,
                turnId: event.turnId,
                toolName: event.toolName,
                args: event.args,
                reason: event.reason,
              },
            ];
          });
          break;
        }
        case "permission.resolved": {
          setApprovalQueue((prev) =>
            prev.filter((req) => req.requestId !== event.requestId),
          );
          break;
        }
      }
    });

    return () => {
      unsubscribe();
    };
  }, [appendItem, eventBus]);

  const submitLine = useCallback(
    async (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;

      if (trimmed.startsWith("/") || trimmed.startsWith("!")) {
        const res = await executeSlashCommand(trimmed, {
          sessionId: activeSessionRef.current,
          workspaceDir,
          shadowGit,
          checkpointManager,
          marketplaceManager,
          store,
          tree,
          getTree,
          compaction,
          eventBus,
          contextBudget,
          currentMode: modeRef.current,
          currentModelId: modelIdRef.current,
          onModeChange: async (nextMode) => {
            if (onModeChange) {
              const modeRes = await onModeChange(nextMode);
              if (modeRes && typeof modeRes === "object" && modeRes.ok === false) {
                return modeRes;
              }
            } else if (
              typeof (engine as Partial<AgentEngine>).setApprovalMode ===
              "function"
            ) {
              engine.setApprovalMode(nextMode, activeSessionRef.current);
            }
            modeRef.current = nextMode;
            setMode(nextMode);
            return undefined;
          },
          onModelChange: applyModelChange,
          onSessionChange: async (newSessionId) => {
            activeSessionRef.current = newSessionId;
            setActiveSessionId(newSessionId);
            streamingTextRef.current = "";
            setStreamingText("");
            setStreamingThinking("");
            activeToolsRef.current = [];
            setActiveTools([]);
            setApprovalQueue([]);
            try {
              const reloaded = await loadSessionTranscriptItems(newSessionId, {
                store,
                tree,
                getTree,
                maxItems: maxTranscriptItems,
              });
              setItems(reloaded);
            } catch {
              setItems([]);
            }
          },
        });

        if (res.shouldClear) {
          setItems([]);
        }
        appendItem({
          role: res.ok ? "system" : "error",
          text: res.message,
        });
        if (res.shouldExit) {
          onExit?.();
          exit();
        }
        return;
      }

      const targetSessionId = activeSessionRef.current;
      const isTurnInProgress =
        statusRef.current === "running" || pendingTurnsRef.current > 0;

      if (isTurnInProgress && laneScheduler) {
        await turnDispatchedPromiseRef.current;
        if (laneScheduler.isActive(targetSessionId)) {
          appendItem({ role: "user", text: `[steer] ${trimmed}` });
          void laneScheduler
            .enqueue(targetSessionId, () => trimmed, "steer", {
              payload: trimmed,
            })
            .catch((err: unknown) => {
              appendItem({
                role: "error",
                text: err instanceof Error ? err.message : String(err),
              });
            });
          return;
        }
      }

      const runTurnTask = async () => {
        pendingTurnsRef.current += 1;
        const controller = new AbortController();
        activeControllersRef.current.add(controller);

        let resolveDispatch!: () => void;
        const dispatchGate = new Promise<void>((resolve) => {
          resolveDispatch = resolve;
        });
        turnDispatchedPromiseRef.current = dispatchGate;

        appendItem({ role: "user", text: trimmed });

        try {
          const preTurnCommitHash = await ensureBaselineSnapshot(
            shadowGit,
            workspaceDir,
          );
          if (controller.signal.aborted) {
            resolveDispatch();
            return;
          }
          const turnPromise = engine.runTurn(targetSessionId, trimmed, {
            channel: "tui",
            workspaceDir,
            abortSignal: controller.signal,
            contextBudget,
          });
          resolveDispatch();
          const turnResult = await turnPromise;
          if (controller.signal.aborted) {
            return;
          }
          const postTurnCommitHash = await capturePostTurnSnapshot(
            shadowGit,
            workspaceDir,
            turnResult.turnId,
          );
          await recordPostTurnCheckpoint({
            checkpointManager,
            store,
            sessionId: targetSessionId,
            promptPreview: trimmed,
            preTurnCommitHash,
            postTurnCommitHash,
            workspaceDir,
          });
        } catch (err) {
          resolveDispatch();
          // turn.failed event already appends error item when emitted by AgentEngine;
          // surface pre-turn errors (e.g. snapshot failures) if status didn't transition.
          if (statusRef.current !== "error") {
            appendItem({
              role: "error",
              text: err instanceof Error ? err.message : String(err),
            });
            setStatus("error");
          }
        } finally {
          resolveDispatch();
          activeControllersRef.current.delete(controller);
          pendingTurnsRef.current = Math.max(0, pendingTurnsRef.current - 1);
        }
      };

      if (laneScheduler) {
        await runTurnTask();
      } else {
        const queued = turnQueueRef.current.then(runTurnTask, runTurnTask);
        turnQueueRef.current = queued.then(
          () => undefined,
          () => undefined,
        );
        await queued;
      }
    },
    [
      appendItem,
      applyModelChange,
      checkpointManager,
      compaction,
      contextBudget,
      engine,
      eventBus,
      exit,
      getTree,
      laneScheduler,
      maxTranscriptItems,
      onExit,
      onModeChange,
      shadowGit,
      store,
      tree,
      workspaceDir,
    ],
  );

  useEffect(() => {
    if (initialPrompt && !initialRanRef.current) {
      initialRanRef.current = true;
      void submitLine(initialPrompt);
    }
  }, [initialPrompt, submitLine]);

  const resolveActiveApproval = useCallback(
    (req: PendingApprovalRequest, choice: ApprovalGrantChoice) => {
      setApprovalQueue((prev) =>
        prev.filter((item) => item.requestId !== req.requestId),
      );
      const decision = choice === "deny" ? "deny" : "allow";
      eventBus.emit({
        type: "permission.resolved",
        sessionId: req.sessionId,
        turnId: req.turnId ?? "unknown",
        requestId: req.requestId,
        decision,
        timestamp: Date.now(),
      });
      void Promise.resolve(onPermissionResponse?.(req, choice)).catch(
        (err: unknown) => {
          appendItem({
            role: "error",
            text: err instanceof Error ? err.message : String(err),
          });
        },
      );
    },
    [appendItem, eventBus, onPermissionResponse],
  );

  useInput((input, key) => {
    if (key.ctrl && input.toLowerCase() === "c") {
      if (activeControllersRef.current.size > 0) {
        for (const controller of activeControllersRef.current) {
          controller.abort();
        }
        appendItem({ role: "system", text: "Aborted active turn." });
        return;
      }
      onExit?.();
      exit();
      return;
    }

    const pending = activeApprovalRef.current;
    if (pending && !key.ctrl && !key.meta) {
      const normalized = input.toLowerCase();
      if (normalized === "y") {
        resolveActiveApproval(pending, "allow_once");
        return;
      }
      if (normalized === "s") {
        resolveActiveApproval(pending, "allow_session");
        return;
      }
      if (normalized === "n") {
        resolveActiveApproval(pending, "deny");
        return;
      }
    }

    if (key.tab && key.shift) {
      const idx = APPROVAL_MODE_CYCLE.indexOf(modeRef.current);
      const nextMode =
        APPROVAL_MODE_CYCLE[(idx + 1) % APPROVAL_MODE_CYCLE.length] ?? "manual";
      void applyModeChange(nextMode).catch(() => {
        // Error already surfaced to transcript via applyModeChange
      });
      return;
    }

    if (key.tab) {
      return;
    }

    if (key.backspace || key.delete) {
      inputBufferRef.current = inputBufferRef.current.slice(0, -1);
      setInputBuffer(inputBufferRef.current);
      return;
    }

    if (key.return) {
      const line = inputBufferRef.current;
      inputBufferRef.current = "";
      setInputBuffer("");
      void submitLine(line);
      return;
    }

    if (key.ctrl || key.meta || key.escape) {
      return;
    }

    if (input.includes("\r") || input.includes("\n")) {
      const combined = inputBufferRef.current + input;
      const parts = combined.split(/\r\n|\r|\n/);
      const remainder = parts.pop() ?? "";
      inputBufferRef.current = remainder;
      setInputBuffer(remainder);
      for (const part of parts) {
        if (part.trim().length > 0) {
          void submitLine(part);
        }
      }
      return;
    }

    if (input.length > 0) {
      inputBufferRef.current += input;
      setInputBuffer(inputBufferRef.current);
    }
  });

  const statusColor =
    status === "running" ? "yellow" : status === "error" ? "red" : "green";

  return (
    <Box flexDirection="column" paddingX={1}>
      <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
        <Box justifyContent="space-between">
          <Text bold color="cyan">
            harness
          </Text>
          <Text dimColor>session:{activeSessionId}</Text>
          <Text color={statusColor} bold>
            [{status}]
          </Text>
        </Box>
        <Box justifyContent="space-between">
          <Box gap={1}>
            <Text color="magenta">[{mode}]</Text>
            <Text color="blue">[{modelId}]</Text>
          </Box>
          <Text dimColor>{workspaceDir}</Text>
        </Box>
      </Box>

      <Box flexDirection="column" marginY={1}>
        {items.map((item) => (
          <Box key={item.id} flexDirection="column" marginBottom={1}>
            {item.role === "user" && (
              <Text color="blue" bold>
                {"> "}
                {item.text}
              </Text>
            )}
            {item.role === "assistant" && (
              <Box flexDirection="column">
                {item.tools?.map((tool) => (
                  <Text
                    key={tool.toolCallId}
                    color={tool.status === "error" ? "red" : "green"}
                  >
                    {tool.status === "error" ? "✗" : "✓"} {tool.toolName}
                    {tool.durationMs !== undefined ? ` (${tool.durationMs}ms)` : ""}
                    {tool.error ? `: ${tool.error}` : ""}
                  </Text>
                ))}
                {item.text.length > 0 && <Text>{item.text}</Text>}
              </Box>
            )}
            {item.role === "system" && (
              <Text color="yellow">{item.text}</Text>
            )}
            {item.role === "error" && (
              <Text color="red">{item.text}</Text>
            )}
          </Box>
        ))}

        {status === "running" && (
          <Box flexDirection="column">
            {streamingThinking.length > 0 && (
              <Text dimColor>thinking: {streamingThinking}</Text>
            )}
            {activeTools.map((tool) => (
              <Text
                key={tool.toolCallId}
                color={
                  tool.status === "running"
                    ? "yellow"
                    : tool.status === "error"
                      ? "red"
                      : "green"
                }
              >
                {tool.status === "running"
                  ? "⏳"
                  : tool.status === "error"
                    ? "✗"
                    : "✓"}{" "}
                {tool.toolName}
                {tool.durationMs !== undefined ? ` (${tool.durationMs}ms)` : ""}
                {tool.error ? `: ${tool.error}` : ""}
              </Text>
            ))}
            {streamingText.length > 0 && <Text>{streamingText}</Text>}
          </Box>
        )}
      </Box>

      {activeApproval && (
        <Box
          borderStyle="round"
          borderColor="yellow"
          paddingX={1}
          marginBottom={1}
          flexDirection="column"
        >
          <Text color="yellow" bold>
            Permission requested: {activeApproval.toolName}
          </Text>
          <Text dimColor>Args: {JSON.stringify(activeApproval.args)}</Text>
          {activeApproval.reason && <Text>Reason: {activeApproval.reason}</Text>}
          <Text color="cyan" bold>
            [y] Allow once / [s] Allow session / [n] Deny
          </Text>
        </Box>
      )}

      <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
        <Text>
          <Text color="cyan" bold>
            {">"}{" "}
          </Text>
          {inputBuffer}
        </Text>
        <Text dimColor>
          Enter: send | Shift+Tab: mode | /mode /model /undo /redo /compact /handoff /clear /help /exit | Ctrl+C: abort/exit
        </Text>
      </Box>
    </Box>
  );
}

/**
 * Mounts the interactive Ink TUI and resolves once the app exits.
 */
export async function runInkTui(
  props: AppProps,
  renderOptions?: RenderOptions,
): Promise<void> {
  const instance = render(<App {...props} />, {
    exitOnCtrlC: false,
    ...renderOptions,
  });
  await instance.waitUntilExit();
}
