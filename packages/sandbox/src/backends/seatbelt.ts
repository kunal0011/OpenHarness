import { realpathSync } from "node:fs";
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
}

function escapeSbplString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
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

/**
 * macOS Seatbelt (`sandbox-exec`) backend with fail-closed SBPL profile generation.
 */
export class SeatbeltBackend implements SandboxBackend {
  readonly name = "seatbelt" as const;
  private readonly spawn: SandboxSpawnFn;
  private readonly platform: NodeJS.Platform;
  private readonly which: (bin: string) => string | null;

  constructor(options: SeatbeltBackendOptions = {}) {
    this.spawn = options.spawn ?? defaultSandboxSpawn;
    this.platform = options.platform ?? process.platform;
    this.which = options.which ?? ((bin) => Bun.which(bin));
  }

  async isAvailable(): Promise<boolean> {
    return this.platform === "darwin" && this.which("sandbox-exec") !== null;
  }

  buildProfile(opts: SandboxExecOptions = {}): string {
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

    if (opts.allowNetwork === true) {
      lines.push("(allow network*)");
    } else {
      lines.push("(deny network*)");
    }

    return lines.join("\n");
  }

  buildCommand(cmd: string, opts: SandboxExecOptions = {}): string[] {
    const profile = this.buildProfile(opts);
    return ["sandbox-exec", "-p", profile, "/bin/sh", "-c", cmd];
  }

  async exec(cmd: string, opts: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    const argv = this.buildCommand(cmd, opts);
    const res = await this.spawn(argv, {
      cwd: opts.cwd,
      env: sanitizeSandboxEnv(opts.env),
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
      abortSignal: opts.abortSignal,
    });
    return { ...res, backend: this.name };
  }
}
