import { Box, Text, render, useApp, useInput, type RenderOptions } from "ink";
import React, { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgentEngine,
  CompactionBudget,
  CompactionPipeline,
  EventBus,
  HarnessEvent,
  LaneScheduler,
  SessionId,
  SessionStoreLike,
  TranscriptTreeLike,
} from "@harness/core";
import type { ShadowGit } from "@harness/storage";
import {
  capturePostTurnSnapshot,
  ensureBaselineSnapshot,
  executeSlashCommand,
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

export interface AppProps {
  engine: AgentEngine;
  eventBus: EventBus;
  sessionId: SessionId;
  workspaceDir: string;
  laneScheduler?: LaneScheduler;
  shadowGit?: ShadowGit;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => TranscriptTreeLike;
  compaction?: CompactionPipeline;
  contextBudget?: CompactionBudget;
  initialPrompt?: string;
  onExit?: () => void;
}

export function App(props: AppProps): React.JSX.Element {
  const {
    engine,
    eventBus,
    workspaceDir,
    laneScheduler,
    shadowGit,
    store,
    tree,
    getTree,
    compaction,
    contextBudget,
    initialPrompt,
    onExit,
  } = props;

  const { exit } = useApp();
  const [activeSessionId, setActiveSessionId] = useState<SessionId>(
    props.sessionId,
  );
  const activeSessionRef = useRef<SessionId>(props.sessionId);
  activeSessionRef.current = activeSessionId;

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

  const appendItem = useCallback((item: Omit<TranscriptItem, "id">) => {
    setItems((prev) => [...prev, { ...item, id: crypto.randomUUID() }]);
  }, []);

  useEffect(() => {
    const unsubscribe = eventBus.subscribe("*", (event: HarnessEvent) => {
      if (event.sessionId !== activeSessionRef.current) {
        return;
      }

      switch (event.type) {
        case "turn.started": {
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
          setStreamingThinking((prev) => prev + event.delta);
          break;
        }
        case "text.delta": {
          streamingTextRef.current += event.delta;
          setStreamingText(streamingTextRef.current);
          break;
        }
        case "tool.call_started": {
          const next: ToolActivity = {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            status: "running",
          };
          activeToolsRef.current = [...activeToolsRef.current, next];
          setActiveTools(activeToolsRef.current);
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

      if (trimmed.startsWith("/")) {
        const res = await executeSlashCommand(trimmed, {
          sessionId: activeSessionRef.current,
          workspaceDir,
          shadowGit,
          store,
          tree,
          getTree,
          compaction,
          eventBus,
          contextBudget,
          onSessionChange: (newSessionId) => {
            activeSessionRef.current = newSessionId;
            setActiveSessionId(newSessionId);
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
          await ensureBaselineSnapshot(shadowGit, workspaceDir);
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
          await capturePostTurnSnapshot(
            shadowGit,
            workspaceDir,
            turnResult.turnId,
          );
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
      compaction,
      contextBudget,
      engine,
      eventBus,
      exit,
      getTree,
      laneScheduler,
      onExit,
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
      <Box borderStyle="round" borderColor="cyan" paddingX={1} justifyContent="space-between">
        <Text bold color="cyan">
          harness
        </Text>
        <Text dimColor>session:{activeSessionId}</Text>
        <Text dimColor>{workspaceDir}</Text>
        <Text color={statusColor} bold>
          [{status}]
        </Text>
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

      <Box borderStyle="single" borderColor="gray" paddingX={1} flexDirection="column">
        <Text>
          <Text color="cyan" bold>
            {">"}{" "}
          </Text>
          {inputBuffer}
        </Text>
        <Text dimColor>
          Enter: send | /undo /redo /compact /handoff /clear /help /exit | Ctrl+C: abort/exit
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
