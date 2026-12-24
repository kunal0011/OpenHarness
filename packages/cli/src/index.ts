#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { generateText, type LanguageModel, type ModelMessage } from "ai";
import {
  AcpAdapter,
  DiscordAdapter,
  JsonRpcServer,
  LazyLspManager,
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
  AutoDreamConsolidator,
  CompactionPipeline,
  CostTracker,
  EventBus,
  LaneScheduler,
  ModelRegistry,
  NotificationQueue,
  SessionRuntimeRegistry,
  SharedArtifactManager,
  SpaceManager,
  TaskRegistry,
  discoverOllamaModels,
  ensureLoopbackNoProxy,
  queryOllamaModelInfo,
  type ApprovalMode,
  type EffortLevel,
  type HarnessEvent,
  type ModelCapabilities,
  type PermissionDecision,
  type SessionId,
  type TurnItem,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  MarketplaceSourceSchema,
  McpManager,
  McpServer,
  McpbLoader,
  PluginHost,
  PluginScopeSchema,
  SkillLoader,
  TokenVault,
  buildFrozenSkillsIndexXml,
  createActivateSkillTool,
  createSkillManageTool,
  discoverMcpConfigs,
  loadInstalledPlugins,
  type MarketplaceSource,
  type PluginScope,
} from "@harness/extensibility";
import { WorkspaceTrustStore } from "../../extensibility/src/trust-policy";
import { runCloudAuthCommand } from "./cloud-auth";
import {
  CronScheduler,
  DEFAULT_GATEWAY_HOST,
  DEFAULT_GATEWAY_PORT,
  GatewayServer,
  RoomManager,
} from "@harness/gateway";
import {
  CoordinatorMode,
  FileLockManager,
  SharedTaskGraph,
  SubagentOrchestrator,
  SwarmMailbox,
  WorktreeManager,
  type CacheSafeParams,
  type ResolvedAgentPersona,
} from "@harness/orchestration";
import {
  ApprovalPolicyEngine,
  EgressProxy,
  PermissionEngine,
  PlaceholderRegistry,
  SafetyReviewer,
  TwoStageXmlSafetyClassifier,
  createSandboxBackend,
  type SandboxBackend,
  type SandboxBackendName,
  type SandboxExecOptions,
} from "@harness/sandbox";
import {
  CheckpointManager,
  FileHistory,
  JsonlTree,
  LocalSqliteStorageAdapter,
  ShadowGit,
  SqliteStore,
} from "@harness/storage";
import {
  FileTime,
  ProcessManager,
  ResultOffloader,
  StreamingToolExecutor,
  ToolRegistry,
  createBuiltinTools,
  createSpawnSubagentTool,
  type BashCommandRunner,
  type CodeSandboxRunner,
  type LspDiagnosticItem,
  type StreamingToolExecutorOptions,
} from "@harness/tools";

import {
  discoverHealthyDaemon,
  getDaemonDiscoveryPath,
  probeDaemonHealth,
  readDaemonDiscovery,
  removeDaemonDiscovery,
  resolveDaemonBindPort,
  writeDaemonDiscovery,
} from "./daemon-discovery";
import {
  performUpgrade,
  type PerformUpgradeOptions,
} from "./upgrade";

export {
  discoverHealthyDaemon,
  getDaemonDiscoveryPath,
  probeDaemonHealth,
  readDaemonDiscovery,
  removeDaemonDiscovery,
  resolveDaemonBindPort,
  writeDaemonDiscovery,
  type DaemonDiscoveryRecord,
  type DaemonHealthProbeResult,
  type DiscoverDaemonResult,
} from "./daemon-discovery";

const CLI_VERSION = "0.4.0";
const DEFAULT_MODEL = "anthropic/claude-sonnet-4-6";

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
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  "app://localhost",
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
  "doctor",
  "mcp-serve",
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
  trustStore?: WorkspaceTrustStore;
  skipMcpDiscovery?: boolean;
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
    | "doctor"
    | "mcp-serve"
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
  attach?: boolean;
  noAttach?: boolean;
  stdio?: boolean;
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
  let attach = false;
  let noAttach = false;
  let stdio = false;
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
    if (token === "--attach") {
      attach = true;
      i += 1;
      continue;
    }
    if (token === "--no-attach") {
      noAttach = true;
      i += 1;
      continue;
    }
    if (token === "--stdio") {
      stdio = true;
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
    ...(attach ? { attach } : {}),
    ...(noAttach ? { noAttach } : {}),
    ...(stdio ? { stdio } : {}),
    ...(positional.length > 0 ? { positional } : {}),
    prompt,
  };
}

export function formatHelpText(): string {
  return [
    `OpenHarness v${CLI_VERSION} — Universal Multi-Channel Agent Harness`,
    "",
    "Usage:",
    "  harness [options]                  Start interactive Ink TUI",
    "  harness ask [--json] <prompt>      Run a one-shot agent turn",
    "  harness rpc [options]              Start stdio JSON-RPC 2.0 server",
    "  harness acp [options]              Start IDE ACP stdio JSON-RPC 2.0 adapter",
    "  harness web [--port <n>]           Start Gateway with thin Web UI bundle",
    "  harness gateway [--port <n>]       Start local-first HTTP/SSE/WS Gateway",
    "  harness doctor [--json]            Run local runtime, provider, binary, and storage diagnostics",
    "  harness mcp-serve [--stdio]        Expose Harness tools over MCP JSON-RPC 2.0",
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
    "      --attach                       Attach CLI command (`ask`) to a healthy running daemon",
    "      --no-attach                    Disable automatic daemon attach for `tui`, `acp`, or `ask`",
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

function createDefaultRegistry(deps: {
  resultOffloader: ResultOffloader;
  fileTime: FileTime;
  processManager: ProcessManager;
  fileHistory?: FileHistory;
  store?: SqliteStore;
  lspManager?: LazyLspManager;
  bashBaseEnv?: Record<string, string>;
  sandboxBackend?: SandboxBackend;
  sandboxRequired?: boolean;
  fileLockManager?: FileLockManager;
  approvalPolicy?: ApprovalPolicyEngine;
  safetyReviewer?: SafetyReviewer;
  pluginHost?: PluginHost;
  tokenVault?: TokenVault;
  getInteractiveApprovalHandler?: () =>
    | StreamingToolExecutorOptions["requestInteractiveApproval"]
    | undefined;
}): ToolRegistry {
  const {
    resultOffloader,
    fileTime,
    processManager,
    fileHistory,
    store,
    lspManager,
    bashBaseEnv,
    sandboxBackend,
    sandboxRequired,
    fileLockManager,
    approvalPolicy,
    safetyReviewer,
    pluginHost,
    tokenVault,
    getInteractiveApprovalHandler,
  } = deps;
  const registry = new ToolRegistry();

  const bashRunner: BashCommandRunner | undefined = sandboxBackend
    ? async ({ command, cwd, timeoutMs, env, abortSignal }) => {
        const startedAt = Date.now();
        const res = await sandboxBackend.exec(command, {
          cwd,
          readWritePaths: [cwd, tmpdir()],
          timeoutMs,
          env: {
            ...bashBaseEnv,
            ...env,
            HARNESS_TOOL_SUBPROCESS: "1",
          },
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
        const allowLoopbackPorts = new Set<number>(opts.allowLoopbackPorts ?? []);
        const rpcUrl = opts.env?.HARNESS_RPC_URL;
        if (rpcUrl) {
          try {
            const parsedUrl = new URL(rpcUrl);
            const portNum = Number.parseInt(parsedUrl.port, 10);
            if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
              allowLoopbackPorts.add(portNum);
            }
          } catch {
            // Ignore malformed RPC URL
          }
        }
        const scriptPath = cmd[2];
        const readOnlyPaths = [dirname(process.execPath)];
        if (scriptPath) {
          readOnlyPaths.push(dirname(scriptPath));
        }
        const readWritePaths = [opts.cwd, tmpdir()];
        const allowEnvKeys = (
          opts as { allowEnvKeys?: readonly string[] }
        ).allowEnvKeys;
        const commandLine = cmd.map(shellQuote).join(" ");
        const execOpts: SandboxExecOptions & {
          allowEnvKeys?: readonly string[];
        } = {
          cwd: opts.cwd,
          env: {
            ...bashBaseEnv,
            ...opts.env,
            HARNESS_TOOL_SUBPROCESS: "1",
          },
          readOnlyPaths,
          readWritePaths,
          ...(allowLoopbackPorts.size > 0
            ? { allowLoopbackPorts: [...allowLoopbackPorts] }
            : {}),
          ...(allowEnvKeys && allowEnvKeys.length > 0
            ? { allowEnvKeys }
            : {}),
          timeoutMs: opts.timeoutMs,
          abortSignal: opts.abortSignal,
        };
        const res = await sandboxBackend.exec(commandLine, execOpts);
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
    fileTime,
    resultOffloader,
    processManager,
    bashRunner,
    bashBaseEnv,
    sandboxBackend,
    sandboxRequired,
    sandboxRunner,
    acquireFileLock: fileLockManager
      ? (filePath, holderId) => {
          const lease = fileLockManager.acquireForWrite(filePath, holderId);
          return {
            release: () => {
              lease.release();
            },
          };
        }
      : undefined,
    canInvokeToolInCode: (tool) =>
      tool.name !== "execute_code" && tool.permission !== "deny",
    evaluateCodePermission: approvalPolicy
      ? (tool, args, ceiling) =>
          approvalPolicy.evaluate({
            tool,
            args,
            ceiling,
            sessionId: "execute_code",
            agentId: "default",
          })
      : undefined,
    runCodePermissionAskHook: pluginHost
      ? (ctx) => pluginHost.runPermissionAsk(ctx)
      : undefined,
    reviewCodeSafety: safetyReviewer
      ? (tool, args) => safetyReviewer.review(tool, args)
      : undefined,
    requestCodeInteractiveApproval: async (req) => {
      const handler = getInteractiveApprovalHandler?.();
      if (!handler) {
        return {
          decision: "deny",
          reason: "Interactive approval unavailable inside execute_code",
        };
      }
      return await handler(req);
    },
    runCodePreToolCallHook: pluginHost
      ? async (ctx) => {
          const outcome = await pluginHost.runPreToolCall({
            sessionId: ctx.sessionId,
            turnId: "execute_code",
            toolCallId: ctx.toolCallId,
            toolName: ctx.toolName,
            args: ctx.args,
          });
          return {
            block: outcome.blocked,
            reason: outcome.reason,
            args: outcome.args,
          };
        }
      : undefined,
    runCodePostToolCallHook: pluginHost
      ? async (ctx) => {
          await pluginHost.runPostToolCall({
            sessionId: ctx.sessionId,
            turnId: "execute_code",
            toolCallId: ctx.toolCallId,
            toolName: ctx.toolName,
            args: ctx.args,
            ok: ctx.error === undefined,
            result: ctx.output,
            error: ctx.error,
          });
        }
      : undefined,
    redactCodeOutput: tokenVault
      ? (value) => tokenVault.redactObject(value)
      : undefined,
    sessionSearchStore: store
      ? {
          searchMessages: (query, opts) =>
            store.sessionSearch(query, opts).map((hit) => ({
              sessionId: hit.sessionId,
              entryId: hit.entryId,
              role: hit.role,
              snippet: hit.snippet,
              createdAt: hit.createdAt,
              rank: hit.rank,
            })),
        }
      : undefined,
    onBeforeEdit: fileHistory
      ? async ({ sessionId, filePath }) => {
          await fileHistory.recordBeforeEdit(sessionId, filePath);
        }
      : undefined,
    onBashFilesChanged: fileHistory
      ? async ({ sessionId, changedPaths }) => {
          await fileHistory.snapshotFiles(sessionId, changedPaths);
        }
      : undefined,
    onAfterEdit: lspManager
      ? async ({ workspaceDir, filePath, content }) => {
          const res = await lspManager.notifyFileEditedAndCollectErrors(
            filePath,
            content,
            { workspaceDir },
          );
          if (!res.available || res.diagnostics.length === 0) {
            return null;
          }
          return {
            diagnostics: res.diagnostics.map((d) => ({
              file: d.filePath,
              line: d.line,
              character: d.column,
              severity: d.severity === 1 ? "error" : "warning",
              message: d.message,
            })),
            xmlBlock: res.xmlBlock,
          };
        }
      : undefined,
    diagnosticsProvider: lspManager
      ? ({ workspaceDir, path: filterPath }) => {
          const diags = lspManager.getWorkspaceDiagnostics(workspaceDir);
          const mapped: LspDiagnosticItem[] = diags
            .filter((d) => !filterPath || resolve(workspaceDir, d.filePath) === filterPath)
            .map((d) => ({
              file: d.filePath,
              line: d.line,
              character: d.column,
              severity:
                d.severity === 1
                  ? "error"
                  : d.severity === 2
                    ? "warning"
                    : d.severity === 3
                      ? "info"
                      : "hint",
              message: d.message,
              ...(d.source ? { source: d.source } : {}),
              ...(d.code !== undefined ? { code: d.code } : {}),
            }));
          return mapped;
        }
      : undefined,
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

function registerEnvMessagingAdapters(gateway: GatewayServer): () => void {
  const stopCallbacks: Array<() => void> = [];

  const telegramToken = process.env.HARNESS_TELEGRAM_BOT_TOKEN?.trim();
  const telegramWebhookSecret =
    process.env.HARNESS_TELEGRAM_WEBHOOK_SECRET?.trim() || undefined;
  if (telegramToken) {
    const tg = new TelegramAdapter({
      botToken: telegramToken,
      ...(telegramWebhookSecret
        ? { webhookSecretToken: telegramWebhookSecret }
        : {}),
    });
    gateway.registerAdapter(tg);
    if (process.env.HARNESS_TELEGRAM_LONG_POLLING === "1") {
      tg.startLongPolling();
      stopCallbacks.push(() => tg.stopLongPolling());
    }
  }

  const slackToken = process.env.HARNESS_SLACK_BOT_TOKEN?.trim();
  const slackSigningSecret =
    process.env.HARNESS_SLACK_SIGNING_SECRET?.trim() || undefined;
  if (slackToken) {
    gateway.registerAdapter(
      new SlackAdapter({
        botToken: slackToken,
        ...(slackSigningSecret ? { signingSecret: slackSigningSecret } : {}),
      }),
    );
  }

  const discordToken = process.env.HARNESS_DISCORD_BOT_TOKEN?.trim();
  const discordPublicKey =
    process.env.HARNESS_DISCORD_PUBLIC_KEY?.trim() || undefined;
  if (discordToken) {
    gateway.registerAdapter(
      new DiscordAdapter({
        botToken: discordToken,
        ...(discordPublicKey ? { publicKey: discordPublicKey } : {}),
      }),
    );
  }

  const whatsappToken = (
    process.env.HARNESS_WHATSAPP_ACCESS_TOKEN ??
    process.env.HARNESS_WHATSAPP_BOT_TOKEN
  )?.trim();
  const whatsappPhoneId = process.env.HARNESS_WHATSAPP_PHONE_NUMBER_ID?.trim();
  const whatsappAppSecret =
    process.env.HARNESS_WHATSAPP_APP_SECRET?.trim() || undefined;
  if (whatsappToken && whatsappPhoneId) {
    gateway.registerAdapter(
      new WhatsAppAdapter({
        accessToken: whatsappToken,
        phoneNumberId: whatsappPhoneId,
        ...(whatsappAppSecret ? { appSecret: whatsappAppSecret } : {}),
      }),
    );
  }

  return () => {
    for (const stop of stopCallbacks) {
      try {
        stop();
      } catch {
        // Best-effort adapter teardown
      }
    }
  };
}

function resolveOrCreateTokenVaultKey(stateDir: string): string {
  const envKey = process.env.HARNESS_TOKEN_VAULT_KEY?.trim();
  if (envKey) {
    return envKey;
  }
  const keyPath = join(stateDir, ".vault-key");
  mkdirSync(stateDir, { recursive: true });
  try {
    const existing = readFileSync(keyPath, "utf8").trim();
    if (!existing) {
      throw new Error(`TokenVault keyfile at "${keyPath}" is empty`);
    }
    const mode = statSync(keyPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      chmodSync(keyPath, 0o600);
    }
    return existing;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      throw new Error(
        `Failed to read TokenVault encryption key at "${keyPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const generated = randomBytes(32).toString("base64");
  let fd: number | undefined;
  try {
    fd = openSync(keyPath, "wx", 0o600);
    writeFileSync(fd, `${generated}\n`, "utf8");
    chmodSync(keyPath, 0o600);
    return generated;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EEXIST") {
      const raced = readFileSync(keyPath, "utf8").trim();
      if (!raced) {
        throw new Error(`TokenVault keyfile at "${keyPath}" is empty`);
      }
      return raced;
    }
    throw new Error(
      `Failed to generate persistent TokenVault encryption key at "${keyPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

async function loadSessionModelMessages(
  store: SqliteStore,
  getTree: (sessionId: SessionId) => JsonlTree,
  sessionId: SessionId,
): Promise<ModelMessage[]> {
  const session = store.getSession(sessionId);
  const headEntryId = session?.headEntryId ?? null;
  if (!headEntryId) {
    return [];
  }
  const tree = getTree(sessionId);
  const branch = await tree.getBranch(headEntryId);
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
  return messages;
}

function readBoundedTaskLog(
  filePath: string,
  offset = 0,
  limit = 65_536,
): string | null {
  if (!existsSync(filePath)) {
    return null;
  }
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    const safeOffset = Math.max(0, Math.min(offset, size));
    const safeLimit = Math.max(0, Math.min(limit, size - safeOffset));
    if (safeLimit === 0) {
      return "";
    }
    const buf = Buffer.allocUnsafe(safeLimit);
    const bytesRead = readSync(fd, buf, 0, safeLimit, safeOffset);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function extractDispatchResultText(payload: Record<string, unknown>): string {
  const result = payload.result;
  if (typeof result === "string") {
    return result;
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const text = (result as Record<string, unknown>).text;
    if (typeof text === "string") {
      return text;
    }
  }
  if (typeof payload.text === "string") {
    return payload.text;
  }
  return JSON.stringify(payload);
}

function connectDaemonEventBridge(
  record: { wsUrl: string; token?: string },
  eventBus: EventBus,
): () => void {
  const WsCtor = WebSocket as unknown as new (
    url: string,
    opts?: { headers?: Record<string, string> },
  ) => WebSocket;
  const ws = new WsCtor(
    record.wsUrl,
    record.token ? { headers: { Authorization: `Bearer ${record.token}` } } : undefined,
  );
  ws.addEventListener("message", (msg) => {
    try {
      const raw = typeof msg.data === "string" ? msg.data : String(msg.data);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (
        parsed.type === "event" &&
        parsed.event &&
        typeof parsed.event === "object"
      ) {
        eventBus.emit(parsed.event as HarnessEvent);
      }
    } catch {
      // Ignore malformed WS frame
    }
  });
  return () => {
    try {
      ws.close();
    } catch {
      // Best-effort WS teardown
    }
  };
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
    new TokenVault({
      dbPath: join(stateDir, "vault.db"),
      encryptionKey: resolveOrCreateTokenVaultKey(stateDir),
    });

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

    const fileHistory = new FileHistory({
      baseDir: join(stateDir, "file-history"),
    });
    const fileTime = new FileTime();
    const sessionRuntimeRegistry = new SessionRuntimeRegistry();

    let engineRef: AgentEngine | null = null;
    const notificationQueue = new NotificationQueue({
      wakeOnTaskComplete: true,
      isSessionActive: (sid) => laneScheduler.isActive(sid),
      onIdleWake: (sid, formattedBlock) => {
        if (!engineRef) return;
        const wakeEngine = engineRef;
        const wakePromise = laneScheduler.scheduleIdleWake(sid, async () => {
          await wakeEngine.runTurn(sid, formattedBlock, {
            channel: "cli",
            bypassLane: true,
          });
        });
        void wakePromise?.catch(() => {});
      },
    });
    const taskRegistry = new TaskRegistry({
      store,
      eventBus,
      notificationQueue,
    });
    await taskRegistry.reconcileOnBoot();

    const processManager = new ProcessManager({
      taskRegistry,
      outputBaseDir: join(stateDir, "tasks"),
    });

    const lspManager = new LazyLspManager();

    // Optional EgressProxy when allowlist is configured (`E14-S04`)
    let egressProxy: EgressProxy | undefined;
    let bashBaseEnv: Record<string, string> | undefined;
    const rawEgressAllowlist = process.env.HARNESS_EGRESS_ALLOWLIST?.trim();
    if (rawEgressAllowlist) {
      const allowedHosts = rawEgressAllowlist
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean);
      if (allowedHosts.length > 0) {
        egressProxy = new EgressProxy({
          policy: {
            mode: "allowlist",
            allowedDomains: allowedHosts,
            blockPrivateIps: true,
          },
          placeholderRegistry: new PlaceholderRegistry(),
          tokenVault,
        });
        const addr = await egressProxy.start();
        bashBaseEnv = {
          HTTP_PROXY: addr.url,
          HTTPS_PROXY: addr.url,
          http_proxy: addr.url,
          https_proxy: addr.url,
        };
      }
    }

    const { sandboxBackend, sandboxActive } = await resolveSandbox(
      parsed.sandbox,
      overrides,
    );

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

    const configuredClassifierModelId =
      process.env.HARNESS_CLASSIFIER_MODEL?.trim() || undefined;
    let classifierModel: LanguageModel | undefined;
    if (configuredClassifierModelId) {
      try {
        classifierModel = modelRegistry.resolve(configuredClassifierModelId).model;
      } catch {
        classifierModel = undefined;
      }
    } else if (
      overrides.model ||
      hasConfiguredCloudProviderEnv(process.env) ||
      discoveredOllama.length > 0
    ) {
      classifierModel = initialModel;
    }

    const permissionEngine =
      overrides.permissionEngine ?? new PermissionEngine();
    const fallbackSafetyReviewer =
      overrides.safetyReviewer ?? new SafetyReviewer();
    const xmlSafetyClassifier = new TwoStageXmlSafetyClassifier({
      fallbackReviewer: fallbackSafetyReviewer,
      ...(classifierModel
        ? {
            callClassifierModel: async (prompt: string, maxTokens: number) => {
              const res = await generateText({
                model: classifierModel,
                prompt,
                maxOutputTokens: maxTokens,
              });
              return res.text;
            },
          }
        : {}),
    });
    const safetyReviewer =
      overrides.safetyReviewer ??
      new SafetyReviewer({
        modelReviewer: async ({ toolName, args }) => {
          const classified = await xmlSafetyClassifier.classify({
            toolName,
            args,
          });
          return {
            safe: classified.safe,
            reason: classified.reason,
          };
        },
      });

    const approvalPolicy =
      overrides.approvalPolicy ??
      new ApprovalPolicyEngine({
        permissionEngine,
        safetyReviewer,
        xmlClassifier: xmlSafetyClassifier,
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

    const trustStore =
      overrides.trustStore ?? new WorkspaceTrustStore({ stateDir });
    const pluginHost = overrides.pluginHost ?? new PluginHost();
    const marketplaceManager =
      overrides.marketplaceManager ??
      new MarketplaceManager({
        stateDir,
        workspaceDir,
        tokenVault,
        pluginHost,
      });

    const resultOffloader =
      overrides.resultOffloader ??
      new ResultOffloader({
        offloadDir: join(stateDir, "tool-results"),
      });

    const fileLockManager = new FileLockManager();

    const registry =
      overrides.toolRegistry ??
      createDefaultRegistry({
        resultOffloader,
        fileTime,
        processManager,
        fileHistory,
        store,
        lspManager,
        bashBaseEnv,
        sandboxBackend,
        sandboxRequired: sandboxActive,
        fileLockManager,
        approvalPolicy,
        safetyReviewer,
        pluginHost,
        tokenVault,
        getInteractiveApprovalHandler: () => interactiveApprovalHandler,
      });

    const ownsMcpManager = !overrides.mcpManager;
    const mcpManager =
      overrides.mcpManager ??
      new McpManager({
        registry,
        tokenVault,
        eventBus,
        trustStore,
        requireWorkspaceTrust: true,
      });

    const mcpbLoader = new McpbLoader();
    const pluginCommands = new Map<string, unknown[]>();
    const pluginRules = new Map<string, unknown[]>();
    const pluginLspServers = new Map<string, Record<string, unknown>>();
    const pluginSidecars = new Map<string, unknown[]>();
    const pluginRegistrationCallbacks = {
      onRegisterCommands: (pluginId: string, commands: unknown[]) => {
        pluginCommands.set(pluginId, commands);
      },
      onRegisterRules: (pluginId: string, rules: unknown[]) => {
        pluginRules.set(pluginId, rules);
      },
      onRegisterLspServers: (
        pluginId: string,
        servers: Record<string, unknown>,
      ) => {
        pluginLspServers.set(pluginId, servers);
      },
      onRegisterSidecars: (pluginId: string, sidecars: unknown[]) => {
        pluginSidecars.set(pluginId, sidecars);
      },
    };

    const installedPlugins = await marketplaceManager.listInstalled();
    await loadInstalledPlugins({
      pluginHost,
      marketplaceManager,
      mcpbLoader,
      mcpManager,
      projectPath: workspaceDir,
      trustStore,
      requireWorkspaceTrust: true,
      ...pluginRegistrationCallbacks,
    }).catch(() => {});

    // Workspace-local `.harness/plugins/*` requires explicit workspace plugin trust
    const workspacePluginsDir = join(workspaceDir, ".harness", "plugins");
    const hostWithWorkspaceLoader = pluginHost as PluginHost & {
      loadWorkspacePlugins?: (
        dir: string,
        opts: {
          trustStore: WorkspaceTrustStore;
          requireWorkspaceTrust: boolean;
          mcpbLoader?: McpbLoader;
          mcpManager?: McpManager;
          onRegisterCommands?: typeof pluginRegistrationCallbacks.onRegisterCommands;
          onRegisterRules?: typeof pluginRegistrationCallbacks.onRegisterRules;
          onRegisterLspServers?: typeof pluginRegistrationCallbacks.onRegisterLspServers;
          onRegisterSidecars?: typeof pluginRegistrationCallbacks.onRegisterSidecars;
        },
      ) => Promise<unknown>;
    };
    if (typeof hostWithWorkspaceLoader.loadWorkspacePlugins === "function") {
      await hostWithWorkspaceLoader
        .loadWorkspacePlugins(workspaceDir, {
          trustStore,
          requireWorkspaceTrust: true,
          mcpbLoader,
          mcpManager,
          ...pluginRegistrationCallbacks,
        })
        .catch(() => {});
    } else if (
      existsSync(workspacePluginsDir) &&
      trustStore.isWorkspaceTrusted(workspaceDir, "plugins")
    ) {
      try {
        for (const entry of readdirSync(workspacePluginsDir, {
          withFileTypes: true,
        })) {
          if (
            entry.isFile() &&
            /\.(?:ts|js|mjs|mts)$/i.test(entry.name)
          ) {
            await pluginHost
              .loadPlugin(join(workspacePluginsDir, entry.name), {
                workspaceDir,
                trustStore,
                requireWorkspaceTrust: true,
                cwd: workspaceDir,
              })
              .catch(() => {});
          } else if (entry.isDirectory()) {
            const subDir = join(workspacePluginsDir, entry.name);
            for (const idxName of ["index.ts", "index.js", "index.mjs"]) {
              const candidate = join(subDir, idxName);
              if (existsSync(candidate)) {
                await pluginHost
                  .loadPlugin(candidate, {
                    workspaceDir,
                    trustStore,
                    requireWorkspaceTrust: true,
                    cwd: subDir,
                  })
                  .catch(() => {});
                break;
              }
            }
          }
        }
      } catch {
        // Non-fatal workspace plugin directory read failure
      }
    }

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
    const discoveredSkills = skillLoader.discover();
    const frozenSkillsIndexXml =
      discoveredSkills.length > 0
        ? buildFrozenSkillsIndexXml(discoveredSkills)
        : undefined;

    // Register progressive-disclosure skill tools (`E14-S02`)
    if (!registry.get("activate_skill")) {
      registry.register(createActivateSkillTool(skillLoader));
    }
    if (!registry.get("skill_manage")) {
      registry.register(
        createSkillManageTool({
          skillLoader,
          permissionEngine,
        }),
      );
    }

    // Discover & connect configured MCP servers on boot (non-blocking bounded timeout)
    if (
      ownsMcpManager &&
      !overrides.skipMcpDiscovery &&
      process.env.HARNESS_SKIP_MCP_DISCOVERY !== "1"
    ) {
      const discoveredMcp = discoverMcpConfigs(workspaceDir, homedir(), {
        trustStore,
        enforceWorkspaceTrust: true,
      });
      if (discoveredMcp.servers.length > 0) {
        await mcpManager
          .connectDiscovered(
            discoveredMcp.servers.map((entry) => entry.config),
            { connectTimeoutMs: 1500, trustStore },
          )
          .catch(() => {});
      }
    }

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

    const storageAdapter = new LocalSqliteStorageAdapter(store);
    const roomManager =
      overrides.roomManager ?? new RoomManager({ stateStore: storageAdapter });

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
        fileHistory,
        invalidateFileTime: (sid, paths) => fileTime.invalidatePaths(sid, paths),
        runWithShadowLock,
        laneScheduler,
        eventBus,
        workspaceDir,
      });

    // Record tool & permission audit trail in SQLite (`E02`)
    const unsubAudit = eventBus.subscribe("*", (ev) => {
      try {
        if (ev.type === "tool.call_completed") {
          store.appendAuditLog({
            spaceId: ev.sessionId,
            actorAgentId: "agent",
            onBehalfOfUserId: "local-user",
            actionType: "tool.call_completed",
            targetResource: ev.toolName,
            provenanceRefs: [ev.toolCallId],
          });
        } else if (ev.type === "permission.resolved") {
          store.appendAuditLog({
            spaceId: ev.sessionId,
            actorAgentId: "agent",
            onBehalfOfUserId: "local-user",
            approvedByUserId: ev.decision === "allow" ? "local-user" : null,
            actionType: `permission.${ev.decision}`,
            targetResource: ev.requestId,
            provenanceRefs: ev.toolCallId ? [ev.toolCallId] : [],
          });
        }
      } catch {
        // Non-fatal audit logging
      }
    });

    const costTracker = new CostTracker({
      catalog: modelRegistry.listModels(),
    });
    const resolvedCapabilities = modelRegistry.getCapabilities(initialModelId);
    const resolvedContextWindow = resolvedCapabilities?.contextWindow ?? 128_000;
    const maxOutputCap = resolvedCapabilities?.maxOutputTokens ?? 4_096;
    const reservedOutputTokens = Math.min(
      maxOutputCap,
      Math.max(512, Math.floor(resolvedContextWindow * 0.25)),
    );
    const contextBudgetMaxTokens = Math.max(
      1_024,
      resolvedContextWindow - reservedOutputTokens,
    );

    // Wire real LLM compaction summarizer + PluginHost session_compacting hook (`E11-S02`, `E14-S03`)
    const compactionPipeline = new CompactionPipeline({
      summarize: async (msgs, mode) => {
        const hookOutcome = await pluginHost
          .runSessionCompacting({
            sessionId: "default",
            messageCount: msgs.length,
          })
          .catch(() => null);
        const extraGuidance = hookOutcome?.additionalContext ?? "";
        const transcript = msgs
          .slice(-24)
          .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
          .join("\n")
          .slice(0, 12_000);
        const res = await generateText({
          model: initialModel,
          prompt: [
            `Summarize the conversation so work can continue seamlessly (${mode} compaction). Preserve file paths, decisions, errors, and next steps.`,
            extraGuidance,
            transcript,
          ]
            .filter(Boolean)
            .join("\n\n"),
        });
        return res.text.trim();
      },
    });

    const engine = new AgentEngine({
      model: initialModel,
      modelId: initialModelId,
      modelRegistry,
      costTracker,
      compaction: compactionPipeline,
      sessionRuntimeRegistry,
      notificationQueue,
      skillsIndexBlock: frozenSkillsIndexXml,
      contextBudget: {
        maxTokens: contextBudgetMaxTokens,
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
      createToolExecutor: (opts) => {
        const extendedOpts = opts as typeof opts & {
          allocOrdinal?: () => number;
          stepIndex?: number;
          onToolEmittedItem?: (item: TurnItem) => void | Promise<void>;
        };
        return new StreamingToolExecutor({
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          workspaceDir: opts.workspaceDir,
          registry: (opts.toolRegistry as ToolRegistry | undefined) ?? registry,
          abortSignal: opts.abortSignal,
          permissionCeiling: opts.permissionCeiling,
          agentDepth: opts.agentDepth,
          parentSessionId: opts.parentSessionId,
          parentItemId: opts.parentItemId,
          eventBus: opts.eventBus,
          ...(extendedOpts.allocOrdinal
            ? { allocOrdinal: extendedOpts.allocOrdinal }
            : {}),
          ...(extendedOpts.stepIndex !== undefined
            ? { stepIndex: extendedOpts.stepIndex }
            : {}),
          ...(extendedOpts.onToolEmittedItem
            ? { onToolEmittedItem: extendedOpts.onToolEmittedItem }
            : {}),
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
              toolCallId: ctx.toolCallId,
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
              toolCallId: ctx.toolCallId,
              toolName: ctx.toolName,
              args: ctx.args,
              ok: ctx.error === undefined,
              result: ctx.output,
              error: ctx.error,
            });
          },
          redactOutput: (value) => tokenVault.redactObject(value),
        });
      },
    });
    engineRef = engine;

    const worktreeManager = existsSync(join(workspaceDir, ".git"))
      ? new WorktreeManager({ repoDir: workspaceDir, worktreeStore: store })
      : undefined;
    worktreeManager?.restoreFromStore();

    const resolveAgentPersona = (name: string): ResolvedAgentPersona | null => {
      const found = agentRegistry.get(name);
      if (!found) return null;
      return {
        name: found.name,
        systemPrompt: found.systemPrompt,
        ...(found.model ? { modelId: found.model } : {}),
        ...(found.effort ? { effortLevel: found.effort } : {}),
        ...(found.tools.length > 0 ? { allowedTools: found.tools } : {}),
      };
    };

    const orchestrator =
      overrides.orchestrator ??
      new SubagentOrchestrator({
        engine,
        eventBus,
        laneScheduler,
        permissionEngine,
        worktreeManager,
        taskRegistry,
        agentPersonaResolver: resolveAgentPersona,
      });

    processManager.setTaskOutputResolver((task) =>
      orchestrator.getTaskOutput(task.id),
    );

    if (!registry.get("spawn_subagent")) {
      registry.register(
        createSpawnSubagentTool(
          async ({
            role,
            prompt,
            maxSteps,
            isolation,
            run_in_background,
            agent,
            fork,
            context,
          }) => {
            let parentMessages: ModelMessage[] | undefined;
            let cacheSafeParams: CacheSafeParams | undefined;
            if (fork) {
              parentMessages = await loadSessionModelMessages(
                store,
                getTree,
                context.sessionId,
              );
              cacheSafeParams = {
                modelId: engine.getModelId(context.sessionId),
                effortLevel: engine.getEffortLevel(context.sessionId),
                toolRegistry: registry,
                ...(frozenSkillsIndexXml
                  ? { skillsIndexBlock: frozenSkillsIndexXml }
                  : {}),
              };
            }
            return orchestrator.dispatchForTool({
              parentSessionId: context.sessionId,
              parentItemId: context.toolCallId,
              parentTurnId: context.turnId,
              role,
              prompt,
              workspaceDir: context.workspaceDir,
              parentDepth: context.agentDepth ?? 0,
              parentPermissionCeiling: context.permissionCeiling,
              maxSteps,
              isolation,
              run_in_background,
              agent,
              fork,
              ...(fork ? { parentMessages, cacheSafeParams } : {}),
              abortSignal: context.abortSignal,
            });
          },
        ),
      );
    }

    const swarmMailbox = new SwarmMailbox({
      dir: join(stateDir, "swarm-mailbox"),
    });
    const sharedTaskGraph = new SharedTaskGraph({
      filePath: join(stateDir, "swarm-tasks.json"),
    });
    const sharedArtifactManager = new SharedArtifactManager({ store });

    const coordinator =
      overrides.coordinator ??
      new CoordinatorMode({
        orchestrator,
        worktreeManager,
        engine,
        eventBus,
        mailbox: swarmMailbox,
        taskGraph: sharedTaskGraph,
        fileLockManager,
        sharedArtifactManager,
      });

    const cronScheduler =
      overrides.cronScheduler ??
      new CronScheduler({
        laneScheduler,
        agentEngine: engine,
        eventBus,
        store,
        taskRegistry,
      });

    const autoDream =
      process.env.HARNESS_AUTO_DREAM !== "0"
        ? new AutoDreamConsolidator({
            stateDir,
            workspaceDir,
            artifactManager: sharedArtifactManager,
            eventBus,
            distributedLock: storageAdapter,
          })
        : undefined;

    if (autoDream) {
      cronScheduler.register(
        autoDream.createCronJobConfig({
          schedule: process.env.HARNESS_AUTO_DREAM_CRON?.trim() || "0 * * * *",
        }),
      );
    }

    const unsubAutoDream = autoDream
      ? eventBus.subscribe("turn.completed", (ev) => {
          if (ev.type === "turn.completed") {
            try {
              autoDream.recordSessionTouched(ev.sessionId);
            } catch {
              // Non-fatal AutoDream session tracking
            }
          }
        })
      : undefined;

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
      storageAdapter,
      eventBus,
      laneScheduler,
      sessionRuntimeRegistry,
      taskRegistry,
      notificationQueue,
      processManager,
      fileTime,
      fileHistory,
      lspManager,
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
      sharedTaskGraph,
      trustStore,
      cronScheduler,
      autoDream,
      egressProxy,
      onModeChange,
      onModelChange,
      setInteractiveApprovalHandler,
      async cleanup() {
        unsubAutoDream?.();
        unsubAudit();
        cronScheduler.stop();
        await lspManager.shutdownAll().catch(() => {});
        await processManager.dispose().catch(() => {});
        if (egressProxy) {
          await egressProxy.stop().catch(() => {});
        }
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

/** Constructs a GatewayServer wired with all runtime services including MarketplaceManager, AgentRegistry, TaskRegistry, ProcessManager, FileTime, and LocalSqliteStorageAdapter. */
export function createGatewayRuntime(
  runtime: CliRuntime,
  options: {
    hostname?: string;
    port?: number;
    daemonToken?: string;
    uiCapabilityToken?: string;
    corsAllowedOrigins?: string[];
  } = {},
): GatewayServer {
  const readTaskOutput = (
    idOrPath: string,
    opts?: { offset?: number; limit?: number },
  ): string | null => {
    const offset = Math.max(0, opts?.offset ?? 0);
    const limit = Math.max(1, opts?.limit ?? 65_536);
    const subagentOut = runtime.orchestrator.getTaskOutput(idOrPath);
    if (typeof subagentOut === "string") {
      const buf = Buffer.from(subagentOut, "utf8");
      return buf.subarray(offset, offset + limit).toString("utf8");
    }
    const task = runtime.store.getTask(idOrPath);
    if (task?.outputPath) {
      const content = readBoundedTaskLog(task.outputPath, offset, limit);
      if (content !== null) {
        return content;
      }
    }
    const tasksDir = resolve(runtime.stateDir, "tasks");
    const candidatePath =
      idOrPath.includes("/") || idOrPath.includes("\\")
        ? resolve(idOrPath)
        : join(tasksDir, `${idOrPath}.log`);
    if (
      candidatePath === tasksDir ||
      candidatePath.startsWith(`${tasksDir}/`) ||
      candidatePath.startsWith(`${tasksDir}\\`)
    ) {
      return readBoundedTaskLog(candidatePath, offset, limit);
    }
    return null;
  };

  return new GatewayServer({
    hostname: options.hostname ?? DEFAULT_GATEWAY_HOST,
    port: options.port ?? DEFAULT_GATEWAY_PORT,
    daemonToken: options.daemonToken,
    uiCapabilityToken:
      options.uiCapabilityToken ??
      (process.env.HARNESS_UI_CAP_TOKEN?.trim() || undefined),
    whatsappVerifyToken:
      process.env.HARNESS_WHATSAPP_VERIFY_TOKEN?.trim() || undefined,
    corsAllowedOrigins: options.corsAllowedOrigins ?? [
      ...DEFAULT_DESKTOP_CORS_ORIGINS,
    ],
    eventBus: runtime.eventBus,
    laneScheduler: runtime.laneScheduler,
    agentEngine: runtime.engine,
    store: runtime.store,
    storageAdapter: runtime.storageAdapter,
    taskRegistry: runtime.taskRegistry,
    processManager: {
      get: (id) => runtime.taskRegistry.get(id),
      list: () => runtime.processManager.listTasks(),
      readOutput: (id, opts) => readTaskOutput(id, opts),
      stop: async (id) => {
        const res = await runtime.processManager.stopTask(id);
        return res.ok;
      },
      kill: async (id) => {
        const res = await runtime.processManager.stopTask(id);
        return res.ok;
      },
    },
    outputStore: {
      read: (id, opts) => readTaskOutput(id, opts),
    },
    fileTime: runtime.fileTime,
    getTree: runtime.getTree,
    costTracker: runtime.costTracker,
    worktreeManagerFactory: (repoDir) =>
      new WorktreeManager({ repoDir, worktreeStore: runtime.store }),
    ...(process.env.HARNESS_ENVD_URL?.trim() &&
    process.env.HARNESS_DISABLE_REMOTE_EXECUTION !== "1"
      ? {
          spaceSandboxOptions: {
            envdEndpoint: {
              wsUrl: process.env.HARNESS_ENVD_URL.trim(),
              token:
                process.env.HARNESS_ENVD_TOKEN?.trim() ||
                options.daemonToken ||
                "",
            },
          },
        }
      : {}),
    approvalPolicy: runtime.approvalPolicy,
    checkpointManager: runtime.checkpointManager,
    shadowGit: runtime.shadowGit,
    workspaceDir: runtime.workspaceDir,
    modelRegistry: runtime.modelRegistry,
    cronScheduler: runtime.cronScheduler,
    orchestrator: runtime.orchestrator,
    swarmProvider: async () => {
      const tasks = runtime.orchestrator.list();
      const graphTasks = await runtime.sharedTaskGraph
        .listTasks()
        .catch(() => []);
      const byParent = new Map<string, typeof tasks>();
      for (const task of tasks) {
        const bucket = byParent.get(task.parentSessionId) ?? [];
        bucket.push(task);
        byParent.set(task.parentSessionId, bucket);
      }
      const swarms: Array<Record<string, unknown>> = [];
      for (const [parentSessionId, workers] of byParent.entries()) {
        swarms.push({
          parentSessionId,
          activeCount: workers.filter((w) => w.status === "running").length,
          totalCount: workers.length,
          workers,
        });
      }
      if (swarms.length === 0 && graphTasks.length > 0) {
        swarms.push({
          parentSessionId: "default",
          activeCount: graphTasks.filter((t) => t.status === "in_progress")
            .length,
          totalCount: graphTasks.length,
          sharedTasks: graphTasks,
        });
      }
      return swarms;
    },
    onReloadSecrets: async (envUpdates) => {
      if (envUpdates) {
        for (const [key, value] of Object.entries(envUpdates)) {
          if (value.trim().length > 0) {
            process.env[key] = value;
          } else {
            delete process.env[key];
          }
        }
      }
      const activeModelId = runtime.engine.getModelId();
      try {
        runtime.engine.setModel(activeModelId);
      } catch {
        // Ignore if active model uses a static mock/custom instance
      }
    },
    onUpdateOllamaHost: async (host) => {
      process.env.OLLAMA_HOST = host;
      const models = await discoverOllamaModels({
        baseUrl: host,
        timeoutMs: 1_500,
      });
      if (models.length > 0) {
        runtime.modelRegistry.registerModels(models);
      }
    },
    onTestModel: async ({ provider, apiKey, baseUrl, modelId }) => {
      if (provider === "ollama") {
        const targetBase = (
          baseUrl ??
          process.env.OLLAMA_HOST ??
          "http://127.0.0.1:11434"
        ).replace(/\/+$/, "");
        try {
          new URL(targetBase);
        } catch {
          return { ok: false, message: "Invalid Ollama baseUrl" };
        }
        try {
          const res = await fetch(`${targetBase}/api/tags`, {
            method: "GET",
            signal: AbortSignal.timeout(3_000),
          });
          if (!res.ok) {
            return {
              ok: false,
              message: `Ollama responded with HTTP ${res.status}`,
            };
          }
          const json = (await res.json()) as {
            models?: Array<{ name?: string; model?: string }>;
          };
          const models = (json.models ?? [])
            .map((m) => m.name ?? m.model ?? "")
            .filter(Boolean);
          const discovered = await discoverOllamaModels({
            baseUrl: targetBase,
            timeoutMs: 1_500,
          }).catch(() => []);
          if (discovered.length > 0) {
            runtime.modelRegistry.registerModels(discovered);
          }
          return {
            ok: true,
            message: `Connected to Ollama (${models.length} model${models.length === 1 ? "" : "s"})`,
            models,
          };
        } catch (err) {
          return {
            ok: false,
            message:
              err instanceof Error ? err.message : "Failed to reach Ollama",
          };
        }
      }

      if (provider === "openai-compatible") {
        const targetBase = (
          baseUrl ??
          process.env.OPENAI_COMPATIBLE_BASE_URL ??
          ""
        ).replace(/\/+$/, "");
        if (!targetBase) {
          return {
            ok: false,
            message: "Missing OpenAI-Compatible base URL",
          };
        }
        try {
          new URL(targetBase);
        } catch {
          return { ok: false, message: "Invalid OpenAI-Compatible baseUrl" };
        }
        const resolvedCompatKey =
          apiKey ?? process.env.OPENAI_COMPATIBLE_API_KEY?.trim();
        const modelsUrl = targetBase.endsWith("/v1")
          ? `${targetBase}/models`
          : `${targetBase}/v1/models`;
        const headers: Record<string, string> = {};
        if (resolvedCompatKey) {
          headers.authorization = `Bearer ${resolvedCompatKey}`;
        }
        try {
          const res = await fetch(modelsUrl, {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(4_000),
          });
          if (!res.ok) {
            return {
              ok: false,
              message: `OpenAI-Compatible endpoint returned HTTP ${res.status}`,
            };
          }
          const payload = (await res.json().catch(() => ({}))) as {
            data?: Array<{ id?: string }>;
          };
          const models = (payload.data ?? [])
            .map((m) => m.id ?? "")
            .filter(Boolean);
          return {
            ok: true,
            message:
              models.length > 0
                ? `Connected to OpenAI-Compatible API (${models.length} model${models.length === 1 ? "" : "s"})`
                : "Connected to OpenAI-Compatible API",
            models,
          };
        } catch (err) {
          return {
            ok: false,
            message:
              err instanceof Error
                ? err.message
                : "Failed to reach OpenAI-Compatible endpoint",
          };
        }
      }

      const defaultModelByProvider: Record<string, string> = {
        anthropic: DEFAULT_MODEL,
        openai: "openai/gpt-4.1",
        google: "google/gemini-3.5-flash-lite",
        gemini: "google/gemini-3.5-flash-lite",
        openrouter: "openrouter/anthropic/claude-sonnet-4-6",
        deepseek: "deepseek/deepseek-chat",
        xai: "xai/grok-3",
        groq: "groq/llama-3.3-70b-versatile",
        mistral: "mistral/mistral-large-latest",
      };
      const targetModelId =
        modelId ?? defaultModelByProvider[provider] ?? runtime.engine.getModelId();
      try {
        runtime.modelRegistry.resolve(targetModelId, {
          providerCredentials: {
            ...(provider === "anthropic" && (apiKey || baseUrl)
              ? { anthropic: { apiKey, baseURL: baseUrl } }
              : {}),
            ...(provider === "openai" && (apiKey || baseUrl)
              ? { openai: { apiKey, baseURL: baseUrl } }
              : {}),
            ...((provider === "google" || provider === "gemini") &&
            (apiKey || baseUrl)
              ? { google: { apiKey, baseURL: baseUrl } }
              : {}),
            ...(provider !== "anthropic" &&
            provider !== "openai" &&
            provider !== "google" &&
            provider !== "gemini" &&
            (apiKey || baseUrl)
              ? {
                  openaiCompatible: {
                    name: provider,
                    apiKey,
                    baseURL: baseUrl,
                  },
                }
              : {}),
          },
        });
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }

      const envKeyMap: Record<string, string> = {
        anthropic: "ANTHROPIC_API_KEY",
        openai: "OPENAI_API_KEY",
        google: "GOOGLE_GENERATIVE_AI_API_KEY",
        gemini: "GEMINI_API_KEY",
      };
      const resolvedKey =
        apiKey?.trim() ||
        (envKeyMap[provider] ? process.env[envKeyMap[provider]!]?.trim() : undefined) ||
        (provider === "google" ? process.env.GEMINI_API_KEY?.trim() : undefined) ||
        (provider === "gemini"
          ? process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()
          : undefined);

      if (!resolvedKey) {
        return {
          ok: false,
          message: `Missing API key for provider "${provider}"`,
        };
      }

      try {
        let probeUrl = "";
        const probeHeaders: Record<string, string> = {};
        if (provider === "anthropic") {
          const root = (baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
          probeUrl = `${root}/v1/models`;
          probeHeaders["x-api-key"] = resolvedKey;
          probeHeaders["anthropic-version"] = "2023-06-01";
        } else if (provider === "openai") {
          const root = (baseUrl ?? "https://api.openai.com").replace(/\/+$/, "");
          probeUrl = `${root}/v1/models`;
          probeHeaders.authorization = `Bearer ${resolvedKey}`;
        } else if (provider === "google" || provider === "gemini") {
          const root = (baseUrl ?? "https://generativelanguage.googleapis.com").replace(
            /\/+$/,
            "",
          );
          probeUrl = `${root}/v1beta/models?key=${encodeURIComponent(resolvedKey)}`;
        } else {
          return {
            ok: true,
            message: `Verified configuration for "${targetModelId}"`,
          };
        }

        const probeRes = await fetch(probeUrl, {
          method: "GET",
          headers: probeHeaders,
          signal: AbortSignal.timeout(4_000),
        });
        if (!probeRes.ok) {
          return {
            ok: false,
            message: `${provider} API returned HTTP ${probeRes.status}`,
          };
        }
        const payload = (await probeRes.json().catch(() => ({}))) as {
          data?: unknown[];
          models?: unknown[];
        };
        const count = Array.isArray(payload.data)
          ? payload.data.length
          : Array.isArray(payload.models)
            ? payload.models.length
            : undefined;
        return {
          ok: true,
          message:
            count !== undefined
              ? `Connected to ${provider} API (${count} models)`
              : `Connected to ${provider} API`,
        };
      } catch (err) {
        return {
          ok: false,
          message:
            err instanceof Error
              ? err.message
              : `Failed to reach ${provider} API`,
        };
      }
    },
    onUpdateSettings: async (patch) => {
      const nextModel =
        typeof patch.defaultModel === "string" && patch.defaultModel.trim()
          ? patch.defaultModel.trim()
          : typeof patch.modelId === "string" && patch.modelId.trim()
            ? patch.modelId.trim()
            : undefined;
      if (nextModel) {
        try {
          runtime.onModelChange(nextModel);
        } catch {
          // Ignore unknown model patch
        }
      }
      const nextMode =
        typeof patch.approvalMode === "string"
          ? patch.approvalMode
          : typeof patch.defaultApprovalMode === "string"
            ? patch.defaultApprovalMode
            : undefined;
      if (
        nextMode &&
        VALID_APPROVAL_MODES.has(nextMode as ApprovalMode)
      ) {
        runtime.onModeChange(nextMode as ApprovalMode);
      }
      if (typeof patch.ollamaHost === "string" && patch.ollamaHost.trim()) {
        process.env.OLLAMA_HOST = patch.ollamaHost.trim();
        const discovered = await discoverOllamaModels({
          baseUrl: patch.ollamaHost.trim(),
          timeoutMs: 1_500,
        }).catch(() => []);
        if (discovered.length > 0) {
          runtime.modelRegistry.registerModels(discovered);
        }
      }
    },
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

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "error";
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  version: string;
  workspaceDir: string;
  stateDir: string;
  checks: DoctorCheckItem[];
}

function maskEnvPresence(
  env: Record<string, string | undefined>,
  key: string,
): string {
  const val = env[key]?.trim();
  if (!val) return "not set";
  return `configured (len=${val.length})`;
}

/**
 * Runs local diagnostics (`harness doctor [--json]`) inspecting Bun, `rg`,
 * Seatbelt/`bwrap`, Ollama (`/api/tags` + `/api/show`), masked provider keys,
 * MCP configs, SQLite WAL, and `~/.harness/daemon.json`.
 */
export async function runDoctorChecks(options: {
  workspaceDir?: string;
  stateDir?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
} = {}): Promise<DoctorReport> {
  const env = options.env ?? process.env;
  const workspaceDir = resolve(options.workspaceDir ?? process.cwd());
  const stateDir = resolve(options.stateDir ?? join(homedir(), ".harness"));
  const checks: DoctorCheckItem[] = [];

  // 1. Bun runtime
  checks.push({
    name: "bun",
    status: typeof Bun !== "undefined" ? "ok" : "error",
    detail: typeof Bun !== "undefined" ? `Bun ${Bun.version}` : "Bun runtime unavailable",
  });

  // 2. Ripgrep (`rg`)
  const rgPath = typeof Bun !== "undefined" ? Bun.which("rg") : null;
  checks.push({
    name: "ripgrep",
    status: rgPath ? "ok" : "warn",
    detail: rgPath ? `Found at ${rgPath}` : "rg not found on PATH (using slower JS fallback)",
  });

  // 3. Sandbox backend (`seatbelt` / `bwrap`)
  const sandboxBin =
    process.platform === "darwin"
      ? Bun.which("sandbox-exec")
      : Bun.which("bwrap");
  checks.push({
    name: "sandbox",
    status: sandboxBin ? "ok" : "warn",
    detail: sandboxBin
      ? `${process.platform === "darwin" ? "Seatbelt" : "Bubblewrap"} available (${sandboxBin})`
      : "No native OS sandbox binary found on PATH",
  });

  // 4. Local Ollama (`/api/tags` + `/api/show`)
  try {
    const models = await discoverOllamaModels({
      timeoutMs: 350,
      fetchFn: options.fetchFn,
    });
    if (models.length > 0) {
      const first = models[0]!;
      const showInfo = await queryOllamaModelInfo(first.modelName, {
        timeoutMs: 350,
        fetchFn: options.fetchFn,
      });
      checks.push({
        name: "ollama",
        status: "ok",
        detail: `${models.length} model(s) discovered; sample ${first.id} (ctx=${showInfo?.contextWindow ?? first.contextWindow})`,
      });
    } else {
      checks.push({
        name: "ollama",
        status: "warn",
        detail: "Ollama not reachable or no models pulled at 127.0.0.1:11434",
      });
    }
  } catch {
    checks.push({
      name: "ollama",
      status: "warn",
      detail: "Ollama probe failed",
    });
  }

  // 5. Masked provider keys (NEVER expose raw secret values)
  const providerKeys = [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GEMINI_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "OPENROUTER_API_KEY",
    "OLLAMA_API_KEY",
  ];
  const configuredProviders = providerKeys.filter((k) => Boolean(env[k]?.trim()));
  checks.push({
    name: "provider_keys",
    status: configuredProviders.length > 0 ? "ok" : "warn",
    detail: providerKeys.map((k) => `${k}: ${maskEnvPresence(env, k)}`).join(", "),
  });

  // 6. MCP configs
  const mcpDiscovered = discoverMcpConfigs(workspaceDir);
  checks.push({
    name: "mcp_configs",
    status: mcpDiscovered.warnings.length > 0 ? "warn" : "ok",
    detail: `${mcpDiscovered.servers.length} server(s) discovered${mcpDiscovered.warnings.length > 0 ? ` (${mcpDiscovered.warnings.length} warning(s))` : ""}`,
  });

  // 7. SQLite WAL health
  try {
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(stateDir, "state.db");
    const db = new SqliteStore(dbPath);
    db.listSessions(1);
    db.close();
    checks.push({
      name: "sqlite_wal",
      status: "ok",
      detail: `SQLite WAL healthy at ${dbPath}`,
    });
  } catch (err) {
    checks.push({
      name: "sqlite_wal",
      status: "error",
      detail: `SQLite check failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 8. Shared daemon.json status
  const daemonPath = getDaemonDiscoveryPath(stateDir);
  const discoveredDaemon = await discoverHealthyDaemon({
    stateDir,
    fetchFn: options.fetchFn,
    timeoutMs: 400,
  });
  checks.push({
    name: "daemon_discovery",
    status: "ok",
    detail: discoveredDaemon
      ? `Healthy daemon at ${discoveredDaemon.record.url} (pid=${discoveredDaemon.record.pid})`
      : `No running daemon recorded at ${daemonPath}`,
  });

  return {
    ok: !checks.some((c) => c.status === "error"),
    version: CLI_VERSION,
    workspaceDir,
    stateDir,
    checks,
  };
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

  if (argv[0] === "login" || argv[0] === "logout" || argv[0] === "whoami") {
    return runCloudAuthCommand(argv, { stdout, stderr });
  }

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

  if (parsed.command === "doctor") {
    const report = await runDoctorChecks({
      workspaceDir: parsed.workspaceDir,
      stateDir: parsed.stateDir,
    });
    if (parsed.json) {
      stdout.write(`${JSON.stringify(report)}\n`);
    } else {
      stdout.write(`Harness Doctor v${report.version}\n`);
      for (const item of report.checks) {
        const badge =
          item.status === "ok"
            ? "[OK]"
            : item.status === "warn"
              ? "[WARN]"
              : "[ERR]";
        stdout.write(`  ${badge} ${item.name}: ${item.detail}\n`);
      }
    }
    return report.ok ? 0 : 1;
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

  const attachStateDir = resolve(parsed.stateDir ?? join(homedir(), ".harness"));
  const attachWorkspaceDir = resolve(parsed.workspaceDir ?? process.cwd());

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
    if (parsed.attach && !parsed.noAttach) {
      const discovered = await discoverHealthyDaemon({
        stateDir: attachStateDir,
      });
      if (discovered) {
        const sessionId = parsed.sessionId ?? crypto.randomUUID();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(discovered.record.token
            ? { Authorization: `Bearer ${discovered.record.token}` }
            : {}),
        };
        let turnRes: Response;
        try {
          turnRes = await fetch(
            `${discovered.record.url}/api/sessions/${encodeURIComponent(sessionId)}/turns`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({
                input: prompt,
                workspaceDir: attachWorkspaceDir,
                channel: "cli",
              }),
            },
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (parsed.json) {
            stdout.write(
              `${JSON.stringify({ ok: false, attached: true, daemonUrl: discovered.record.url, error: message })}\n`,
            );
          } else {
            stderr.write(`Error communicating with daemon at ${discovered.record.url}: ${message}\n`);
          }
          return 1;
        }
        let payload: Record<string, unknown> = {};
        try {
          payload = (await turnRes.json()) as Record<string, unknown>;
        } catch {
          // Non-JSON daemon error body
        }
        if (turnRes.ok) {
          if (parsed.json) {
            stdout.write(
              `${JSON.stringify({ ok: true, attached: true, daemonUrl: discovered.record.url, ...payload })}\n`,
            );
          } else {
            const txt = extractDispatchResultText(payload);
            stdout.write(txt.endsWith("\n") ? txt : `${txt}\n`);
          }
          return 0;
        }
        const errMsg =
          typeof payload.error === "string"
            ? payload.error
            : typeof payload.message === "string"
              ? payload.message
              : `Daemon returned HTTP ${turnRes.status}`;
        if (parsed.json) {
          stdout.write(
            `${JSON.stringify({ ok: false, attached: true, daemonUrl: discovered.record.url, status: turnRes.status, error: errMsg })}\n`,
          );
        } else {
          stderr.write(`Error (${turnRes.status}) from daemon at ${discovered.record.url}: ${errMsg}\n`);
        }
        return 1;
      }
    }
  }

  const canAutoAttach =
    !parsed.noAttach &&
    !overrides.model &&
    !overrides.modelRegistry &&
    !overrides.store &&
    !overrides.eventBus &&
    !overrides.requestInteractiveApproval;

  if (parsed.command === "acp" && canAutoAttach) {
    const discovered = await discoverHealthyDaemon({
      stateDir: attachStateDir,
    });
    if (discovered) {
      const baseUrl = discovered.record.url.replace(/\/+$/, "");
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(discovered.record.token
          ? { Authorization: `Bearer ${discovered.record.token}` }
          : {}),
      };
      const daemonEventBus = new EventBus();
      const closeBridge = connectDaemonEventBridge(
        discovered.record,
        daemonEventBus,
      );
      const acp = new AcpAdapter({
        eventBus: daemonEventBus,
        workspaceDir: attachWorkspaceDir,
        input: stdin,
        output: stdout,
        agentVersion: CLI_VERSION,
        onPrompt: async (ctx) => {
          const res = await fetch(
            `${baseUrl}/api/sessions/${encodeURIComponent(ctx.sessionId)}/turns`,
            {
              method: "POST",
              headers,
              signal: ctx.abortSignal,
              body: JSON.stringify({
                input: ctx.prompt,
                workspaceDir: ctx.workspaceDir,
                channel: "acp",
              }),
            },
          );
          if (!res.ok) {
            throw new Error(`Daemon turn failed with HTTP ${res.status}`);
          }
          const payload = (await res.json()) as Record<string, unknown>;
          const resultObj =
            payload.result && typeof payload.result === "object"
              ? (payload.result as Record<string, unknown>)
              : {};
          return {
            text: extractDispatchResultText(payload),
            turnId:
              typeof resultObj.turnId === "string"
                ? resultObj.turnId
                : undefined,
            usage:
              resultObj.usage && typeof resultObj.usage === "object"
                ? (resultObj.usage as {
                    inputTokens: number;
                    outputTokens: number;
                    cacheReadTokens?: number;
                    cacheWriteTokens?: number;
                  })
                : undefined,
          };
        },
        onSetMode: async ({ sessionId: sid, mode }) => {
          await fetch(`${baseUrl}/api/mode`, {
            method: "POST",
            headers,
            body: JSON.stringify({ sessionId: sid, mode }),
          }).catch(() => {});
        },
        onSetModel: async ({ sessionId: sid, modelId }) => {
          await fetch(`${baseUrl}/api/model`, {
            method: "POST",
            headers,
            body: JSON.stringify({ sessionId: sid, modelId }),
          }).catch(() => {});
        },
        onRewind: async ({ sessionId: sid, checkpointId, scope }) => {
          const res = await fetch(
            `${baseUrl}/api/sessions/${encodeURIComponent(sid)}/rewind`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ checkpointId, scope }),
            },
          );
          const data = (await res.json().catch(() => ({}))) as Record<
            string,
            unknown
          >;
          return {
            ok: res.ok && data.ok !== false,
            sessionId: sid,
            targetCheckpointId: checkpointId,
            scope,
            ...(typeof data.reason === "string"
              ? { reason: data.reason }
              : typeof data.error === "string"
                ? { reason: data.error }
                : {}),
          };
        },
        onDiffResolve: async ({ sessionId: sid, path, hunkId, resolution, comment }) => {
          await fetch(`${baseUrl}/api/diff/apply-resolution`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              sessionId: sid,
              path,
              hunkId,
              resolution,
              ...(comment !== undefined ? { comment } : {}),
            }),
          }).catch(() => {});
        },
      });
      const unsubPerm = daemonEventBus.subscribe("permission.requested", (ev) => {
        if (ev.type !== "permission.requested") return;
        void acp
          .requestPermission({
            sessionId: ev.sessionId,
            toolCallId: ev.toolCallId,
            toolName: ev.toolName,
            args: ev.args,
            reason: ev.reason,
          })
          .then((res) => {
            const extra = res as typeof res & { rulePattern?: string };
            return fetch(
              `${baseUrl}/api/permissions/${encodeURIComponent(ev.requestId)}`,
              {
                method: "POST",
                headers,
                body: JSON.stringify({
                  decision: res.decision,
                  ...(res.reason ? { reason: res.reason } : {}),
                  ...(res.scope ? { scope: res.scope } : {}),
                  ...(extra.rulePattern ? { rulePattern: extra.rulePattern } : {}),
                }),
              },
            );
          })
          .catch(() => {});
      });
      try {
        acp.start();
        await acp.waitUntilClosed();
        return 0;
      } finally {
        unsubPerm();
        closeBridge();
        daemonEventBus.clear();
      }
    }
  }

  if (parsed.command === "tui" && canAutoAttach) {
    const discovered = await discoverHealthyDaemon({
      stateDir: attachStateDir,
    });
    if (discovered) {
      const sessionId = parsed.sessionId ?? "default";
      const baseUrl = discovered.record.url.replace(/\/+$/, "");
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(discovered.record.token
          ? { Authorization: `Bearer ${discovered.record.token}` }
          : {}),
      };
      const daemonEventBus = new EventBus();
      const closeBridge = connectDaemonEventBridge(
        discovered.record,
        daemonEventBus,
      );
      let currentMode: ApprovalMode = parsed.mode ?? "manual";
      let currentModelId = parsed.modelId ?? DEFAULT_MODEL;
      try {
        const modeRes = await fetch(
          `${baseUrl}/api/mode?sessionId=${encodeURIComponent(sessionId)}`,
          { headers },
        );
        if (modeRes.ok) {
          const modeJson = (await modeRes.json()) as { mode?: ApprovalMode };
          if (modeJson.mode) currentMode = modeJson.mode;
        }
        const modelRes = await fetch(
          `${baseUrl}/api/model?sessionId=${encodeURIComponent(sessionId)}`,
          { headers },
        );
        if (modelRes.ok) {
          const modelJson = (await modelRes.json()) as { modelId?: string };
          if (modelJson.modelId) currentModelId = modelJson.modelId;
        }
      } catch {
        // Non-fatal initial state query
      }
      const remoteEngine = {
        getApprovalMode: () => currentMode,
        setApprovalMode: (nextMode: ApprovalMode, sid?: SessionId) => {
          currentMode = nextMode;
          void fetch(`${baseUrl}/api/mode`, {
            method: "POST",
            headers,
            body: JSON.stringify({ mode: nextMode, sessionId: sid ?? sessionId }),
          }).catch(() => {});
        },
        getModelId: () => currentModelId,
        setModel: (nextModelId: string, sid?: SessionId) => {
          currentModelId = nextModelId;
          void fetch(`${baseUrl}/api/model`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              modelId: nextModelId,
              sessionId: sid ?? sessionId,
            }),
          }).catch(() => {});
        },
        runTurn: async (
          sid: SessionId,
          input: string,
          opts?: {
            workspaceDir?: string;
            channel?: string;
            abortSignal?: AbortSignal;
          },
        ) => {
          const res = await fetch(
            `${baseUrl}/api/sessions/${encodeURIComponent(sid)}/turns`,
            {
              method: "POST",
              headers,
              signal: opts?.abortSignal,
              body: JSON.stringify({
                input,
                workspaceDir: opts?.workspaceDir ?? attachWorkspaceDir,
                channel: opts?.channel ?? "tui",
              }),
            },
          );
          if (!res.ok) {
            throw new Error(`Daemon turn failed with HTTP ${res.status}`);
          }
          const payload = (await res.json()) as Record<string, unknown>;
          const resultObj =
            payload.result && typeof payload.result === "object"
              ? (payload.result as Record<string, unknown>)
              : {};
          return {
            sessionId: sid,
            turnId:
              typeof resultObj.turnId === "string"
                ? resultObj.turnId
                : crypto.randomUUID(),
            text: extractDispatchResultText(payload),
            usage:
              resultObj.usage && typeof resultObj.usage === "object"
                ? resultObj.usage
                : { inputTokens: 0, outputTokens: 0 },
            steps: typeof resultObj.steps === "number" ? resultObj.steps : 1,
          };
        },
      };
      try {
        await runInkTui(
          {
            engine: remoteEngine as unknown as AgentEngine,
            eventBus: daemonEventBus,
            sessionId,
            workspaceDir: attachWorkspaceDir,
            initialPrompt: parsed.prompt,
            initialMode: currentMode,
            initialModelId: currentModelId,
            onModeChange: (nextMode) => {
              remoteEngine.setApprovalMode(nextMode, sessionId);
              return { ok: true, message: `Approval mode set to ${nextMode}.` };
            },
            onModelChange: (nextModelId) => {
              remoteEngine.setModel(nextModelId, sessionId);
              return {
                ok: true,
                modelId: nextModelId,
                message: `Switched model to ${nextModelId}.`,
              };
            },
            onPermissionResponse: async (
              req: PendingApprovalRequest,
              choice: ApprovalGrantChoice,
            ) => {
              await fetch(
                `${baseUrl}/api/permissions/${encodeURIComponent(req.requestId)}`,
                {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    decision: choice === "deny" ? "deny" : "allow",
                    ...(choice === "allow_session"
                      ? { scope: "allow_session", rulePattern: req.toolName }
                      : {}),
                  }),
                },
              ).catch(() => {});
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
        closeBridge();
        daemonEventBus.clear();
      }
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

    if (parsed.command === "mcp-serve") {
      const mcpServer = new McpServer({
        name: "harness",
        version: CLI_VERSION,
        registry: runtime.registry,
        permissionEngine: runtime.permissionEngine,
        tokenVault: runtime.tokenVault,
        workspaceDir: runtime.workspaceDir,
        permissionCeiling: "allow",
        // Fail closed for non-interactive MCP stdio/HTTP ask-gated tools
        onPermissionAsk: () => false,
      });

      if (parsed.port !== undefined && !parsed.stdio) {
        const handle = mcpServer.serveHttp({
          hostname: parsed.host ?? DEFAULT_GATEWAY_HOST,
          port: parsed.port,
        });
        stdout.write(
          parsed.json
            ? `${JSON.stringify({ ok: true, mode: "mcp-serve", url: handle.url, port: handle.port })}\n`
            : `Harness MCP server listening on ${handle.url}\n`,
        );
        await new Promise<void>((resolveStop) => {
          const stop = () => {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
            resolveStop();
          };
          if (overrides.abortSignal?.aborted) {
            resolveStop();
            return;
          }
          overrides.abortSignal?.addEventListener("abort", stop, { once: true });
          process.on("SIGINT", stop);
          process.on("SIGTERM", stop);
        });
        handle.stop();
        return 0;
      }

      const stdioInput: ReadableStream<Uint8Array> =
        stdin === process.stdin
          ? Bun.stdin.stream()
          : new ReadableStream<Uint8Array>({
              start(controller) {
                const emitter = stdin as unknown as NodeJS.EventEmitter;
                emitter.on("data", (chunk: Buffer | string) => {
                  controller.enqueue(
                    typeof chunk === "string"
                      ? Buffer.from(chunk, "utf8")
                      : new Uint8Array(chunk),
                  );
                });
                emitter.on("end", () => controller.close());
                emitter.on("error", (err: unknown) => controller.error(err));
              },
            });
      await mcpServer.serveStdio({
        input: stdioInput,
        output: stdout,
      });
      return 0;
    }

    if (parsed.command === "ask") {
      const prompt = parsed.prompt?.trim() ?? "";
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
      const pendingRpcApprovals = new Map<
        string,
        {
          sessionId: SessionId;
          turnId: string;
          toolName: string;
          resolve: (res: { decision: PermissionDecision; reason?: string }) => void;
        }
      >();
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
        onPermissionResolve: ({
          requestId,
          decision,
          reason,
          scope,
          rulePattern,
        }) => {
          const pending = pendingRpcApprovals.get(requestId);
          if (!pending) {
            return false;
          }
          pendingRpcApprovals.delete(requestId);
          const normalizedScope =
            scope === "allow_prefix"
              ? "allow_tool_prefix"
              : scope === "allow_workspace"
                ? "allow_session"
                : scope;
          if (
            normalizedScope &&
            normalizedScope !== "allow_once" &&
            (decision === "allow" ||
              (decision === "deny" && normalizedScope === "always_deny")) &&
            (normalizedScope === "allow_session" ||
              normalizedScope === "always_deny" ||
              normalizedScope === "allow_tool_prefix")
          ) {
            runtime.store.upsertPermissionGrant({
              sessionId: scope === "allow_workspace" ? null : pending.sessionId,
              toolPattern: rulePattern ?? pending.toolName,
              scope: normalizedScope,
              decision: normalizedScope === "always_deny" ? "deny" : decision,
            });
          }
          pending.resolve({ decision, reason });
          return true;
        },
        input: stdin,
        output: stdout,
      });
      runtime.setInteractiveApprovalHandler((req) => {
        if (req.abortSignal.aborted) {
          return { decision: "deny", reason: "Aborted" };
        }
        const requestId = req.requestId ?? req.toolCallId ?? crypto.randomUUID();
        if (!req.requestId) {
          runtime.eventBus.emit({
            type: "permission.requested",
            sessionId: req.sessionId,
            turnId: req.turnId,
            requestId,
            toolCallId: req.toolCallId,
            toolName: req.toolName,
            args: req.args,
            reason: req.reason,
            timestamp: Date.now(),
          });
        }
        return new Promise((resolveApproval) => {
          pendingRpcApprovals.set(requestId, {
            sessionId: req.sessionId,
            turnId: req.turnId,
            toolName: req.toolName,
            resolve: resolveApproval,
          });
          const onAbort = () => {
            if (pendingRpcApprovals.delete(requestId)) {
              resolveApproval({ decision: "deny", reason: "Aborted" });
            }
          };
          req.abortSignal.addEventListener("abort", onAbort, { once: true });
        });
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
        lazyLspManager: runtime.lspManager,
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
      const uiCapToken = process.env.HARNESS_UI_CAP_TOKEN?.trim() || undefined;
      const bindHost = parsed.host ?? DEFAULT_GATEWAY_HOST;
      const bindPort =
        parsed.port !== undefined
          ? parsed.port
          : await resolveDaemonBindPort(DEFAULT_GATEWAY_PORT, bindHost);
      const gateway = createGatewayRuntime(runtime, {
        hostname: bindHost,
        port: bindPort,
        daemonToken,
        uiCapabilityToken: uiCapToken,
      });
      runtime.setInteractiveApprovalHandler(async (req) => {
        const requestId = req.requestId ?? req.toolCallId ?? crypto.randomUUID();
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
            toolCallId: req.toolCallId,
            toolName: req.toolName,
            args: req.args,
            reason: req.reason,
            skipEventBusEmit: Boolean(req.requestId),
          });
          return { decision };
        } finally {
          req.abortSignal.removeEventListener("abort", onAbort);
        }
      });
      const stopMessagingAdapters = registerEnvMessagingAdapters(gateway);
      if (parsed.command === "web") {
        mountWebUi(gateway, {
          defaultSessionId: parsed.sessionId ?? "web-default",
        });
      }
      const info = await gateway.start();
      const discoveryPath = writeDaemonDiscovery(
        {
          pid: process.pid,
          host: bindHost,
          port: info.port,
          url: info.url,
          wsUrl: `${info.url.replace(/^http/i, "ws")}/ws`,
          token: daemonToken,
          uiCapToken,
          workspaceDir: runtime.workspaceDir,
          startedAt: Date.now(),
          version: CLI_VERSION,
        },
        { stateDir: runtime.stateDir },
      );
      stdout.write(
        parsed.json
          ? `${JSON.stringify({ ok: true, mode: parsed.command, discoveryPath, ...info })}\n`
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
      stopMessagingAdapters();
      await gateway.gracefulShutdown();
      removeDaemonDiscovery({
        filePath: discoveryPath,
        expectedPid: process.pid,
      });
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
