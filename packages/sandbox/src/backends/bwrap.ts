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
}

/**
 * Linux bubblewrap (`bwrap`) sandbox backend.
 */
export class BwrapBackend implements SandboxBackend {
  readonly name = "bwrap" as const;
  private readonly spawn: SandboxSpawnFn;
  private readonly platform: NodeJS.Platform;
  private readonly which: (bin: string) => string | null;

  constructor(options: BwrapBackendOptions = {}) {
    this.spawn = options.spawn ?? defaultSandboxSpawn;
    this.platform = options.platform ?? process.platform;
    this.which = options.which ?? ((bin) => Bun.which(bin));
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

    for (const ro of opts.readOnlyPaths ?? []) {
      argv.push("--ro-bind", ro, ro);
    }

    for (const rw of opts.readWritePaths ?? []) {
      argv.push("--bind", rw, rw);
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
      env: sanitizeSandboxEnv(opts.env),
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
      abortSignal: opts.abortSignal,
    });
    return { ...res, backend: this.name };
  }
}
