import type { ModelMessage } from "ai";
import {
  CompactionPipeline,
  estimateMessageTokens,
  type ApprovalMode,
  type CompactionBudget,
  type CompactionResult,
  type EventBus,
  type RewindScope,
  type SessionId,
  type SessionStoreLike,
  type TranscriptTreeLike,
} from "@harness/core";
import type {
  CheckpointRecord,
  CreateCheckpointInput,
  ForkCheckpointResult,
  RewindResult,
  ShadowGit,
  UndoRedoResult,
} from "@harness/storage";

/** Structural interface matching `@harness/storage` `CheckpointManager`. */
export interface CheckpointManagerLike {
  createCheckpoint?(input: CreateCheckpointInput): Promise<CheckpointRecord>;
  listCheckpoints(sessionId: SessionId): CheckpointRecord[];
  rewind(
    sessionId: SessionId,
    targetCheckpointId: string,
    scope?: RewindScope,
  ): Promise<RewindResult>;
  redoRewind(sessionId: SessionId, scope?: RewindScope): Promise<RewindResult>;
  forkFromCheckpoint(
    sessionId: SessionId,
    targetCheckpointId: string,
    newTitle?: string,
  ): Promise<ForkCheckpointResult>;
}

/** Summary of a registered marketplace returned by {@link MarketplaceManagerLike}. */
export interface MarketplaceListItem {
  name: string;
  source: unknown;
  installLocation: string;
  lastUpdated: string;
  pluginCount?: number;
}

/** Catalog search entry returned by {@link MarketplaceManagerLike}. */
export interface CatalogSearchItem {
  pluginId: string;
  marketplace: string;
  entry: {
    name: string;
    description?: string;
    version?: string;
    category?: string;
    tags?: string[];
  };
  installed?: boolean;
  blocked?: boolean;
}

/** Installed plugin entry returned by {@link MarketplaceManagerLike}. */
export interface InstalledPluginListItem {
  pluginId: string;
  scope: string;
  projectPath?: string;
  installPath: string;
  version: string;
  sha256?: string;
}

/** Structural interface matching `@harness/extensibility` `MarketplaceManager`. */
export interface MarketplaceManagerLike {
  listMarketplaces(): Promise<MarketplaceListItem[]> | MarketplaceListItem[];
  searchCatalog(
    query?: string,
    filters?: { category?: string; marketplace?: string; tag?: string },
  ): Promise<CatalogSearchItem[]> | CatalogSearchItem[];
  installPlugin(
    pluginId: string,
    opts?: {
      scope?: "managed" | "user" | "project" | "local";
      projectPath?: string;
    },
  ): Promise<unknown>;
  removePlugin(
    pluginId: string,
    opts?: {
      scope?: "managed" | "user" | "project" | "local";
      projectPath?: string;
    },
  ): Promise<unknown>;
  listInstalled(filter?: {
    scope?: "managed" | "user" | "project" | "local";
    projectPath?: string;
  }): Promise<InstalledPluginListItem[]> | InstalledPluginListItem[];
}

/** Supported interactive and RPC slash commands. */
export type SlashCommandName =
  | "/undo"
  | "/redo"
  | "/rewind"
  | "/fork"
  | "/compact"
  | "/handoff"
  | "/mode"
  | "/model"
  | "/plugin"
  | "/help"
  | "/clear"
  | "/exit"
  | "/quit";

/** Shared execution context for slash commands in TUI and JSON-RPC modes. */
export interface SlashCommandContext {
  sessionId: SessionId;
  workspaceDir: string;
  shadowGit?: ShadowGit;
  checkpointManager?: CheckpointManagerLike;
  marketplaceManager?: MarketplaceManagerLike;
  store?: SessionStoreLike;
  tree?: TranscriptTreeLike;
  getTree?: (sessionId: SessionId) => TranscriptTreeLike;
  compaction?: CompactionPipeline;
  eventBus?: EventBus;
  contextBudget?: CompactionBudget;
  currentMode?: ApprovalMode;
  currentModelId?: string;
  onSessionChange?: (newSessionId: SessionId) => void;
  onModeChange?: (
    mode: ApprovalMode,
  ) =>
    | Promise<void | { ok: boolean; message?: string }>
    | void
    | { ok: boolean; message?: string };
  onModelChange?: (
    modelId: string,
  ) =>
    | Promise<void | { ok: boolean; message?: string; modelId?: string }>
    | void
    | { ok: boolean; message?: string; modelId?: string };
}

/** Structured outcome returned by {@link executeSlashCommand}. */
export interface SlashCommandResult {
  handled: boolean;
  command?: string;
  ok: boolean;
  message: string;
  newSessionId?: SessionId;
  handoffSummary?: string;
  undoRedo?: UndoRedoResult;
  rewind?: RewindResult;
  checkpoints?: CheckpointRecord[];
  forkedEntriesCount?: number;
  compaction?: CompactionResult;
  mode?: ApprovalMode;
  modelId?: string;
  plugins?: InstalledPluginListItem[];
  marketplaces?: MarketplaceListItem[];
  searchResults?: CatalogSearchItem[];
  shouldExit?: boolean;
  shouldClear?: boolean;
}

const VALID_APPROVAL_MODES: readonly ApprovalMode[] = [
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
];

const VALID_REWIND_SCOPES: readonly RewindScope[] = [
  "both",
  "conversation",
  "workspace",
];

const KNOWN_COMMANDS = new Set<string>([
  "/undo",
  "/redo",
  "/rewind",
  "/fork",
  "/compact",
  "/handoff",
  "/mode",
  "/model",
  "/plugin",
  "/help",
  "/clear",
  "/exit",
  "/quit",
]);

/**
 * FIFO async lock serializing git mutations against a single `ShadowGit`
 * repository to avoid concurrent `index.lock` errors and timeline races.
 */
export class SnapshotQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

const shadowQueues = new WeakMap<ShadowGit, SnapshotQueue>();

/** Returns the shared FIFO {@link SnapshotQueue} associated with `shadowGit`. */
export function getSnapshotQueue(shadowGit: ShadowGit): SnapshotQueue {
  let queue = shadowQueues.get(shadowGit);
  if (!queue) {
    queue = new SnapshotQueue();
    shadowQueues.set(shadowGit, queue);
  }
  return queue;
}

/** Runs `task` serialized against `shadowGit` (or directly if `shadowGit` is undefined). */
export function runWithShadowLock<T>(
  shadowGit: ShadowGit | undefined,
  task: () => Promise<T>,
): Promise<T> {
  if (!shadowGit) {
    return task();
  }
  return getSnapshotQueue(shadowGit).enqueue(task);
}

/** Returns true when `input` starts with a recognized slash command. */
export function isSlashCommand(input: string): boolean {
  const token = input.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return KNOWN_COMMANDS.has(token);
}

function resolveSessionTree(
  ctx: SlashCommandContext,
  sessionId: SessionId,
): TranscriptTreeLike | undefined {
  if (ctx.getTree) {
    return ctx.getTree(sessionId);
  }
  return ctx.tree;
}

interface TreeWithLeaves extends TranscriptTreeLike {
  getLeaves?: () => Array<{ id: string }>;
}

function loadSessionBranch(
  ctx: SlashCommandContext,
  sessionId: SessionId,
): {
  tree: TranscriptTreeLike | undefined;
  headEntryId: string | null;
  messages: ModelMessage[];
} {
  const tree = resolveSessionTree(ctx, sessionId);
  let headEntryId = ctx.store?.getSession(sessionId)?.headEntryId ?? null;

  if (!headEntryId && tree) {
    const maybeLeaves = (tree as TreeWithLeaves).getLeaves?.();
    if (maybeLeaves && maybeLeaves.length > 0) {
      headEntryId = maybeLeaves[maybeLeaves.length - 1]?.id ?? null;
    }
  }

  if (!tree || !headEntryId) {
    return { tree, headEntryId, messages: [] };
  }

  const branch = tree.getBranch(headEntryId);
  let startIndex = 0;
  let messages: ModelMessage[] = [];

  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (
      entry?.data.type === "compaction" &&
      Array.isArray(entry.data.messages)
    ) {
      messages = [...(entry.data.messages as ModelMessage[])];
      startIndex = i + 1;
      break;
    }
  }

  for (let i = startIndex; i < branch.length; i += 1) {
    const entry = branch[i];
    if (
      entry?.data.type === "message" &&
      entry.data.message &&
      typeof entry.data.message === "object"
    ) {
      messages.push(entry.data.message as ModelMessage);
    }
  }

  return { tree, headEntryId, messages };
}

function persistCompactionEntry(
  ctx: SlashCommandContext,
  sessionId: SessionId,
  tree: TranscriptTreeLike | undefined,
  headEntryId: string | null,
  result: CompactionResult,
): string | null {
  if (!tree) {
    return headEntryId;
  }
  const entry = tree.appendEntry(headEntryId, {
    type: "compaction",
    tier: result.tier,
    tokensBefore: result.tokensBefore,
    tokensAfter: result.tokensAfter,
    handoffSummary: result.handoffSummary,
    messages: result.messages,
  });
  ctx.store?.updateSession(sessionId, { headEntryId: entry.id });
  if (result.handoffSummary) {
    ctx.store?.indexMessage({
      sessionId,
      entryId: entry.id,
      role: "system",
      content: result.handoffSummary,
      createdAt: entry.timestamp,
    });
  }
  return entry.id;
}

/**
 * Ensures an initial baseline ShadowGit snapshot exists before a turn mutates files
 * and returns the current shadow `HEAD` commit hash (or `null` when disabled).
 */
export async function ensureBaselineSnapshot(
  shadowGit: ShadowGit | undefined,
  workspaceDir: string,
): Promise<string | null> {
  if (!shadowGit) return null;
  return runWithShadowLock(shadowGit, async () => {
    const history = await shadowGit.getHistory();
    if (history.commits.length === 0) {
      const snap = await shadowGit.captureSnapshot(workspaceDir, "baseline");
      return snap.commitHash;
    }
    return shadowGit.getHeadCommit(workspaceDir);
  });
}

/**
 * Captures a post-turn ShadowGit snapshot so `/undo` can restore pre-turn state
 * and returns the captured commit hash (or `null` when disabled).
 */
export async function capturePostTurnSnapshot(
  shadowGit: ShadowGit | undefined,
  workspaceDir: string,
  turnId: string,
): Promise<string | null> {
  if (!shadowGit) return null;
  return runWithShadowLock(shadowGit, async () => {
    const snap = await shadowGit.captureSnapshot(
      workspaceDir,
      `turn:${turnId}`,
    );
    return snap.commitHash;
  });
}

/**
 * Records an atomic post-turn checkpoint via {@link CheckpointManagerLike.createCheckpoint}
 * when both `checkpointManager` and a persisted `headEntryId` are available.
 */
export async function recordPostTurnCheckpoint(params: {
  checkpointManager?: CheckpointManagerLike;
  store?: SessionStoreLike;
  sessionId: SessionId;
  promptPreview: string;
  preTurnCommitHash?: string | null;
  postTurnCommitHash?: string | null;
  workspaceDir?: string;
}): Promise<CheckpointRecord | null> {
  const { checkpointManager, store, sessionId } = params;
  if (!checkpointManager?.createCheckpoint) {
    return null;
  }
  const entryId = store?.getSession(sessionId)?.headEntryId;
  if (!entryId) {
    return null;
  }
  const trimmed = params.promptPreview.trim();
  const promptPreview =
    trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
  return checkpointManager.createCheckpoint({
    sessionId,
    entryId,
    preTurnCommitHash: params.preTurnCommitHash ?? null,
    postTurnCommitHash: params.postTurnCommitHash ?? null,
    workspaceDir: params.workspaceDir,
    promptPreview,
  });
}

/**
 * Executes a slash command (`/undo`, `/redo`, `/compact`, `/handoff`, `/help`, `/clear`, `/exit`).
 */
export async function executeSlashCommand(
  rawInput: string,
  ctx: SlashCommandContext,
): Promise<SlashCommandResult> {
  const trimmed = rawInput.trim();
  const cmd = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";

  if (!cmd.startsWith("/")) {
    return {
      handled: false,
      ok: false,
      message: "Not a slash command.",
    };
  }

  switch (cmd) {
    case "/help": {
      return {
        handled: true,
        command: "/help",
        ok: true,
        message: [
          "Available commands:",
          "  /undo     Restore workspace to previous ShadowGit snapshot",
          "  /redo     Re-apply undone ShadowGit snapshot",
          "  /rewind   List checkpoints or rewind to <id> [both|conversation|workspace] / redo",
          "  /fork     Fork session from checkpoint <id> [title]",
          "  /compact  Run context compaction on the active session",
          "  /handoff  Summarize current session and hand off to a fresh session",
          "  /mode     Inspect or switch approval mode (manual|agent_auto|classifier_auto|full_auto)",
          "  /model    Inspect or switch active model ID",
          "  /plugin   Manage plugins (list | search [query] | install <id> | remove <id>)",
          "  /clear    Clear transcript view",
          "  /help     Show this help message",
          "  /exit     Exit the CLI",
        ].join("\n"),
      };
    }

    case "/clear": {
      return {
        handled: true,
        command: "/clear",
        ok: true,
        shouldClear: true,
        message: "Cleared transcript view.",
      };
    }

    case "/exit":
    case "/quit": {
      return {
        handled: true,
        command: "/exit",
        ok: true,
        shouldExit: true,
        message: "Exiting.",
      };
    }

    case "/undo": {
      if (!ctx.shadowGit) {
        return {
          handled: true,
          command: "/undo",
          ok: false,
          message: "ShadowGit is not configured for this session.",
        };
      }
      const shadowGit = ctx.shadowGit;
      const res = await runWithShadowLock(shadowGit, () => shadowGit.undo());
      if (!res.ok) {
        return {
          handled: true,
          command: "/undo",
          ok: false,
          undoRedo: res,
          message: `Undo skipped: ${res.reason ?? "unknown reason"}`,
        };
      }
      const shortHash = res.commitHash ? ` (${res.commitHash.slice(0, 7)})` : "";
      return {
        handled: true,
        command: "/undo",
        ok: true,
        undoRedo: res,
        message: `Undid workspace to snapshot ${res.index + 1}/${res.total}${shortHash}.`,
      };
    }

    case "/redo": {
      if (!ctx.shadowGit) {
        return {
          handled: true,
          command: "/redo",
          ok: false,
          message: "ShadowGit is not configured for this session.",
        };
      }
      const shadowGit = ctx.shadowGit;
      const res = await runWithShadowLock(shadowGit, () => shadowGit.redo());
      if (!res.ok) {
        return {
          handled: true,
          command: "/redo",
          ok: false,
          undoRedo: res,
          message: `Redo skipped: ${res.reason ?? "unknown reason"}`,
        };
      }
      const shortHash = res.commitHash ? ` (${res.commitHash.slice(0, 7)})` : "";
      return {
        handled: true,
        command: "/redo",
        ok: true,
        undoRedo: res,
        message: `Redid workspace to snapshot ${res.index + 1}/${res.total}${shortHash}.`,
      };
    }

    case "/rewind": {
      if (!ctx.checkpointManager) {
        return {
          handled: true,
          command: "/rewind",
          ok: false,
          message: "CheckpointManager is not configured for this session.",
        };
      }

      const args = trimmed.slice(cmd.length).trim();
      if (!args) {
        const checkpoints = ctx.checkpointManager.listCheckpoints(ctx.sessionId);
        if (checkpoints.length === 0) {
          return {
            handled: true,
            command: "/rewind",
            ok: true,
            checkpoints: [],
            message: "No checkpoints recorded for this session.",
          };
        }
        const lines = checkpoints.map(
          (cp, idx) =>
            `  ${idx + 1}. ${cp.id} | ${cp.promptPreview} (${cp.filesChanged.length} file(s) changed)`,
        );
        return {
          handled: true,
          command: "/rewind",
          ok: true,
          checkpoints,
          message: ["Checkpoints:", ...lines].join("\n"),
        };
      }

      const parts = args.split(/\s+/);
      const targetArg = parts[0] ?? "";
      const scopeArg = parts[1];

      if (
        scopeArg !== undefined &&
        !VALID_REWIND_SCOPES.includes(scopeArg as RewindScope)
      ) {
        return {
          handled: true,
          command: "/rewind",
          ok: false,
          message: `Invalid rewind scope "${scopeArg}". Expected one of: ${VALID_REWIND_SCOPES.join(", ")}.`,
        };
      }
      const scope: RewindScope = (scopeArg as RewindScope | undefined) ?? "both";

      try {
        if (targetArg.toLowerCase() === "redo") {
          const res = await ctx.checkpointManager.redoRewind(ctx.sessionId, scope);
          if (!res.ok) {
            return {
              handled: true,
              command: "/rewind",
              ok: false,
              rewind: res,
              message: `Rewind redo skipped: ${res.reason ?? "unknown reason"}`,
            };
          }
          return {
            handled: true,
            command: "/rewind",
            ok: true,
            rewind: res,
            message: `Redid rewind to ${res.targetCheckpointId || "latest state"} (scope: ${res.scope}).`,
          };
        }

        const res = await ctx.checkpointManager.rewind(
          ctx.sessionId,
          targetArg,
          scope,
        );
        if (!res.ok) {
          return {
            handled: true,
            command: "/rewind",
            ok: false,
            rewind: res,
            message: `Rewind skipped: ${res.reason ?? "unknown reason"}`,
          };
        }
        return {
          handled: true,
          command: "/rewind",
          ok: true,
          rewind: res,
          message: `Rewound session to checkpoint ${targetArg} (scope: ${res.scope}).`,
        };
      } catch (err) {
        return {
          handled: true,
          command: "/rewind",
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case "/fork": {
      if (!ctx.checkpointManager) {
        return {
          handled: true,
          command: "/fork",
          ok: false,
          message: "CheckpointManager is not configured for this session.",
        };
      }

      const args = trimmed.slice(cmd.length).trim();
      if (!args) {
        return {
          handled: true,
          command: "/fork",
          ok: false,
          message: "Usage: /fork <checkpointId> [title]",
        };
      }

      const firstSpace = args.search(/\s/);
      const targetCheckpointId = firstSpace === -1 ? args : args.slice(0, firstSpace);
      const rawTitle = firstSpace === -1 ? "" : args.slice(firstSpace).trim();
      const newTitle = rawTitle.length > 0 ? rawTitle : undefined;

      try {
        const res = await ctx.checkpointManager.forkFromCheckpoint(
          ctx.sessionId,
          targetCheckpointId,
          newTitle,
        );
        ctx.onSessionChange?.(res.newSessionId);
        return {
          handled: true,
          command: "/fork",
          ok: true,
          newSessionId: res.newSessionId,
          forkedEntriesCount: res.forkedEntriesCount,
          message: `Forked checkpoint ${targetCheckpointId} into new session ${res.newSessionId} (${res.forkedEntriesCount} entries).`,
        };
      } catch (err) {
        return {
          handled: true,
          command: "/fork",
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case "/compact": {
      const { tree, headEntryId, messages } = loadSessionBranch(ctx, ctx.sessionId);
      if (messages.length === 0) {
        return {
          handled: true,
          command: "/compact",
          ok: true,
          message: "No messages to compact in this session.",
        };
      }

      const tokensBefore = estimateMessageTokens(messages);
      const targetTokens = Math.max(1, Math.floor(tokensBefore * 0.5));
      const compaction = ctx.compaction;
      const budget: CompactionBudget = {
        ...ctx.contextBudget,
        maxTokens: 0,
        targetTokens,
        keepRecentMessages: ctx.contextBudget?.keepRecentMessages ?? 2,
      };
      const result = compaction
        ? await compaction.compactIfNeeded(messages, budget)
        : await CompactionPipeline.compactIfNeeded(messages, budget);

      persistCompactionEntry(ctx, ctx.sessionId, tree, headEntryId, result);
      if (result.tier !== "none") {
        ctx.eventBus?.emit({
          type: "compaction.triggered",
          sessionId: ctx.sessionId,
          tier: result.tier,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
          timestamp: Date.now(),
        });
      }

      return {
        handled: true,
        command: "/compact",
        ok: true,
        compaction: result,
        message: `Compacted session (${result.tier}): ${result.tokensBefore} -> ${result.tokensAfter} tokens.`,
      };
    }

    case "/handoff": {
      const { tree, headEntryId, messages } = loadSessionBranch(ctx, ctx.sessionId);
      const compaction = ctx.compaction;
      const result: CompactionResult =
        messages.length === 0
          ? {
              messages: [
                {
                  role: "user",
                  content:
                    "[Session Handoff Summary]\nFresh session handoff: no prior messages.",
                },
              ],
              compacted: true,
              tier: "handoff",
              tokensBefore: 0,
              tokensAfter: 14,
              handoffSummary: "Fresh session handoff: no prior messages.",
            }
          : await (compaction
              ? compaction.compactIfNeeded(messages, {
                  ...ctx.contextBudget,
                  maxTokens: 0,
                  targetTokens: 0,
                  keepRecentMessages: 1,
                })
              : CompactionPipeline.compactIfNeeded(messages, {
                  ...ctx.contextBudget,
                  maxTokens: 0,
                  targetTokens: 0,
                  keepRecentMessages: 1,
                }));

      const handoffSummary =
        result.handoffSummary ?? "Fresh session handoff: continue from prior context.";

      persistCompactionEntry(ctx, ctx.sessionId, tree, headEntryId, result);
      ctx.eventBus?.emit({
        type: "compaction.triggered",
        sessionId: ctx.sessionId,
        tier: "handoff",
        tokensBefore: result.tokensBefore,
        tokensAfter: result.tokensAfter,
        timestamp: Date.now(),
      });

      const newSessionId = crypto.randomUUID();
      const newTree = resolveSessionTree(ctx, newSessionId);
      let newHeadId: string | null = null;

      if (ctx.store && !ctx.store.getSession(newSessionId)) {
        ctx.store.createSession({
          id: newSessionId,
          workspaceDir: ctx.workspaceDir,
          channel: "cli",
        });
      }

      if (newTree) {
        const seedMsg: ModelMessage = {
          role: "user",
          content: `[Session Handoff Summary]\n${handoffSummary}`,
        };
        const entry = newTree.appendEntry(null, {
          type: "message",
          role: "user",
          message: seedMsg,
        });
        newHeadId = entry.id;
        ctx.store?.updateSession(newSessionId, { headEntryId: newHeadId });
        ctx.store?.indexMessage({
          sessionId: newSessionId,
          entryId: entry.id,
          role: "user",
          content: handoffSummary,
          createdAt: entry.timestamp,
        });
      }

      ctx.onSessionChange?.(newSessionId);

      return {
        handled: true,
        command: "/handoff",
        ok: true,
        newSessionId,
        handoffSummary,
        compaction: result,
        message: `Handed off to new session ${newSessionId}:\n${handoffSummary}`,
      };
    }

    case "/mode": {
      const arg = trimmed.slice(cmd.length).trim();
      if (!arg) {
        return {
          handled: true,
          command: "/mode",
          ok: true,
          mode: ctx.currentMode,
          message: ctx.currentMode
            ? `Current approval mode: ${ctx.currentMode}. Usage: /mode <${VALID_APPROVAL_MODES.join("|")}>`
            : `Usage: /mode <${VALID_APPROVAL_MODES.join("|")}>`,
        };
      }

      if (!VALID_APPROVAL_MODES.includes(arg as ApprovalMode)) {
        return {
          handled: true,
          command: "/mode",
          ok: false,
          message: `Invalid approval mode "${arg}". Expected one of: ${VALID_APPROVAL_MODES.join(", ")}.`,
        };
      }

      const nextMode = arg as ApprovalMode;
      try {
        const res = await ctx.onModeChange?.(nextMode);
        if (res && typeof res === "object" && res.ok === false) {
          return {
            handled: true,
            command: "/mode",
            ok: false,
            message: res.message ?? `Failed to switch approval mode to ${nextMode}.`,
          };
        }
        return {
          handled: true,
          command: "/mode",
          ok: true,
          mode: nextMode,
          message:
            (res && typeof res === "object" && res.message) ||
            `Approval mode set to ${nextMode}.`,
        };
      } catch (err) {
        return {
          handled: true,
          command: "/mode",
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case "/model": {
      const arg = trimmed.slice(cmd.length).trim();
      if (!arg) {
        return {
          handled: true,
          command: "/model",
          ok: true,
          modelId: ctx.currentModelId,
          message: ctx.currentModelId
            ? `Current model: ${ctx.currentModelId}. Usage: /model <id>`
            : "Usage: /model <id>",
        };
      }

      try {
        const res = await ctx.onModelChange?.(arg);
        if (res && typeof res === "object" && res.ok === false) {
          return {
            handled: true,
            command: "/model",
            ok: false,
            message: res.message ?? `Failed to switch model to ${arg}.`,
          };
        }
        const resolvedModelId =
          (res && typeof res === "object" && res.modelId) || arg;
        return {
          handled: true,
          command: "/model",
          ok: true,
          modelId: resolvedModelId,
          message:
            (res && typeof res === "object" && res.message) ||
            `Switched model to ${resolvedModelId}.`,
        };
      } catch (err) {
        return {
          handled: true,
          command: "/model",
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    case "/plugin": {
      if (!ctx.marketplaceManager) {
        return {
          handled: true,
          command: "/plugin",
          ok: false,
          message: "MarketplaceManager is not configured for this session.",
        };
      }

      const args = trimmed.slice(cmd.length).trim();
      const tokens = args ? args.split(/\s+/) : [];
      const sub = (tokens[0] ?? "list").toLowerCase();

      try {
        if (sub === "list") {
          const [installed, marketplaces] = await Promise.all([
            ctx.marketplaceManager.listInstalled(),
            ctx.marketplaceManager.listMarketplaces(),
          ]);
          const lines: string[] = [];
          lines.push(`Installed plugins (${installed.length}):`);
          if (installed.length === 0) {
            lines.push("  (none)");
          } else {
            for (const p of installed) {
              lines.push(
                `  - ${p.pluginId} (${p.version}, scope: ${p.scope}${p.projectPath ? `, project: ${p.projectPath}` : ""})`,
              );
            }
          }
          lines.push(`Marketplaces (${marketplaces.length}):`);
          if (marketplaces.length === 0) {
            lines.push("  (none)");
          } else {
            for (const m of marketplaces) {
              lines.push(
                `  - ${m.name} (${m.pluginCount ?? 0} plugin(s))`,
              );
            }
          }
          return {
            handled: true,
            command: "/plugin",
            ok: true,
            plugins: installed,
            marketplaces,
            message: lines.join("\n"),
          };
        }

        if (sub === "search") {
          const query = tokens.slice(1).join(" ").trim() || undefined;
          const results = await ctx.marketplaceManager.searchCatalog(query);
          if (results.length === 0) {
            return {
              handled: true,
              command: "/plugin",
              ok: true,
              searchResults: [],
              message: query
                ? `No plugins found matching "${query}".`
                : "No plugins found in known marketplaces.",
            };
          }
          const lines = results.map(
            (r) =>
              `  - ${r.pluginId}${r.entry.version ? `@${r.entry.version}` : ""}${r.installed ? " [installed]" : ""}${r.blocked ? " [blocked]" : ""}${r.entry.description ? ` — ${r.entry.description}` : ""}`,
          );
          return {
            handled: true,
            command: "/plugin",
            ok: true,
            searchResults: results,
            message: [`Catalog matches (${results.length}):`, ...lines].join("\n"),
          };
        }

        if (sub === "install" || sub === "remove") {
          const rest = tokens.slice(1);
          let targetId: string | undefined;
          let scope: "managed" | "user" | "project" | "local" | undefined;
          for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i]!;
            if (tok === "--scope" && rest[i + 1]) {
              const s = rest[i + 1]!;
              if (
                s === "managed" ||
                s === "user" ||
                s === "project" ||
                s === "local"
              ) {
                scope = s;
              }
              i += 1;
            } else if (!targetId) {
              targetId = tok;
            }
          }

          if (!targetId) {
            return {
              handled: true,
              command: "/plugin",
              ok: false,
              message: `Usage: /plugin ${sub} <plugin@marketplace> [--scope user|project|local]`,
            };
          }

          if (sub === "install") {
            await ctx.marketplaceManager.installPlugin(targetId, {
              ...(scope ? { scope } : {}),
              projectPath: ctx.workspaceDir,
            });
            return {
              handled: true,
              command: "/plugin",
              ok: true,
              message: `Installed plugin ${targetId}.`,
            };
          }

          if (scope) {
            await ctx.marketplaceManager.removePlugin(targetId, {
              scope,
              projectPath: ctx.workspaceDir,
            });
          } else {
            const [wsInstalled, userInstalled] = await Promise.all([
              ctx.marketplaceManager.listInstalled({ projectPath: ctx.workspaceDir }),
              ctx.marketplaceManager.listInstalled({ scope: "user" }),
            ]);
            const seen = new Set<string>();
            const matching = [...wsInstalled, ...userInstalled].filter((item) => {
              if (item.pluginId !== targetId) return false;
              const k = `${item.scope}:${item.projectPath ?? ""}`;
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
            if (matching.length > 0) {
              for (const item of matching) {
                const matchedScope = item.scope;
                if (
                  matchedScope === "user" ||
                  matchedScope === "project" ||
                  matchedScope === "local" ||
                  matchedScope === "managed"
                ) {
                  await ctx.marketplaceManager.removePlugin(targetId, {
                    scope: matchedScope,
                    projectPath: item.projectPath ?? ctx.workspaceDir,
                  });
                }
              }
            } else {
              await ctx.marketplaceManager.removePlugin(targetId, {
                projectPath: ctx.workspaceDir,
              });
            }
          }
          return {
            handled: true,
            command: "/plugin",
            ok: true,
            message: `Removed plugin ${targetId}.`,
          };
        }

        return {
          handled: true,
          command: "/plugin",
          ok: false,
          message:
            "Usage: /plugin [list | search [query] | install <id> | remove <id>]",
        };
      } catch (err) {
        return {
          handled: true,
          command: "/plugin",
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    default: {
      return {
        handled: false,
        command: cmd,
        ok: false,
        message: `Unknown command "${cmd}". Type /help for available commands.`,
      };
    }
  }
}
