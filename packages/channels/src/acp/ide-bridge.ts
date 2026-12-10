import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { z } from "zod";

/** Zod schema validating `~/.harness/ide/<port>.lock` lockfile payloads. */
export const IdeLockfileSchema = z.object({
  port: z.number().int().min(1).max(65535),
  workspaceFolders: z.array(z.string()),
  pid: z.number().int().positive(),
  ideName: z.string().min(1),
  transport: z.enum(["ws", "sse"]),
  runningInWindows: z.boolean().optional(),
  authToken: z.string().optional(),
});

export type IdeLockfilePayload = z.infer<typeof IdeLockfileSchema>;

/** Validated IDE lockfile entry returned by {@link discoverIdeLockfiles}. */
export interface DiscoveredIdeLockfile {
  lockfilePath: string;
  port: number;
  ideName: string;
  transport: "ws" | "sse";
  workspaceFolders: string[];
  pid: number;
  runningInWindows?: boolean;
  authToken?: string;
}

/** Options controlling IDE lockfile discovery and stale lockfile pruning. */
export interface DiscoverIdeLockfilesOptions {
  workspaceDir?: string;
  isPidAlive?: (pid: number) => boolean;
  pruneDead?: boolean;
}

/** Injectable JSON-RPC / WebSocket sender used by {@link IdeDiffClient}. */
export type IdeRpcSender = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

export interface IdeDiffClientOptions {
  sendRpc: IdeRpcSender;
}

export interface IdeOpenDiffParams {
  path: string;
  before: string;
  after: string;
  hunks?: unknown[];
  tabName?: string;
}

export interface IdeCloseTabParams {
  path: string;
  tabName?: string;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function stripTrailingSeparators(targetPath: string): string {
  let current = targetPath;
  while (current.length > 1 && (current.endsWith("/") || current.endsWith("\\"))) {
    current = current.slice(0, -1);
  }
  return current;
}

function matchesWorkspaceFolder(workspaceDir: string, folder: string): boolean {
  const normalizedWorkspace = stripTrailingSeparators(resolve(workspaceDir));
  const normalizedFolder = stripTrailingSeparators(resolve(folder));
  if (normalizedWorkspace === normalizedFolder) {
    return true;
  }
  const prefix = normalizedFolder.endsWith(sep)
    ? normalizedFolder
    : `${normalizedFolder}${sep}`;
  return normalizedWorkspace.startsWith(prefix);
}

/**
 * Scans `ideDir` for `*.lock` files, validates payloads with {@link IdeLockfileSchema},
 * filters dead PIDs (optionally pruning stale files when `pruneDead` is true), and
 * optionally filters by `workspaceDir` matching any `workspaceFolders` prefix.
 */
export function discoverIdeLockfiles(
  ideDir = join(homedir(), ".harness", "ide"),
  opts: DiscoverIdeLockfilesOptions = {},
): DiscoveredIdeLockfile[] {
  if (!existsSync(ideDir)) {
    return [];
  }

  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const entries = readdirSync(ideDir, { withFileTypes: true });
  const results: DiscoveredIdeLockfile[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".lock")) {
      continue;
    }

    const lockfilePath = join(ideDir, entry.name);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(lockfilePath, "utf8"));
    } catch {
      continue;
    }

    const parsed = IdeLockfileSchema.safeParse(rawJson);
    if (!parsed.success) {
      continue;
    }

    const data = parsed.data;
    if (!isPidAlive(data.pid)) {
      if (opts.pruneDead) {
        try {
          rmSync(lockfilePath, { force: true });
        } catch {
          // Best-effort stale lockfile cleanup
        }
      }
      continue;
    }

    if (
      opts.workspaceDir !== undefined &&
      !data.workspaceFolders.some((folder) =>
        matchesWorkspaceFolder(opts.workspaceDir!, folder),
      )
    ) {
      continue;
    }

    results.push({
      lockfilePath,
      port: data.port,
      ideName: data.ideName,
      transport: data.transport,
      workspaceFolders: data.workspaceFolders,
      pid: data.pid,
      ...(data.runningInWindows !== undefined
        ? { runningInWindows: data.runningInWindows }
        : {}),
      ...(data.authToken !== undefined ? { authToken: data.authToken } : {}),
    });
  }

  return results.sort((a, b) => a.lockfilePath.localeCompare(b.lockfilePath));
}

/**
 * Client for `useDiffInIDE`-compatible IDE diff tabs (`openDiff` / `close_tab`)
 * over an injectable JSON-RPC or WebSocket transport sender.
 */
export class IdeDiffClient {
  private readonly sendRpc: IdeRpcSender;

  constructor(senderOrOptions: IdeRpcSender | IdeDiffClientOptions) {
    this.sendRpc =
      typeof senderOrOptions === "function"
        ? senderOrOptions
        : senderOrOptions.sendRpc;
  }

  /** Requests the IDE host to open an interactive side-by-side diff tab. */
  openDiff(params: IdeOpenDiffParams): Promise<unknown> {
    return this.sendRpc("openDiff", {
      path: params.path,
      before: params.before,
      after: params.after,
      hunks: params.hunks ?? [],
      ...(params.tabName !== undefined ? { tab_name: params.tabName } : {}),
    });
  }

  /** Requests the IDE host to close a previously opened diff tab. */
  closeTab(params: IdeCloseTabParams): Promise<unknown> {
    return this.sendRpc("close_tab", {
      path: params.path,
      tab_name: params.tabName ?? params.path,
    });
  }
}
