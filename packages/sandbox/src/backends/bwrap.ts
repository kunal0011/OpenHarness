import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  defaultSandboxSpawn,
  sanitizeSandboxEnv,
  type SandboxBackend,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxSpawnFn,
} from "./types";

export interface BwrapBackendOptions {
  spawn?: SandboxSpawnFn;
  platform?: NodeJS.Platform;
  which?: (bin: string) => string | null;
  existsSync?: (path: string) => boolean;
}

/**
 * Linux bubblewrap (`bwrap`) sandbox backend.
 */
export class BwrapBackend implements SandboxBackend {
  readonly name = "bwrap" as const;
  readonly supportsTty = false;
  private readonly spawn: SandboxSpawnFn;
  private readonly platform: NodeJS.Platform;
  private readonly which: (bin: string) => string | null;
  private readonly pathExists: (path: string) => boolean;

  constructor(options: BwrapBackendOptions = {}) {
    this.spawn = options.spawn ?? defaultSandboxSpawn;
    this.platform = options.platform ?? process.platform;
    this.which = options.which ?? ((bin) => Bun.which(bin));
    this.pathExists = options.existsSync ?? existsSync;
  }

  async isAvailable(): Promise<boolean> {
    return this.platform === "linux" && this.which("bwrap") !== null;
  }

  buildCommand(cmd: string, opts: SandboxExecOptions = {}): string[] {
    const argv: string[] = [
      "bwrap",
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/bin",
      "/bin",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
    ];

    if (opts.allowNetwork === true) {
      argv.push("--share-net");
    }

    const hostTmp = resolve(tmpdir());
    const isHostTmpRoot = (p: string): boolean => {
      const resolved = resolve(p);
      return resolved === "/tmp" || resolved === hostTmp;
    };

    for (const ro of opts.readOnlyPaths ?? []) {
      if (isHostTmpRoot(ro)) {
        continue;
      }
      argv.push("--ro-bind", ro, ro);
    }

    const rwPaths = (opts.readWritePaths ?? []).filter((rw) => !isHostTmpRoot(rw));
    for (const rw of rwPaths) {
      argv.push("--bind", rw, rw);
    }

    // Re-mount workspace-protected paths (.git/hooks, .git/config, .harness) read-only
    // AFTER writable workspace binds, mounting read-only tmpfs overlays when absent so
    // sandboxed commands cannot create `.git/hooks` or `.harness` either.
    const protectedOverlays = new Set<string>();
    const overlayRoots = new Set<string>([...rwPaths, ...(opts.cwd ? [opts.cwd] : [])]);
    for (const root of overlayRoots) {
      const gitDir = join(root, ".git");
      const hooksDir = join(gitDir, "hooks");
      const configFile = join(gitDir, "config");
      const harnessDir = join(root, ".harness");

      if (!protectedOverlays.has(hooksDir)) {
        protectedOverlays.add(hooksDir);
        if (this.pathExists(hooksDir)) {
          argv.push("--ro-bind", hooksDir, hooksDir);
        } else {
          if (!this.pathExists(gitDir)) {
            argv.push("--dir", gitDir);
          }
          argv.push("--tmpfs", hooksDir, "--remount-ro", hooksDir);
        }
      }

      if (!protectedOverlays.has(configFile) && this.pathExists(configFile)) {
        protectedOverlays.add(configFile);
        argv.push("--ro-bind", configFile, configFile);
      }

      if (!protectedOverlays.has(harnessDir)) {
        protectedOverlays.add(harnessDir);
        if (this.pathExists(harnessDir)) {
          argv.push("--ro-bind", harnessDir, harnessDir);
        } else {
          argv.push("--tmpfs", harnessDir, "--remount-ro", harnessDir);
        }
      }
    }

    if (opts.cwd) {
      argv.push("--chdir", opts.cwd);
    }

    argv.push("--", "/bin/sh", "-c", cmd);
    return argv;
  }

  async exec(cmd: string, opts: SandboxExecOptions = {}): Promise<SandboxExecResult> {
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
