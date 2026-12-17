import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  defaultSandboxSpawn,
  sanitizeSandboxEnv,
  type SandboxBackend,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxSpawnFn,
} from "./types";

export interface SeatbeltBackendOptions {
  spawn?: SandboxSpawnFn;
  platform?: NodeJS.Platform;
  which?: (bin: string) => string | null;
  homeDir?: string;
  existsSync?: (path: string) => boolean;
  /** Optional default loopback TCP ports (1-65535) allowed even when `allowNetwork` is false. */
  allowLoopbackPorts?: readonly number[];
}

export interface SeatbeltExecOptions extends SandboxExecOptions {
  /** Scoped loopback TCP ports (1-65535) permitted via `(allow network-outbound (remote ip "localhost:<port>"))` while keeping external network denied. */
  allowLoopbackPorts?: readonly number[];
}

function normalizeLoopbackPorts(ports?: readonly number[]): number[] {
  if (!ports || ports.length === 0) {
    return [];
  }
  const unique = new Set<number>();
  for (const port of ports) {
    if (Number.isInteger(port) && port >= 1 && port <= 65_535) {
      unique.add(port);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapeSbplRegexLiteral(value: string): string {
  return value
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/"/g, '\\"');
}

function expandMacPathAliases(p: string): string[] {
  const results = new Set<string>([p]);
  if (p.startsWith("/tmp") || p.startsWith("/var") || p.startsWith("/etc")) {
    results.add(`/private${p}`);
  }
  try {
    results.add(realpathSync(p));
  } catch {
    // Path may not exist yet; keep original + /private alias
  }
  return [...results];
}

function getCandidateToolchainReadOnlyDirs(homeDir: string): string[] {
  return [
    "/opt/homebrew",
    "/usr/local",
    join(homeDir, ".bun"),
    join(homeDir, ".nvm"),
    join(homeDir, ".cargo"),
    join(homeDir, ".pyenv"),
    "/Library/Developer/CommandLineTools",
  ];
}

/**
 * macOS Seatbelt (`sandbox-exec`) backend with fail-closed SBPL profile generation.
 */
export class SeatbeltBackend implements SandboxBackend {
  readonly name = "seatbelt" as const;
  readonly supportsTty = true;
  private readonly spawn: SandboxSpawnFn;
  private readonly platform: NodeJS.Platform;
  private readonly which: (bin: string) => string | null;
  private readonly homeDir: string;
  private readonly pathExists: (path: string) => boolean;
  private readonly defaultAllowLoopbackPorts: number[];

  constructor(options: SeatbeltBackendOptions = {}) {
    this.spawn = options.spawn ?? defaultSandboxSpawn;
    this.platform = options.platform ?? process.platform;
    this.which = options.which ?? ((bin) => Bun.which(bin));
    this.homeDir = options.homeDir ?? homedir();
    this.pathExists = options.existsSync ?? existsSync;
    this.defaultAllowLoopbackPorts = normalizeLoopbackPorts(
      options.allowLoopbackPorts,
    );
  }

  async isAvailable(): Promise<boolean> {
    return this.platform === "darwin" && this.which("sandbox-exec") !== null;
  }

  buildProfile(opts: SeatbeltExecOptions = {}): string {
    const lines: string[] = [
      "(version 1)",
      "(deny default)",
      '(import "bsd.sb")',
      "(allow process-exec)",
      "(allow process-fork)",
      "(allow signal (target self))",
      "(allow sysctl-read)",
      "(allow mach-lookup)",
      "(allow file-read-metadata)",
      '(allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/System") (subpath "/Library") (subpath "/dev") (subpath "/private/var/db"))',
      '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
    ];

    const roPaths = new Set<string>();
    for (const toolchainDir of getCandidateToolchainReadOnlyDirs(this.homeDir)) {
      if (this.pathExists(toolchainDir)) {
        for (const p of expandMacPathAliases(toolchainDir)) {
          roPaths.add(p);
        }
      }
    }
    if (opts.cwd) {
      for (const p of expandMacPathAliases(opts.cwd)) {
        roPaths.add(p);
      }
    }
    for (const raw of opts.readOnlyPaths ?? []) {
      for (const p of expandMacPathAliases(raw)) {
        roPaths.add(p);
      }
    }

    if (roPaths.size > 0) {
      const subpaths = [...roPaths]
        .map((p) => `(subpath "${escapeSbplString(p)}")`)
        .join(" ");
      lines.push(`(allow file-read* ${subpaths})`);
    }

    const rwPaths = new Set<string>();
    for (const raw of opts.readWritePaths ?? []) {
      for (const p of expandMacPathAliases(raw)) {
        rwPaths.add(p);
      }
    }

    if (rwPaths.size > 0) {
      const subpaths = [...rwPaths]
        .map((p) => `(subpath "${escapeSbplString(p)}")`)
        .join(" ");
      lines.push(`(allow file-read* file-write* ${subpaths})`);
    }

    // Explicit Seatbelt deny carve-outs AFTER workspace allow rules (last-match-wins in SBPL)
    // so sandboxed commands cannot tamper with .git/hooks, .git/config, or .harness
    // (including APFS case-insensitive variants like .GIT/HOOKS) or read .env files.
    const protectedRoots = new Set<string>();
    for (const raw of opts.readWritePaths ?? []) {
      for (const p of expandMacPathAliases(raw)) {
        protectedRoots.add(p);
      }
    }
    if (opts.cwd) {
      for (const p of expandMacPathAliases(opts.cwd)) {
        protectedRoots.add(p);
      }
    }

    const envReadDenyRule =
      '(require-all (regex #"/\\.[eE][nN][vV](\\..*)?$") (require-not (regex #"/\\.[eE][nN][vV]\\.([eE][xX][aA][mM][pP][lL][eE]|[sS][aA][mM][pP][lL][eE]|[tT][eE][mM][pP][lL][aA][tT][eE])$")))';
    lines.push(`(deny file-read* ${envReadDenyRule})`);

    if (protectedRoots.size > 0) {
      const denyRules: string[] = [envReadDenyRule];
      for (const root of protectedRoots) {
        const gitHooks = escapeSbplString(join(root, ".git", "hooks"));
        const gitConfig = escapeSbplString(join(root, ".git", "config"));
        const gitConfigLock = escapeSbplString(join(root, ".git", "config.lock"));
        const harnessDir = escapeSbplString(join(root, ".harness"));
        const rootRegex = escapeSbplRegexLiteral(root.replace(/\/+$/, ""));
        denyRules.push(
          `(subpath "${gitHooks}")`,
          `(literal "${gitConfig}")`,
          `(literal "${gitConfigLock}")`,
          `(subpath "${harnessDir}")`,
          `(regex #"^${rootRegex}(/.*)?/\\.[gG][iI][tT]/([hH][oO][oO][kK][sS](/|$)|[cC][oO][nN][fF][iI][gG](\\.[lL][oO][cC][kK])?$)")`,
          `(regex #"^${rootRegex}(/.*)?/\\.[hH][aA][rR][nN][eE][sS][sS](/|$)")`,
        );
      }
      lines.push(`(deny file-write* ${denyRules.join(" ")})`);
    } else {
      lines.push(`(deny file-write* ${envReadDenyRule})`);
    }

    if (opts.allowNetwork === true) {
      lines.push("(allow network*)");
    } else {
      lines.push("(deny network*)");
      const loopbackPorts = normalizeLoopbackPorts([
        ...this.defaultAllowLoopbackPorts,
        ...(opts.allowLoopbackPorts ?? []),
      ]);
      for (const port of loopbackPorts) {
        lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
      }
    }

    return lines.join("\n");
  }

  buildCommand(cmd: string, opts: SeatbeltExecOptions = {}): string[] {
    const profile = this.buildProfile(opts);
    return ["sandbox-exec", "-p", profile, "/bin/sh", "-c", cmd];
  }

  async exec(cmd: string, opts: SeatbeltExecOptions = {}): Promise<SandboxExecResult> {
    const argv = this.buildCommand(cmd, opts);
    const res = await this.spawn(argv, {
      cwd: opts.cwd,
      env: sanitizeSandboxEnv(opts.env, process.env, {
        allowKeys: opts.allowEnvKeys,
      }),
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
      abortSignal: opts.abortSignal,
    });
    return { ...res, backend: this.name };
  }
}
