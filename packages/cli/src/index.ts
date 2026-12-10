#!/usr/bin/env bun
import { existsSync, mkdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LanguageModel } from "ai";
import {
  AcpAdapter,
  DiscordAdapter,
  JsonRpcServer,
  SlackAdapter,
  TelegramAdapter,
  WhatsAppAdapter,
  capturePostTurnSnapshot,
  ensureBaselineSnapshot,
  mountWebUi,
  recordPostTurnCheckpoint,
  runInkTui,
  runWithShadowLock,
  type ApprovalGrantChoice,
  type PendingApprovalRequest,
} from "@harness/channels";
import {
  AgentEngine,
  CostTracker,
  EventBus,
  LaneScheduler,
  ModelRegistry,
  SpaceManager,
  discoverOllamaModels,
  ensureLoopbackNoProxy,
  type ApprovalMode,
  type HarnessEvent,
  type ModelCapabilities,
  type PermissionDecision,
  type SessionId,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  MarketplaceSourceSchema,
  McpManager,
  PluginHost,
  PluginScopeSchema,
  SkillLoader,
  TokenVault,
  type MarketplaceSource,
  type PluginScope,
} from "@harness/extensibility";
import {
  CronScheduler,
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  GatewayServer,
  RoomManager,
} from "@harness/gateway";
import {
  CoordinatorMode,
  SubagentOrchestrator,
  WorktreeManager,
} from "@harness/orchestration";
import {
  ApprovalPolicyEngine,
  PermissionEngine,
  SafetyReviewer,
  createSandboxBackend,
  type SandboxBackend,
  type SandboxBackendName,
} from "@harness/sandbox";
import {
  CheckpointManager,
  JsonlTree,
  ShadowGit,
  SqliteStore,
} from "@harness/storage";
import {
  ResultOffloader,
  StreamingToolExecutor,
  ToolRegistry,
  createBuiltinTools,
  createSpawnSubagentTool,
  type BashCommandRunner,
  type CodeSandboxRunner,
  type StreamingToolExecutorOptions,
} from "@harness/tools";

import {
  performUpgrade,
  type PerformUpgradeOptions,
} from "./upgrade";

const CLI_VERSION = "0.2.0";
const DEFAULT_MODEL = "anthropic/claude-sonnet-4-5";

function hasConfiguredCloudProviderEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.ANTHROPIC_API_KEY?.trim() ||
      env.OPENAI_API_KEY?.trim() ||
      env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
      env.GEMINI_API_KEY?.trim() ||
      env.AWS_ACCESS_KEY_ID?.trim() ||
      env.AWS_SECRET_ACCESS_KEY?.trim() ||
      env.OPENROUTER_API_KEY?.trim() ||
      env.OPENAI_COMPATIBLE_BASE_URL?.trim(),
  );
}

function pickPreferredLocalOllamaModel(
  models: readonly ModelCapabilities[],
): string | undefined {
  if (models.length === 0) return undefined;
  const localOnly = models.find((m) => !m.id.endsWith("-cloud"));
  return (localOnly ?? models[0])?.id;
}

export const DEFAULT_DESKTOP_CORS_ORIGINS: readonly string[] = [
  "http://localhost:1420",
  "http://127.0.0.1:1420",
  "null",
  "file://*",
  "app://*",
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
];

export type CliSandboxFlag = SandboxBackendName | "auto" | "off";

const VALID_APPROVAL_MODES: ReadonlySet<ApprovalMode> = new Set([
  "manual",
  "agent_auto",
  "classifier_auto",
  "full_auto",
]);

const VALID_SANDBOX_FLAGS: ReadonlySet<CliSandboxFlag> = new Set([
  "auto",
  "seatbelt",
  "bwrap",
  "docker",
  "microvm",
  "off",
]);

const CLI_SUBCOMMANDS = new Set<ParsedCliArgs["command"]>([
  "tui",
  "ask",
  "rpc",
  "acp",
  "web",
  "gateway",
  "marketplace",
  "upgrade",
  "undo",
  "redo",
  "help",
]);

export interface CliRuntimeOverrides {
  model?: LanguageModel;
  modelRegistry?: ModelRegistry;
  toolRegistry?: ToolRegistry;
  resultOffloader?: ResultOffloader;
  shadowGit?: ShadowGit;
  store?: SqliteStore;
  eventBus?: EventBus;
  laneScheduler?: LaneScheduler;
  approvalPolicy?: ApprovalPolicyEngine;
  permissionEngine?: PermissionEngine;
  safetyReviewer?: SafetyReviewer;
  pluginHost?: PluginHost;
  marketplaceManager?: MarketplaceManager;
  agentRegistry?: AgentRegistry;
  tokenVault?: TokenVault;
  skillLoader?: SkillLoader;
  mcpManager?: McpManager;
  appBridgeHost?: AppBridgeHost;
  spaceManager?: SpaceManager;
  roomManager?: RoomManager;
  checkpointManager?: CheckpointManager;
  sandboxBackend?: SandboxBackend;
  sandboxActive?: boolean;
  cronScheduler?: CronScheduler;
  orchestrator?: SubagentOrchestrator;
  coordinator?: CoordinatorMode;
  agentAllowlists?: Record<string, string[]>;
  requestInteractiveApproval?: StreamingToolExecutorOptions["requestInteractiveApproval"];
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  abortSignal?: AbortSignal;
  upgrade?: Partial<PerformUpgradeOptions>;
}

export interface ParsedCliArgs {
  command:
    | "tui"
    | "ask"
    | "rpc"
    | "acp"
    | "web"
    | "gateway"
    | "marketplace"
    | "upgrade"
    | "undo"
    | "redo"
    | "help"
    | "version";
  json: boolean;
  sessionId?: string;
  modelId?: string;
  workspaceDir?: string;
  stateDir?: string;
  maxSteps?: number;
  host?: string;
  port?: number;
  token?: string;
  mode?: ApprovalMode;
  sandbox?: CliSandboxFlag;
  scope?: PluginScope;
  targetVersion?: string;
  check?: boolean;
  positional?: string[];
  prompt?: string;
  error?: string;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let command: ParsedCliArgs["command"] = "tui";
  let commandMatched = false;
  let json = false;
  let sessionId: string | undefined;
  let modelId: string | undefined;
  let workspaceDir: string | undefined;
  let stateDir: string | undefined;
  let maxSteps: number | undefined;
  let host: string | undefined;
  let port: number | undefined;
  let daemonToken: string | undefined;
  let mode: ApprovalMode | undefined;
  let sandbox: CliSandboxFlag | undefined;
  let scope: PluginScope | undefined;
  let targetVersion: string | undefined;
  let check = false;
  let promptFlag: string | undefined;
  const positional: string[] = [];

  const args = [...argv];
  let i = 0;

  while (i < args.length) {
    const token = args[i]!;
    if (token === "--help" || token === "-h") {
      return { command: "help", json: false };
    }
    if ((token === "--version" || token === "-v") && command !== "upgrade") {
      return { command: "version", json: false };
    }
    if (token === "--json") {
      json = true;
      i += 1;
      continue;
    }
    if (token === "--check") {
      check = true;
      i += 1;
      continue;
    }

    const eqIndex = token.startsWith("--") ? token.indexOf("=") : -1;
    const flagName = eqIndex > 0 ? token.slice(0, eqIndex) : token;
    const inlineValue = eqIndex > 0 ? token.slice(eqIndex + 1) : undefined;

    const takeValue = (): string | undefined => {
      if (inlineValue !== undefined) {
        i += 1;
        return inlineValue.length > 0 ? inlineValue : undefined;
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return undefined;
      }
      i += 2;
      return next;
    };

    if (flagName === "--session" || flagName === "-s") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      sessionId = val;
      continue;
    }
    if (flagName === "--model" || flagName === "-m") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      modelId = val;
      continue;
    }
    if (flagName === "--workspace" || flagName === "-w") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      workspaceDir = val;
      continue;
    }
    if (flagName === "--state-dir") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      stateDir = val;
      continue;
    }
    if (flagName === "--max-steps") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      const parsed = Number.parseInt(val, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return { command, json, error: `Invalid --max-steps value: ${val}` };
      }
      maxSteps = parsed;
      continue;
    }
    if (flagName === "--prompt" || flagName === "-p") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      promptFlag = val;
      continue;
    }
    if (flagName === "--host") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      host = val;
      continue;
    }
    if (flagName === "--port") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      const parsedPort = Number.parseInt(val, 10);
      if (!Number.isFinite(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        return { command, json, error: `Invalid --port value: ${val}` };
      }
      port = parsedPort;
      continue;
    }
    if (flagName === "--token") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      daemonToken = val;
      continue;
    }
    if (flagName === "--mode") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      if (!VALID_APPROVAL_MODES.has(val as ApprovalMode)) {
        return {
          command,
          json,
          error: `Invalid --mode value: ${val}. Expected one of: manual, agent_auto, classifier_auto, full_auto`,
        };
      }
      mode = val as ApprovalMode;
      continue;
    }
    if (flagName === "--sandbox") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      if (!VALID_SANDBOX_FLAGS.has(val as CliSandboxFlag)) {
        return {
          command,
          json,
          error: `Invalid --sandbox value: ${val}. Expected one of: auto, seatbelt, bwrap, docker, off`,
        };
      }
      sandbox = val as CliSandboxFlag;
      continue;
    }
    if (flagName === "--scope") {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      const parsedScope = PluginScopeSchema.safeParse(val);
      if (!parsedScope.success) {
        return {
          command,
          json,
          error: `Invalid --scope value: ${val}. Expected one of: user, project, local, managed`,
        };
      }
      scope = parsedScope.data;
      continue;
    }
    if (
      command === "upgrade" &&
      (flagName === "--version" || flagName === "-v")
    ) {
      const val = takeValue();
      if (!val) return { command, json, error: `Missing value for ${flagName}` };
      targetVersion = val;
      continue;
    }
    if (token === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith("-")) {
      return { command, json, error: `Unknown flag: ${token}` };
    }

    if (
      !commandMatched &&
      CLI_SUBCOMMANDS.has(token as ParsedCliArgs["command"])
    ) {
      if (token === "help") {
        return { command: "help", json: false };
      }
      command = token as ParsedCliArgs["command"];
      commandMatched = true;
      i += 1;
      continue;
    }

    commandMatched = true;
    positional.push(token);
    i += 1;
  }

  const prompt =
    promptFlag ?? (positional.length > 0 ? positional.join(" ") : undefined);

  return {
    command,
    json,
    sessionId,
    modelId,
    workspaceDir,
    stateDir,
    maxSteps,
    host,
    port,
    ...(daemonToken !== undefined ? { token: daemonToken } : {}),
    mode,
    sandbox,
    ...(scope ? { scope } : {}),
    ...(targetVersion ? { targetVersion } : {}),
    ...(check ? { check } : {}),
    ...(positional.length > 0 ? { positional } : {}),
    prompt,
  };
}

export function formatHelpText(): string {
  return [
    `harness v${CLI_VERSION} — Universal Multi-Channel Agent Harness`,
    "",
    "Usage:",
    "  harness [options]                  Start interactive Ink TUI",
    "  harness ask [--json] <prompt>      Run a one-shot agent turn",
    "  harness rpc [options]              Start stdio JSON-RPC 2.0 server",
    "  harness acp [options]              Start IDE ACP stdio JSON-RPC 2.0 adapter",
    "  harness web [--port <n>]           Start Gateway with thin Web UI bundle",
    "  harness gateway [--port <n>]       Start local-first HTTP/SSE/WS Gateway",
    "  harness marketplace <subcmd>       Manage plugin marketplaces & installs",
    "  harness upgrade [options]          Verify SHA-256 and self-update CLI binary",
    "  harness undo [--json]              Undo last ShadowGit workspace snapshot",
    "  harness redo [--json]              Redo last undone ShadowGit snapshot",
    "",
    "Options:",
    "  -s, --session <id>                 Session ID to resume or create",
    "  -m, --model <id>                   Language model ID (or HARNESS_MODEL)",
    "  -w, --workspace <dir>              Workspace root directory (default: cwd)",
    "      --state-dir <dir>              State storage directory (default: ~/.harness)",
    "      --max-steps <n>                Maximum agent loop steps per turn",
    "      --mode <mode>                  Approval mode: manual, agent_auto, classifier_auto, full_auto",
    "      --sandbox <backend>            Sandbox backend: auto, seatbelt, bwrap, docker, off",
    "      --scope <scope>                Marketplace/plugin scope: user, project, local",
    "      --host <addr>                  Bind address for gateway/web (default: 127.0.0.1)",
    "      --port <n>                     Bind port for gateway/web (default: 18789)",
    "      --token <secret>               Bearer token for gateway/web auth (or HARNESS_DAEMON_TOKEN)",
    "      --check                        Check for latest release without installing (upgrade)",
    "      --json                         Emit structured JSON output",
    "  -h, --help                         Show this help message",
    "  -v, --version [tag]                Show version (or target release tag for upgrade)",
    "",
    "TUI & RPC Slash Commands:",
    "  /undo      Restore workspace to previous ShadowGit snapshot",
    "  /redo      Re-apply undone ShadowGit snapshot",
    "  /rewind    List checkpoints or rewind conversation & workspace (/rewind <id> [scope])",
    "  /fork      Fork session from checkpoint (/fork <id> [title])",
    "  /mode      Inspect or switch approval mode (/mode <mode>)",
    "  /model     Inspect or switch active model (/model <id>)",
    "  /plugin    Manage plugins (/plugin [list|search [q]|install <id>|remove <id>])",
    "  /compact   Compact active session context",
    "  /handoff   Summarize session and seed a fresh handoff session",
    "  /clear     Clear transcript view (TUI)",
    "  /help      Show command help",
    "  /exit      Exit TUI",
    "",
  ].join("\n");
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function createDefaultRegistry(
  resultOffloader: ResultOffloader,
  sandboxBackend?: SandboxBackend,
): ToolRegistry {
  const registry = new ToolRegistry();

  const bashRunner: BashCommandRunner | undefined = sandboxBackend
    ? async ({ command, cwd, timeoutMs, env, abortSignal }) => {
        const startedAt = Date.now();
        const res = await sandboxBackend.exec(command, {
          cwd,
          readWritePaths: [cwd, tmpdir()],
          timeoutMs,
          env,
          abortSignal,
        });
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          aborted: abortSignal.aborted,
          durationMs: Date.now() - startedAt,
        };
      }
    : undefined;

  const sandboxRunner: CodeSandboxRunner | undefined = sandboxBackend
    ? async (cmd, opts) => {
        const startedAt = Date.now();
        const socketPath = opts.env?.HARNESS_RPC_SOCKET;
        const scriptPath = cmd[2];
        const readOnlyPaths = [dirname(process.execPath)];
        if (scriptPath) {
          readOnlyPaths.push(dirname(scriptPath));
        }
        const readWritePaths = [opts.cwd, tmpdir()];
        if (socketPath) {
          readWritePaths.push(dirname(socketPath));
        }
        const commandLine = cmd.map(shellQuote).join(" ");
        const res = await sandboxBackend.exec(commandLine, {
          cwd: opts.cwd,
          env: opts.env,
          readOnlyPaths,
          readWritePaths,
          timeoutMs: opts.timeoutMs,
          abortSignal: opts.abortSignal,
        });
        return {
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          timedOut: res.timedOut,
          aborted: opts.abortSignal?.aborted ?? false,
          durationMs: Date.now() - startedAt,
        };
      }
    : undefined;

  for (const t of createBuiltinTools({
    registry,
    resultOffloader,
    bashRunner,
    sandboxRunner,
  })) {
    registry.register(t);
  }
  return registry;
}

async function resolveSandbox(
  flag: CliSandboxFlag | undefined,
  overrides: CliRuntimeOverrides,
): Promise<{ sandboxBackend?: SandboxBackend; sandboxActive: boolean }> {
  if (overrides.sandboxBackend) {
    return {
      sandboxBackend: overrides.sandboxBackend,
      sandboxActive: overrides.sandboxActive ?? true,
    };
  }
  if (flag === "off") {
    return {
      sandboxBackend: undefined,
      sandboxActive: overrides.sandboxActive ?? false,
    };
  }
  try {
    const backend = await createSandboxBackend(
      flag && flag !== "auto" ? { preferred: flag } : {},
    );
    return {
      sandboxBackend: backend,
      sandboxActive: overrides.sandboxActive ?? true,
    };
  } catch {
    return {
      sandboxBackend: undefined,
      sandboxActive: overrides.sandboxActive ?? false,
    };
  }
}

function registerEnvMessagingAdapters(gateway: GatewayServer): void {
  const telegramToken = process.env.HARNESS_TELEGRAM_BOT_TOKEN?.trim();
  if (telegramToken) {
    gateway.registerAdapter(new TelegramAdapter({ botToken: telegramToken }));
  }

  const slackToken = process.env.HARNESS_SLACK_BOT_TOKEN?.trim();
  if (slackToken) {
    gateway.registerAdapter(new SlackAdapter({ botToken: slackToken }));
  }

  const discordToken = process.env.HARNESS_DISCORD_BOT_TOKEN?.trim();
  if (discordToken) {
    gateway.registerAdapter(new DiscordAdapter({ botToken: discordToken }));
  }

  const whatsappToken = (
    process.env.HARNESS_WHATSAPP_ACCESS_TOKEN ??
    process.env.HARNESS_WHATSAPP_BOT_TOKEN
  )?.trim();
  const whatsappPhoneId = process.env.HARNESS_WHATSAPP_PHONE_NUMBER_ID?.trim();
  if (whatsappToken && whatsappPhoneId) {
    gateway.registerAdapter(
      new WhatsAppAdapter({
        accessToken: whatsappToken,
        phoneNumberId: whatsappPhoneId,
      }),
    );
  }
}

export async function createRuntime(
  parsed: ParsedCliArgs,
  overrides: CliRuntimeOverrides = {},
) {
  ensureLoopbackNoProxy(process.env);
  const workspaceDir = resolve(parsed.workspaceDir ?? process.cwd());
  const stateDir = resolve(parsed.stateDir ?? join(homedir(), ".harness"));
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(stateDir, "sessions"), { recursive: true });

  const ownsStore = !overrides.store;
  const store = overrides.store ?? new SqliteStore(join(stateDir, "state.db"));

  const ownsBus = !overrides.eventBus;
  const eventBus = overrides.eventBus ?? new EventBus();

  const ownsLane = !overrides.laneScheduler;
  const laneScheduler =
    overrides.laneScheduler ?? new LaneScheduler({ eventBus });

  const ownsTokenVault = !overrides.tokenVault;
  const tokenVault =
    overrides.tokenVault ??
    new TokenVault({ dbPath: join(stateDir, "vault.db") });

  const cleanupEarlyOnError = () => {
    if (ownsTokenVault) tokenVault.close();
    if (ownsLane) laneScheduler.dispose();
    if (ownsBus) eventBus.clear();
    if (ownsStore) store.close();
  };

  try {
    const shadowGit =
      overrides.shadowGit ??
      new ShadowGit({
        baseSnapshotsDir: join(stateDir, "snapshots"),
        workspaceDir,
      });

    const { sandboxBackend, sandboxActive } = await resolveSandbox(
      parsed.sandbox,
      overrides,
    );

    const permissionEngine =
      overrides.permissionEngine ?? new PermissionEngine();
    const safetyReviewer = overrides.safetyReviewer ?? new SafetyReviewer();

    const approvalPolicy =
      overrides.approvalPolicy ??
      new ApprovalPolicyEngine({
        permissionEngine,
        safetyReviewer,
        grantStore: store,
        eventBus,
        initialMode: parsed.mode ?? "manual",
        sandboxActive,
        agentAllowlists: overrides.agentAllowlists,
      });

    if (overrides.approvalPolicy) {
      if (parsed.sandbox === "off" || overrides.sandboxActive === false) {
        approvalPolicy.setSandboxActive(false);
      } else if (overrides.sandboxActive === true) {
        approvalPolicy.setSandboxActive(true);
      }
      if (parsed.mode) {
        approvalPolicy.setMode(parsed.mode);
      }
    }

    const pluginHost = overrides.pluginHost ?? new PluginHost();
    const marketplaceManager =
      overrides.marketplaceManager ??
      new MarketplaceManager({
        stateDir,
        workspaceDir,
        tokenVault,
      });
    const installedPlugins = await marketplaceManager.listInstalled();
    const agentRegistry = overrides.agentRegistry ?? new AgentRegistry();
    agentRegistry.discover({
      workspaceDir,
      userDir: join(stateDir, "agents"),
      pluginDirs: installedPlugins.map((p) => ({
        pluginId: p.pluginId,
        dir: p.installPath,
      })),
    });
    const skillLoader =
      overrides.skillLoader ??
      new SkillLoader({
        roots: [
          join(workspaceDir, ".harness", "skills"),
          join(stateDir, "skills"),
          ...installedPlugins.map((p) => join(p.installPath, "skills")),
        ],
      });

    const resultOffloader =
      overrides.resultOffloader ??
      new ResultOffloader({
        offloadDir: join(stateDir, "tool-results"),
      });

    const registry =
      overrides.toolRegistry ??
      createDefaultRegistry(resultOffloader, sandboxBackend);

    const ownsMcpManager = !overrides.mcpManager;
    const mcpManager =
      overrides.mcpManager ??
      new McpManager({
        registry,
        tokenVault,
        eventBus,
      });

    const appBridgeHost =
      overrides.appBridgeHost ??
      new AppBridgeHost({
        mcpManager,
      });

    const spaceManager =
      overrides.spaceManager ??
      new SpaceManager({
        store,
      });

    const roomManager = overrides.roomManager ?? new RoomManager();

    const trees = new Map<SessionId, JsonlTree>();
    const getTree = (sessionId: SessionId): JsonlTree => {
      const existing = trees.get(sessionId);
      if (existing) return existing;
      const tree = new JsonlTree(join(stateDir, "sessions", `${sessionId}.jsonl`));
      trees.set(sessionId, tree);
      return tree;
    };

    const checkpointManager =
      overrides.checkpointManager ??
      new CheckpointManager({
        store,
        getTree,
        shadowGit,
        runWithShadowLock,
        laneScheduler,
        eventBus,
        workspaceDir,
      });

    const modelRegistry = overrides.modelRegistry ?? new ModelRegistry();
    let discoveredOllama: ModelCapabilities[] = [];
    if (
      !overrides.model &&
      !overrides.modelRegistry &&
      process.env.HARNESS_OLLAMA_DISCOVERY !== "0"
    ) {
      discoveredOllama = await discoverOllamaModels({ timeoutMs: 250 });
      if (discoveredOllama.length > 0) {
        modelRegistry.registerModels(discoveredOllama);
      }
    }
    const localOllamaFallback =
      !overrides.model &&
      !overrides.modelRegistry &&
      !hasConfiguredCloudProviderEnv(process.env)
        ? pickPreferredLocalOllamaModel(discoveredOllama)
        : undefined;
    const resolvedModelId = modelRegistry.resolveModelId({
      cliFlag: parsed.modelId,
      envModel: process.env.HARNESS_MODEL,
      defaultModel: localOllamaFallback ?? DEFAULT_MODEL,
    });

    let initialModel: LanguageModel;
    let initialModelId: string;
    if (overrides.model) {
      initialModel = overrides.model;
      initialModelId = resolvedModelId;
    } else {
      const resolved = modelRegistry.resolve(resolvedModelId);
      initialModel = resolved.model;
      initialModelId = resolved.modelId;
    }

    let interactiveApprovalHandler:
      | StreamingToolExecutorOptions["requestInteractiveApproval"]
      | undefined = overrides.requestInteractiveApproval;

    const costTracker = new CostTracker({
      catalog: modelRegistry.listModels(),
    });
    const resolvedContextWindow =
      modelRegistry.getCapabilities(initialModelId)?.contextWindow ?? 128_000;

    const engine = new AgentEngine({
      model: initialModel,
      modelId: initialModelId,
      modelRegistry,
      costTracker,
      contextBudget: {
        maxTokens: Math.max(8_192, resolvedContextWindow - 4_096),
        keepRecentMessages: 6,
      },
      approvalMode: approvalPolicy.getMode(),
      permissionCeiling: "allow",
      eventBus,
      laneScheduler,
      store,
      getTree,
      toolRegistry: registry,
      resultOffloader,
      workspaceDir,
      maxSteps: parsed.maxSteps,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          workspaceDir: opts.workspaceDir,
          registry,
          abortSignal: opts.abortSignal,
          permissionCeiling: opts.permissionCeiling,
          agentDepth: opts.agentDepth,
          parentSessionId: opts.parentSessionId,
          eventBus: opts.eventBus,
          evaluatePermission: (tool, args, ceiling) =>
            approvalPolicy.evaluate({
              tool,
              args,
              ceiling,
              sessionId: opts.sessionId,
              agentId: opts.parentSessionId ? opts.sessionId : "default",
            }),
          runPermissionAskHook: (ctx) => pluginHost.runPermissionAsk(ctx),
          reviewSafety: (tool, args) => safetyReviewer.review(tool, args),
          requestInteractiveApproval: interactiveApprovalHandler,
          runPreToolCallHook: async (ctx) => {
            const outcome = await pluginHost.runPreToolCall({
              sessionId: ctx.sessionId,
              turnId: opts.turnId,
              toolCallId: crypto.randomUUID(),
              toolName: ctx.toolName,
              args: ctx.args,
            });
            return {
              block: outcome.blocked,
              reason: outcome.reason,
              args: outcome.args,
            };
          },
          runPostToolCallHook: async (ctx) => {
            await pluginHost.runPostToolCall({
              sessionId: ctx.sessionId,
              turnId: opts.turnId,
              toolCallId: crypto.randomUUID(),
              toolName: ctx.toolName,
              args: ctx.args,
              ok: ctx.error === undefined,
              result: ctx.output,
              error: ctx.error,
            });
          },
          redactOutput: (value) => tokenVault.redactObject(value),
        }),
    });

    const orchestrator =
      overrides.orchestrator ??
      new SubagentOrchestrator({
        engine,
        eventBus,
        laneScheduler,
        permissionEngine,
      });

    if (!registry.get("spawn_subagent")) {
      registry.register(
        createSpawnSubagentTool(async ({ role, prompt, maxSteps, context }) => {
          const handle = orchestrator.spawn({
            parentSessionId: context.sessionId,
            role,
            prompt,
            workspaceDir: context.workspaceDir,
            parentDepth: context.agentDepth ?? 0,
            parentPermissionCeiling: context.permissionCeiling,
            maxSteps,
            abortSignal: context.abortSignal,
          });
          const res = await handle.done;
          return {
            taskId: res.taskId,
            childSessionId: res.childSessionId,
            status: res.status,
            ok: res.ok,
            summary: res.summary,
            text: res.text,
          };
        }),
      );
    }

    const coordinator =
      overrides.coordinator ??
      new CoordinatorMode({
        orchestrator,
        engine,
        eventBus,
      });

    const cronScheduler =
      overrides.cronScheduler ??
      new CronScheduler({
        laneScheduler,
        agentEngine: engine,
        eventBus,
      });

    const onModeChange = (
      nextMode: ApprovalMode,
      sessionId?: SessionId,
    ): { ok: boolean; message: string } => {
      approvalPolicy.setMode(nextMode);
      engine.setApprovalMode(nextMode, sessionId);
      return { ok: true, message: `Approval mode set to ${nextMode}.` };
    };

    const onModelChange = (
      nextModelId: string,
      sessionId?: SessionId,
    ): { ok: boolean; message: string; modelId: string } => {
      const resolved = modelRegistry.resolve(nextModelId, {
        effort: engine.getEffortLevel(),
      });
      engine.setModel(resolved.modelId, sessionId);
      return {
        ok: true,
        modelId: resolved.modelId,
        message: `Switched model to ${resolved.modelId}.`,
      };
    };

    const setInteractiveApprovalHandler = (
      handler:
        | StreamingToolExecutorOptions["requestInteractiveApproval"]
        | undefined,
    ) => {
      if (!overrides.requestInteractiveApproval) {
        interactiveApprovalHandler = handler;
      }
    };

    return {
      workspaceDir,
      stateDir,
      store,
      eventBus,
      laneScheduler,
      shadowGit,
      getTree,
      registry,
      resultOffloader,
      sandboxBackend,
      sandboxActive,
      permissionEngine,
      safetyReviewer,
      approvalPolicy,
      pluginHost,
      marketplaceManager,
      agentRegistry,
      tokenVault,
      skillLoader,
      mcpManager,
      appBridgeHost,
      spaceManager,
      roomManager,
      checkpointManager,
      modelRegistry,
      costTracker,
      engine,
      orchestrator,
      coordinator,
      cronScheduler,
      onModeChange,
      onModelChange,
      setInteractiveApprovalHandler,
      async cleanup() {
        cronScheduler.stop();
        if (ownsMcpManager) {
          await mcpManager.disconnectAll();
        }
        if (ownsTokenVault) tokenVault.close();
        if (ownsLane) laneScheduler.dispose();
        if (ownsBus) eventBus.clear();
        if (ownsStore) store.close();
      },
    };
  } catch (err) {
    cleanupEarlyOnError();
    throw err;
  }
}

export type CliRuntime = Awaited<ReturnType<typeof createRuntime>>;

/** Constructs a GatewayServer wired with all runtime services including MarketplaceManager, AgentRegistry, and TokenVault. */
export function createGatewayRuntime(
  runtime: CliRuntime,
  options: {
    hostname?: string;
    port?: number;
    daemonToken?: string;
    corsAllowedOrigins?: string[];
  } = {},
): GatewayServer {
  return new GatewayServer({
    hostname: options.hostname ?? DEFAULT_GATEWAY_HOST,
    port: options.port ?? DEFAULT_GATEWAY_PORT,
    daemonToken: options.daemonToken,
    corsAllowedOrigins: options.corsAllowedOrigins ?? [
      ...DEFAULT_DESKTOP_CORS_ORIGINS,
    ],
    eventBus: runtime.eventBus,
    laneScheduler: runtime.laneScheduler,
    agentEngine: runtime.engine,
    store: runtime.store,
    getTree: runtime.getTree,
    costTracker: runtime.costTracker,
    worktreeManagerFactory: (repoDir) => new WorktreeManager({ repoDir }),
    approvalPolicy: runtime.approvalPolicy,
    checkpointManager: runtime.checkpointManager,
    shadowGit: runtime.shadowGit,
    workspaceDir: runtime.workspaceDir,
    modelRegistry: runtime.modelRegistry,
    cronScheduler: runtime.cronScheduler,
    orchestrator: runtime.orchestrator,
    marketplaceManager: runtime.marketplaceManager,
    agentRegistry: runtime.agentRegistry,
    skillLoader: runtime.skillLoader,
    mcpManager: runtime.mcpManager,
    tokenVault: runtime.tokenVault,
    appBridgeHost: runtime.appBridgeHost,
    spaceManager: runtime.spaceManager,
    roomManager: runtime.roomManager,
  });
}

/**
 * Main CLI entrypoint supporting interactive Ink TUI, `ask [--json]`, `rpc`,
 * `acp`, `web`, `gateway`, `undo`, and `redo`.
 */
export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
  overrides: CliRuntimeOverrides = {},
): Promise<number> {
  ensureLoopbackNoProxy(process.env);
  const stdout = overrides.stdout ?? process.stdout;
  const stderr = overrides.stderr ?? process.stderr;
  const stdin = overrides.stdin ?? process.stdin;

  const parsed = parseCliArgs(argv);

  if (parsed.error) {
    if (parsed.json) {
      stdout.write(`${JSON.stringify({ ok: false, error: parsed.error })}\n`);
    } else {
      stderr.write(`Error: ${parsed.error}\n`);
    }
    return 1;
  }

  if (parsed.command === "help") {
    stdout.write(formatHelpText());
    return 0;
  }

  if (parsed.command === "version") {
    stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  if (parsed.command === "upgrade") {
    try {
      const result = await performUpgrade({
        currentVersion: CLI_VERSION,
        targetVersion: parsed.targetVersion,
        checkOnly: parsed.check,
        ...overrides.upgrade,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
      } else if (result.upToDate) {
        stdout.write(
          `harness v${result.currentVersion} is already up to date (${result.assetName}).\n`,
        );
      } else if (parsed.check) {
        stdout.write(
          `Update available: v${result.currentVersion} -> v${result.latestVersion} (${result.assetName})\n`,
        );
      } else {
        stdout.write(
          `Upgraded harness from v${result.currentVersion} to v${result.latestVersion} (${result.assetName}).\n`,
        );
      }
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (parsed.json) {
        stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
      } else {
        stderr.write(`Error: ${message}\n`);
      }
      return 1;
    }
  }

  let runtime: Awaited<ReturnType<typeof createRuntime>>;
  try {
    runtime = await createRuntime(parsed, overrides);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
    }
    return 1;
  }

  try {
    if (parsed.command === "undo" || parsed.command === "redo") {
      const res =
        parsed.command === "undo"
          ? await runtime.shadowGit.undo()
          : await runtime.shadowGit.redo();
      if (parsed.json) {
        stdout.write(`${JSON.stringify(res)}\n`);
      } else if (res.ok) {
        stdout.write(
          `${parsed.command === "undo" ? "Undid" : "Redid"} snapshot ${res.index + 1}/${res.total} (${res.commitHash?.slice(0, 7) ?? ""})\n`,
        );
      } else {
        stderr.write(`${res.reason ?? `${parsed.command} failed`}\n`);
      }
      return res.ok ? 0 : 1;
    }

    if (parsed.command === "marketplace") {
      const args = parsed.positional ?? [];
      const sub = (args[0] ?? "list").toLowerCase();
      const emit = (payload: Record<string, unknown>, text: string): void => {
        if (parsed.json) {
          stdout.write(`${JSON.stringify(payload)}\n`);
        } else {
          stdout.write(`${text}\n`);
        }
      };
      const emitError = (error: string): number => {
        if (parsed.json) {
          stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
        } else {
          stderr.write(`Error: ${error}\n`);
        }
        return 1;
      };

      const parseMarketplaceSourceArg = (raw: string): MarketplaceSource => {
        const trimmed = raw.trim();
        if (trimmed.startsWith("{")) {
          return MarketplaceSourceSchema.parse(JSON.parse(trimmed) as unknown);
        }
        if (trimmed.startsWith("github:")) {
          return MarketplaceSourceSchema.parse({
            source: "github",
            repo: trimmed.slice("github:".length),
          });
        }
        if (trimmed.startsWith("npm:")) {
          return MarketplaceSourceSchema.parse({
            source: "npm",
            package: trimmed.slice("npm:".length),
          });
        }
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
          if (trimmed.endsWith(".git")) {
            return MarketplaceSourceSchema.parse({ source: "git", url: trimmed });
          }
          return MarketplaceSourceSchema.parse({ source: "url", url: trimmed });
        }
        const resolvedPath = resolve(trimmed);
        if (
          (existsSync(resolvedPath) && statSync(resolvedPath).isFile()) ||
          trimmed.endsWith(".json")
        ) {
          return MarketplaceSourceSchema.parse({ source: "file", path: trimmed });
        }
        return MarketplaceSourceSchema.parse({ source: "directory", path: trimmed });
      };

      try {
        switch (sub) {
          case "list": {
            const [marketplaces, installed] = await Promise.all([
              runtime.marketplaceManager.listMarketplaces(),
              runtime.marketplaceManager.listInstalled(
                parsed.scope
                  ? { scope: parsed.scope, projectPath: runtime.workspaceDir }
                  : undefined,
              ),
            ]);
            const lines = [
              `Marketplaces (${marketplaces.length}):`,
              ...marketplaces.map((m) => `  - ${m.name} (${m.pluginCount} plugin(s))`),
              `Installed plugins (${installed.length}):`,
              ...installed.map(
                (p) => `  - ${p.pluginId} (${p.version}, scope: ${p.scope})`,
              ),
            ];
            emit({ ok: true, marketplaces, installed }, lines.join("\n"));
            return 0;
          }

          case "search": {
            const query = args.slice(1).join(" ").trim() || undefined;
            const results = await runtime.marketplaceManager.searchCatalog(query);
            const lines =
              results.length === 0
                ? ["No matching plugins found."]
                : results.map(
                    (r) =>
                      `  - ${r.pluginId}${r.entry.version ? `@${r.entry.version}` : ""}${r.installed ? " [installed]" : ""}${r.entry.description ? ` — ${r.entry.description}` : ""}`,
                  );
            emit({ ok: true, query: query ?? null, results }, lines.join("\n"));
            return 0;
          }

          case "add": {
            const name = args[1];
            const sourceRaw = args[2];
            if (!name || !sourceRaw) {
              return emitError(
                "Usage: harness marketplace add <name> <source-json-or-path-or-url> [--scope user|project|local]",
              );
            }
            const source = parseMarketplaceSourceArg(sourceRaw);
            const report = await runtime.marketplaceManager.addMarketplace(
              name,
              source,
              parsed.scope ?? "user",
            );
            emit(
              { ok: true, name, source, scope: parsed.scope ?? "user", report },
              `Added marketplace '${name}'.`,
            );
            return 0;
          }

          case "install": {
            const pluginId = args[1];
            if (!pluginId) {
              return emitError(
                "Usage: harness marketplace install <plugin@marketplace> [--scope user|project|local]",
              );
            }
            const report = await runtime.marketplaceManager.installPlugin(pluginId, {
              scope: parsed.scope ?? "user",
              projectPath: runtime.workspaceDir,
            });
            emit(
              { ok: true, pluginId, scope: parsed.scope ?? "user", report },
              `Installed plugin '${pluginId}'.`,
            );
            return 0;
          }

          case "update": {
            const name = args[1];
            const report = await runtime.marketplaceManager.updateMarketplaces(name);
            emit(
              { ok: true, name: name ?? null, report },
              name
                ? `Updated marketplace '${name}'.`
                : "Updated all marketplaces.",
            );
            return 0;
          }

          case "remove": {
            const target = args[1];
            if (!target) {
              return emitError(
                "Usage: harness marketplace remove <name-or-plugin> [--scope user|project|local]",
              );
            }
            if (target.includes("@")) {
              const report = await runtime.marketplaceManager.removePlugin(target, {
                scope: parsed.scope ?? "user",
                projectPath: runtime.workspaceDir,
              });
              emit(
                { ok: true, target, kind: "plugin", report },
                `Removed plugin '${target}'.`,
              );
            } else {
              const report = await runtime.marketplaceManager.removeMarketplace(
                target,
                parsed.scope ?? "user",
              );
              emit(
                { ok: true, target, kind: "marketplace", report },
                `Removed marketplace '${target}'.`,
              );
            }
            return 0;
          }

          case "verify": {
            const result = await runtime.marketplaceManager.verifyInstalled();
            const lines = result.valid
              ? [`Verified ${result.verified.length} installed plugin(s).`]
              : [
                  `Verification failed (${result.failures.length} failure(s)):`,
                  ...result.failures.map((f) => `  - ${f.pluginId}: ${f.reason}`),
                ];
            emit({ ok: result.valid, ...result }, lines.join("\n"));
            return result.valid ? 0 : 1;
          }

          default:
            return emitError(
              `Unknown marketplace subcommand '${sub}'. Expected: search, add, install, update, remove, verify, list`,
            );
        }
      } catch (err) {
        return emitError(err instanceof Error ? err.message : String(err));
      }
    }

    if (parsed.command === "ask") {
      const prompt = parsed.prompt?.trim();
      if (!prompt) {
        const msg = "harness ask requires a prompt";
        if (parsed.json) {
          stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
        } else {
          stderr.write(`Error: ${msg}\n`);
        }
        return 1;
      }

      const sessionId = parsed.sessionId ?? crypto.randomUUID();
      const events: HarnessEvent[] = [];
      const toolCalls: Array<{
        toolCallId: string;
        toolName: string;
        ok: boolean;
        durationMs: number;
        error?: string;
      }> = [];

      const unsub = runtime.eventBus.subscribe("*", (event) => {
        if (event.sessionId !== sessionId) return;
        events.push(event);
        if (event.type === "text.delta" && !parsed.json) {
          stdout.write(event.delta);
        } else if (event.type === "tool.call_completed") {
          toolCalls.push({
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ok: event.ok,
            durationMs: event.durationMs,
            error: event.error,
          });
        }
      });

      try {
        const preTurnCommitHash = await ensureBaselineSnapshot(
          runtime.shadowGit,
          runtime.workspaceDir,
        );
        const result = await runtime.engine.runTurn(sessionId, prompt, {
          channel: "cli",
          workspaceDir: runtime.workspaceDir,
          maxSteps: parsed.maxSteps,
          permissionCeiling: "allow",
        });
        const postTurnCommitHash = await capturePostTurnSnapshot(
          runtime.shadowGit,
          runtime.workspaceDir,
          result.turnId,
        );
        const checkpoint = await recordPostTurnCheckpoint({
          checkpointManager: runtime.checkpointManager,
          store: runtime.store,
          sessionId,
          promptPreview: prompt,
          preTurnCommitHash,
          postTurnCommitHash,
          workspaceDir: runtime.workspaceDir,
        });

        if (parsed.json) {
          stdout.write(
            `${JSON.stringify({
              ok: true,
              sessionId: result.sessionId,
              turnId: result.turnId,
              checkpointId: checkpoint?.id,
              text: result.text,
              usage: result.usage,
              steps: result.steps,
              compacted: result.compacted,
              compactionTier: result.compactionTier,
              handoffSummary: result.handoffSummary,
              toolCalls,
              events,
            })}\n`,
          );
        } else if (!result.text.endsWith("\n")) {
          stdout.write("\n");
        }
        return 0;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (parsed.json) {
          stdout.write(
            `${JSON.stringify({ ok: false, sessionId, error: message, events })}\n`,
          );
        } else {
          stderr.write(`\nError: ${message}\n`);
        }
        return 1;
      } finally {
        unsub();
      }
    }

    if (parsed.command === "rpc") {
      const sessionId = parsed.sessionId ?? "default";
      const server = new JsonRpcServer({
        engine: runtime.engine,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        shadowGit: runtime.shadowGit,
        checkpointManager: runtime.checkpointManager,
        marketplaceManager: runtime.marketplaceManager,
        store: runtime.store,
        getTree: runtime.getTree,
        workspaceDir: runtime.workspaceDir,
        defaultSessionId: sessionId,
        currentMode: runtime.approvalPolicy.getMode(),
        currentModelId: runtime.engine.getModelId(),
        onModeChange: (nextMode) =>
          runtime.onModeChange(nextMode, sessionId),
        onModelChange: (nextModelId) =>
          runtime.onModelChange(nextModelId, sessionId),
        input: stdin,
        output: stdout,
      });
      server.start();
      await server.waitUntilClosed();
      return 0;
    }

    if (parsed.command === "acp") {
      const sessionId = parsed.sessionId ?? "default";
      const acp = new AcpAdapter({
        engine: runtime.engine,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        workspaceDir: runtime.workspaceDir,
        input: stdin,
        output: stdout,
        agentVersion: CLI_VERSION,
        onSetMode: ({ sessionId: sid, mode }) => {
          runtime.onModeChange(mode, sid);
        },
        onSetModel: ({ sessionId: sid, modelId }) => {
          runtime.onModelChange(modelId, sid);
        },
      });
      runtime.setInteractiveApprovalHandler(async (req) => {
        const res = await acp.requestPermission({
          sessionId: req.sessionId || sessionId,
          toolCallId: req.toolCallId,
          toolName: req.toolName,
          args: req.args,
          reason: req.reason,
        });
        return { decision: res.decision, reason: res.reason };
      });
      acp.start();
      await acp.waitUntilClosed();
      return 0;
    }

    if (parsed.command === "web" || parsed.command === "gateway") {
      const rawDaemonToken = parsed.token ?? process.env.HARNESS_DAEMON_TOKEN;
      const daemonToken =
        rawDaemonToken && rawDaemonToken.trim().length > 0
          ? rawDaemonToken.trim()
          : undefined;
      const gateway = createGatewayRuntime(runtime, {
        hostname: parsed.host ?? DEFAULT_GATEWAY_HOST,
        port: parsed.port ?? DEFAULT_GATEWAY_PORT,
        daemonToken,
      });
      runtime.setInteractiveApprovalHandler(async (req) => {
        const requestId = req.toolCallId || crypto.randomUUID();
        const onAbort = () => {
          gateway.resolvePermission(requestId, "deny");
        };
        if (req.abortSignal.aborted) {
          return { decision: "deny", reason: "Aborted" };
        }
        req.abortSignal.addEventListener("abort", onAbort, { once: true });
        try {
          const decision = await gateway.requestPermission({
            requestId,
            sessionId: req.sessionId,
            turnId: req.turnId,
            toolName: req.toolName,
            args: req.args,
            reason: req.reason,
          });
          return { decision };
        } finally {
          req.abortSignal.removeEventListener("abort", onAbort);
        }
      });
      registerEnvMessagingAdapters(gateway);
      if (parsed.command === "web") {
        mountWebUi(gateway, {
          defaultSessionId: parsed.sessionId ?? "web-default",
        });
      }
      const info = await gateway.start();
      stdout.write(
        parsed.json
          ? `${JSON.stringify({ ok: true, mode: parsed.command, ...info })}\n`
          : `Harness ${parsed.command} listening on ${info.url}\n`,
      );

      await new Promise<void>((resolvePromise) => {
        const stop = () => {
          process.off("SIGINT", stop);
          process.off("SIGTERM", stop);
          resolvePromise();
        };
        if (overrides.abortSignal?.aborted) {
          resolvePromise();
          return;
        }
        overrides.abortSignal?.addEventListener("abort", stop, { once: true });
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      await gateway.stop();
      return 0;
    }

    // Default: interactive Ink TUI
    const sessionId = parsed.sessionId ?? "default";
    const pendingTuiApprovals: Array<{
      sessionId: SessionId;
      turnId: string;
      toolName: string;
      resolve: (res: { decision: PermissionDecision; reason?: string }) => void;
    }> = [];

    runtime.setInteractiveApprovalHandler((req) => {
      if (req.abortSignal.aborted) {
        return { decision: "deny", reason: "Aborted" };
      }
      return new Promise((resolveApproval) => {
        const entry = {
          sessionId: req.sessionId,
          turnId: req.turnId,
          toolName: req.toolName,
          resolve: resolveApproval,
        };
        pendingTuiApprovals.push(entry);
        const onAbort = () => {
          const idx = pendingTuiApprovals.indexOf(entry);
          if (idx >= 0) {
            pendingTuiApprovals.splice(idx, 1);
          }
          resolveApproval({ decision: "deny", reason: "Aborted" });
        };
        req.abortSignal.addEventListener("abort", onAbort, { once: true });
      });
    });

    await runInkTui(
      {
        engine: runtime.engine,
        eventBus: runtime.eventBus,
        laneScheduler: runtime.laneScheduler,
        shadowGit: runtime.shadowGit,
        checkpointManager: runtime.checkpointManager,
        marketplaceManager: runtime.marketplaceManager,
        store: runtime.store,
        getTree: runtime.getTree,
        sessionId,
        workspaceDir: runtime.workspaceDir,
        initialPrompt: parsed.prompt,
        initialMode: runtime.approvalPolicy.getMode(),
        initialModelId: runtime.engine.getModelId(),
        onModeChange: (nextMode) =>
          runtime.onModeChange(nextMode, sessionId),
        onModelChange: (nextModelId) =>
          runtime.onModelChange(nextModelId, sessionId),
        onPermissionResponse: (
          req: PendingApprovalRequest,
          choice: ApprovalGrantChoice,
        ) => {
          if (choice === "allow_session") {
            runtime.store.upsertPermissionGrant({
              sessionId: req.sessionId,
              toolPattern: req.toolName,
              scope: "allow_session",
              decision: "allow",
            });
          }
          const idx = pendingTuiApprovals.findIndex(
            (p) =>
              p.sessionId === req.sessionId &&
              p.toolName === req.toolName &&
              (!req.turnId || p.turnId === req.turnId),
          );
          if (idx >= 0) {
            const [matched] = pendingTuiApprovals.splice(idx, 1);
            matched?.resolve({
              decision: choice === "deny" ? "deny" : "allow",
            });
          }
        },
      },
      {
        stdin: stdin as NodeJS.ReadStream,
        stdout: stdout as NodeJS.WriteStream,
        stderr: stderr as NodeJS.WriteStream,
      },
    );
    return 0;
  } finally {
    await runtime.cleanup();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) {
        process.exit(code);
      }
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${message}\n`);
      process.exit(1);
    });
}
