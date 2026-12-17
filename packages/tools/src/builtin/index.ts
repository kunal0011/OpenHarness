import type { PathGuardOptions, SandboxBackend } from "@harness/sandbox";
import { runCodeInChildProcess, type CodeRunnerOptions } from "../code-runner";
import { FileTime } from "../file-time";
import { ProcessManager } from "../process/process-manager";
import { ResultOffloader } from "../result-offloader";
import { ToolRegistry, type AnyTool } from "../tool";
import {
  createBashTool,
  type BashCommandRunner,
  type BashFilesChangedHook,
} from "./bash";
import {
  createEditTool,
  type PostEditDiagnosticsHook,
  type PreEditBackupHook,
} from "./edit";
import { createExecuteCodeTool } from "./execute-code";
import { createGlobTool } from "./glob";
import { createGrepTool } from "./grep";
import { createHashlineEditTool } from "./hashline-edit";
import {
  createLspDiagnosticsTool,
  type LspDiagnosticsProvider,
} from "./lsp-diagnostics";
import {
  createReadTool,
  type AcquireFileLockHook,
  type BeforeWriteFileHook,
  type PathAccessAuthorizer,
} from "./read";
import { createReadToolResultTool } from "./read-tool-result";
import {
  createRenderCanvasTool,
  type CreateRenderCanvasToolOptions,
} from "./render-canvas";
import {
  createSessionSearchTool,
  type CreateSessionSearchToolOptions,
  type SessionSearchStoreLike,
} from "./session-search";
import { createTaskTools } from "./task-tools";
import { createToolSearchTool } from "./tool-search";
import { createUpdatePlanTool } from "./update-plan";
import {
  createWebSearchTool,
  type DnsLookupFn,
  type WebSearchProvider,
} from "./web-search";
import { createWriteTool } from "./write";

export const BUILTIN_TOOL_NAMES = [
  "read",
  "edit",
  "hashline_edit",
  "write",
  "bash",
  "glob",
  "grep",
  "web_search",
  "read_tool_result",
  "ToolSearch",
  "execute_code",
  "update_plan",
  "session_search",
  "render_canvas",
  "lsp_diagnostics",
  "task_output",
  "task_input",
  "task_stop",
  "task_list",
] as const;

export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

/** Shared dependencies injected into {@link createBuiltinTools}. */
export interface BuiltinToolsDeps {
  registry?: ToolRegistry;
  fileTime?: FileTime;
  resultOffloader?: ResultOffloader;
  processManager?: ProcessManager;
  webSearchProvider?: WebSearchProvider;
  fetchFn?: typeof fetch;
  webSearchLookupFn?: DnsLookupFn;
  bashRunner?: BashCommandRunner;
  bashTimeoutMs?: number;
  bashYieldMs?: number;
  bashBaseEnv?: Record<string, string>;
  sandboxBackend?: SandboxBackend;
  sandboxRequired?: boolean;
  sandboxSupportsTty?: boolean;
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
  onBashFilesChanged?: BashFilesChangedHook;
  onBeforeEdit?: PreEditBackupHook;
  onAfterEdit?: PostEditDiagnosticsHook;
  onBeforeWriteFile?: BeforeWriteFileHook;
  acquireFileLock?: AcquireFileLockHook;
  sessionSearchStore?: SessionSearchStoreLike;
  canAccessSession?: CreateSessionSearchToolOptions["canAccessSession"];
  diagnosticsProvider?: LspDiagnosticsProvider;
  codeRunnerTimeoutMs?: number;
  codeRunnerMaxOutputBytes?: number;
  codeRunnerAllowedTools?: readonly string[];
  canInvokeToolInCode?: CodeRunnerOptions["canInvokeTool"];
  sandboxRunner?: CodeRunnerOptions["sandboxRunner"];
  evaluateCodePermission?: CodeRunnerOptions["evaluatePermission"];
  runCodePermissionAskHook?: CodeRunnerOptions["runPermissionAskHook"];
  reviewCodeSafety?: CodeRunnerOptions["reviewSafety"];
  requestCodeInteractiveApproval?: CodeRunnerOptions["requestInteractiveApproval"];
  runCodePreToolCallHook?: CodeRunnerOptions["runPreToolCallHook"];
  runCodePostToolCallHook?: CodeRunnerOptions["runPostToolCallHook"];
  redactCodeOutput?: CodeRunnerOptions["redactOutput"];
  allocCanvasOrdinal?: CreateRenderCanvasToolOptions["allocOrdinal"];
  onCanvasRendered?: CreateRenderCanvasToolOptions["onCanvasRendered"];
}

function intersectAllowlists(
  base?: readonly string[],
  requested?: readonly string[],
): string[] | undefined {
  if (!base && !requested) {
    return undefined;
  }
  if (!base) {
    return [...requested!];
  }
  if (!requested) {
    return [...base];
  }
  const baseSet = new Set(base);
  return requested.filter((name) => baseSet.has(name));
}

/**
 * Instantiate the core harness tools (`read`, `edit`, `hashline_edit`, `write`,
 * `bash`, `glob`, `grep`, `web_search`, `read_tool_result`, `ToolSearch`,
 * `execute_code`, `update_plan`, `session_search`, `render_canvas`,
 * `lsp_diagnostics`, `task_output`, `task_input`, `task_stop`, `task_list`).
 */
export function createBuiltinTools(deps: BuiltinToolsDeps = {}): AnyTool[] {
  const registry = deps.registry ?? new ToolRegistry();
  const fileTime = deps.fileTime ?? new FileTime();
  const resultOffloader = deps.resultOffloader ?? new ResultOffloader();
  const processManager = deps.processManager ?? new ProcessManager();

  const readToolResult = createReadToolResultTool(resultOffloader);
  const scopedReadToolResult: AnyTool = {
    ...readToolResult,
    async execute(input, context) {
      if (context.abortSignal.aborted) {
        throw new Error("read_tool_result aborted");
      }
      const typed = input as {
        toolCallId?: string;
        filePath?: string;
        offset?: number;
        limit?: number;
      };
      return await resultOffloader.readSlice({
        toolCallId: typed.toolCallId,
        filePath: typed.filePath,
        offset: typed.offset,
        limit: typed.limit,
        sessionId: context.sessionId,
      });
    },
  };

  const baseExecuteCode = createExecuteCodeTool({
    registry,
    allowedTools: deps.codeRunnerAllowedTools,
    canInvokeTool: deps.canInvokeToolInCode,
    timeoutMs: deps.codeRunnerTimeoutMs,
    maxOutputBytes: deps.codeRunnerMaxOutputBytes,
    sandboxRunner: deps.sandboxRunner,
  });

  const wiredExecuteCode: AnyTool = {
    ...baseExecuteCode,
    async execute(input, context) {
      const typed = input as {
        code: string;
        allowedTools?: string[];
        timeoutMs?: number;
      };
      const allowedTools = intersectAllowlists(
        deps.codeRunnerAllowedTools,
        typed.allowedTools,
      );
      return await runCodeInChildProcess(typed.code, context, {
        registry,
        allowedTools,
        canInvokeTool: deps.canInvokeToolInCode,
        timeoutMs: typed.timeoutMs ?? deps.codeRunnerTimeoutMs,
        maxOutputBytes: deps.codeRunnerMaxOutputBytes,
        sandboxRunner: deps.sandboxRunner,
        sandboxRequired: deps.sandboxRequired,
        evaluatePermission: deps.evaluateCodePermission,
        runPermissionAskHook: deps.runCodePermissionAskHook,
        reviewSafety: deps.reviewCodeSafety,
        requestInteractiveApproval: deps.requestCodeInteractiveApproval,
        runPreToolCallHook: deps.runCodePreToolCallHook,
        runPostToolCallHook: deps.runCodePostToolCallHook,
        redactOutput: deps.redactCodeOutput,
      });
    },
  };

  return [
    createReadTool(fileTime, {
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
    }),
    createEditTool(fileTime, {
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
      onBeforeEdit: deps.onBeforeEdit,
      onAfterEdit: deps.onAfterEdit,
      onBeforeWriteFile: deps.onBeforeWriteFile,
      acquireFileLock: deps.acquireFileLock,
    }),
    createHashlineEditTool(fileTime, {
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
      onBeforeEdit: deps.onBeforeEdit,
      onAfterEdit: deps.onAfterEdit,
      onBeforeWriteFile: deps.onBeforeWriteFile,
      acquireFileLock: deps.acquireFileLock,
    }),
    createWriteTool(fileTime, {
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
      onBeforeEdit: deps.onBeforeEdit,
      onAfterEdit: deps.onAfterEdit,
      onBeforeWriteFile: deps.onBeforeWriteFile,
      acquireFileLock: deps.acquireFileLock,
    }),
    createBashTool({
      defaultTimeoutMs: deps.bashTimeoutMs,
      defaultYieldMs: deps.bashYieldMs,
      runner: deps.bashRunner,
      processManager,
      baseEnv: deps.bashBaseEnv,
      sandboxBackend: deps.sandboxBackend,
      sandboxRequired: deps.sandboxRequired,
      sandboxSupportsTty: deps.sandboxSupportsTty,
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
      onFilesChanged: deps.onBashFilesChanged,
    }),
    createGlobTool({
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
    }),
    createGrepTool({
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
    }),
    createWebSearchTool({
      provider: deps.webSearchProvider,
      fetchFn: deps.fetchFn,
      lookupFn: deps.webSearchLookupFn,
    }),
    scopedReadToolResult,
    createToolSearchTool(registry),
    wiredExecuteCode,
    createUpdatePlanTool(),
    createSessionSearchTool({
      store: deps.sessionSearchStore,
      canAccessSession: deps.canAccessSession,
    }),
    createRenderCanvasTool({
      allocOrdinal: deps.allocCanvasOrdinal,
      onCanvasRendered: deps.onCanvasRendered,
    }),
    createLspDiagnosticsTool({
      provider: deps.diagnosticsProvider,
      pathGuardOptions: deps.pathGuardOptions,
      authorizePath: deps.authorizePath,
    }),
    ...createTaskTools(processManager),
  ];
}

export * from "./hashline";
export * from "./read";
export * from "./edit";
export * from "./hashline-edit";
export * from "./write";
export * from "./bash";
export * from "./task-tools";
export * from "./glob";
export * from "./grep";
export * from "./web-search";
export * from "./read-tool-result";
export * from "./tool-search";
export * from "./execute-code";
export * from "./update-plan";
export * from "./session-search";
export * from "./render-canvas";
export * from "./lsp-diagnostics";
export * from "./spawn-subagent";
