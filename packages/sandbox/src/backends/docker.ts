import {
  defaultSandboxSpawn,
  sanitizeSandboxEnv,
  type SandboxBackend,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxSpawnFn,
} from "./types";

export interface DockerBackendOptions {
  image?: string;
  spawn?: SandboxSpawnFn;
  which?: (bin: string) => string | null;
}

/**
 * Hardened Docker container sandbox backend (`--cap-drop=ALL`, `--read-only`, `--network=none`).
 */
export class DockerBackend implements SandboxBackend {
  readonly name = "docker" as const;
  private readonly image: string;
  private readonly spawn: SandboxSpawnFn;
  private readonly which: (bin: string) => string | null;

  constructor(options: DockerBackendOptions = {}) {
    this.image = options.image ?? "alpine:3.20";
    this.spawn = options.spawn ?? defaultSandboxSpawn;
    this.which = options.which ?? ((bin) => Bun.which(bin));
  }

  async isAvailable(): Promise<boolean> {
    return this.which("docker") !== null;
  }

  buildCommand(cmd: string, opts: SandboxExecOptions = {}): string[] {
    const argv: string[] = [
      "docker",
      "run",
      "--rm",
      "--init",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid",
    ];

    if (opts.allowNetwork !== true) {
      argv.push("--network=none");
    }

    for (const ro of opts.readOnlyPaths ?? []) {
      argv.push("-v", `${ro}:${ro}:ro`);
    }

    for (const rw of opts.readWritePaths ?? []) {
      argv.push("-v", `${rw}:${rw}:rw`);
    }

    if (opts.cwd) {
      argv.push("-w", opts.cwd);
    }

    const cleanEnv = sanitizeSandboxEnv(opts.env);
    for (const [k, v] of Object.entries(cleanEnv)) {
      argv.push("-e", `${k}=${v}`);
    }

    argv.push(this.image, "/bin/sh", "-c", cmd);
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
