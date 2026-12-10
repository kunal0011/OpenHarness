import { FileTime } from "../file-time";
import { ResultOffloader } from "../result-offloader";
import { ToolRegistry, type AnyTool } from "../tool";
import type { CodeRunnerOptions } from "../code-runner";
import { createBashTool, type BashCommandRunner } from "./bash";
import { createExecuteCodeTool } from "./execute-code";
import { createGlobTool } from "./glob";
import { createGrepTool } from "./grep";
import { createHashlineEditTool } from "./hashline-edit";
import { createReadTool } from "./read";
import { createReadToolResultTool } from "./read-tool-result";
import { createToolSearchTool } from "./tool-search";
import { createUpdatePlanTool } from "./update-plan";
import { createWebSearchTool, type WebSearchProvider } from "./web-search";
import { createWriteTool } from "./write";

export const BUILTIN_TOOL_NAMES = [
  "read",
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
] as const;

export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number];

/** Shared dependencies injected into {@link createBuiltinTools}. */
export interface BuiltinToolsDeps {
  registry?: ToolRegistry;
  fileTime?: FileTime;
  resultOffloader?: ResultOffloader;
  webSearchProvider?: WebSearchProvider;
  fetchFn?: typeof fetch;
  bashRunner?: BashCommandRunner;
  bashTimeoutMs?: number;
  bashBaseEnv?: Record<string, string>;
  codeRunnerTimeoutMs?: number;
  codeRunnerAllowedTools?: readonly string[];
  canInvokeToolInCode?: CodeRunnerOptions["canInvokeTool"];
  sandboxRunner?: CodeRunnerOptions["sandboxRunner"];
}

/**
 * Instantiate the 10 core harness tools (`read`, `hashline_edit`, `write`, `bash`,
 * `glob`, `grep`, `web_search`, `read_tool_result`, `ToolSearch`, `execute_code`).
 */
export function createBuiltinTools(deps: BuiltinToolsDeps = {}): AnyTool[] {
  const registry = deps.registry ?? new ToolRegistry();
  const fileTime = deps.fileTime ?? new FileTime();
  const resultOffloader = deps.resultOffloader ?? new ResultOffloader();

  return [
    createReadTool(fileTime),
    createHashlineEditTool(fileTime),
    createWriteTool(fileTime),
    createBashTool({
      defaultTimeoutMs: deps.bashTimeoutMs,
      runner: deps.bashRunner,
      baseEnv: deps.bashBaseEnv,
    }),
    createGlobTool(),
    createGrepTool(),
    createWebSearchTool({
      provider: deps.webSearchProvider,
      fetchFn: deps.fetchFn,
    }),
    createReadToolResultTool(resultOffloader),
    createToolSearchTool(registry),
    createExecuteCodeTool({
      registry,
      allowedTools: deps.codeRunnerAllowedTools,
      canInvokeTool: deps.canInvokeToolInCode,
      timeoutMs: deps.codeRunnerTimeoutMs,
      sandboxRunner: deps.sandboxRunner,
    }),
    createUpdatePlanTool(),
  ];
}

export * from "./hashline";
export * from "./read";
export * from "./hashline-edit";
export * from "./write";
export * from "./bash";
export * from "./glob";
export * from "./grep";
export * from "./web-search";
export * from "./read-tool-result";
export * from "./tool-search";
export * from "./execute-code";
export * from "./update-plan";
export * from "./spawn-subagent";
