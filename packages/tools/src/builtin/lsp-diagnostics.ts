import { classifyPath, type PathGuardOptions } from "@harness/sandbox";
import { z } from "zod";
import { defineTool } from "../tool";
import { assertPathAuthorized, type PathAccessAuthorizer } from "./read";

export const lspDiagnosticsInputSchema = z.object({
  path: z.string().min(1).optional(),
  severity: z.enum(["error", "warning", "all"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export interface LspDiagnosticItem {
  file: string;
  line: number;
  character: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
  code?: string | number;
}

export type LspDiagnosticsProvider = (params: {
  workspaceDir: string;
  path?: string;
}) => Promise<readonly LspDiagnosticItem[]> | readonly LspDiagnosticItem[];

export interface LspDiagnosticsToolOptions {
  provider?: LspDiagnosticsProvider;
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
}

export interface LspDiagnosticsToolOutput {
  available: boolean;
  diagnostics: LspDiagnosticItem[];
  total: number;
  truncated: boolean;
  note?: string;
}

/**
 * Read-only LSP diagnostics query tool returning active compiler/type-checker
 * errors for a file or workspace, degrading cleanly when no LSP is available
 * and enforcing PathGuard containment on queried file paths.
 */
export function createLspDiagnosticsTool(
  providerOrOptions?: LspDiagnosticsProvider | LspDiagnosticsToolOptions,
) {
  const provider =
    typeof providerOrOptions === "function"
      ? providerOrOptions
      : providerOrOptions?.provider;
  const pathGuardOptions =
    typeof providerOrOptions === "function"
      ? undefined
      : providerOrOptions?.pathGuardOptions;
  const authorizePath =
    typeof providerOrOptions === "function"
      ? undefined
      : providerOrOptions?.authorizePath;

  return defineTool({
    name: "lsp_diagnostics",
    description:
      "Query active language server (LSP) compiler and type-checker diagnostics for a specific file or the workspace.",
    inputSchema: lspDiagnosticsInputSchema,
    toolKind: "read",
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<LspDiagnosticsToolOutput> {
      let resolvedPath: string | undefined;
      if (input.path) {
        const pathCheck = classifyPath(
          input.path,
          context.workspaceDir,
          pathGuardOptions,
        );
        await assertPathAuthorized(pathCheck, "read", context, authorizePath);
        resolvedPath = pathCheck.resolvedPath;
      }

      if (!provider) {
        return {
          available: false,
          diagnostics: [],
          total: 0,
          truncated: false,
          note: "No language server diagnostics provider is configured.",
        };
      }

      const severityFilter = input.severity ?? "all";
      const limit = input.limit ?? 50;

      const raw = await provider({
        workspaceDir: context.workspaceDir,
        path: resolvedPath,
      });

      const filtered = raw.filter((item) => {
        if (item.file) {
          const itemCheck = classifyPath(
            item.file,
            context.workspaceDir,
            pathGuardOptions,
          );
          if (itemCheck.zone !== "workspace") {
            return false;
          }
        }
        if (severityFilter === "all") return true;
        if (severityFilter === "error") return item.severity === "error";
        return item.severity === "error" || item.severity === "warning";
      });

      const capped = filtered.slice(0, limit);
      return {
        available: true,
        diagnostics: capped,
        total: filtered.length,
        truncated: filtered.length > capped.length,
      };
    },
  });
}
