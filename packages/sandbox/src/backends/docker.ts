import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

export interface DockerBackendOptions {
  image?: string;
  spawn?: SandboxSpawnFn;
  which?: (bin: string) => string | null;
  existsSync?: (path: string) => boolean;
  /** Non-root container user (`uid:gid`). Never defaults to `0:0`. */
  user?: string;
  /** Container PID limit (`--pids-limit`). Defaults to `128`. */
  pidsLimit?: number;
  /** Container memory limit (`--memory`). Defaults to `"512m"`. */
  memoryLimit?: string;
  /** Container CPU limit (`--cpus`). Defaults to `"1"`. */
  cpusLimit?: string;
}

function resolveNonRootUser(explicit?: string): string {
  if (explicit && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 65534;
  const gid = typeof process.getgid === "function" ? process.getgid() : 65534;
  if (uid === 0) {
    return "65534:65534";
  }
  return `${uid}:${gid}`;
}

/**
 * Hardened Docker container sandbox backend (`--cap-drop=ALL`, `--read-only`,
 * `--network=none`, non-root `--user`, resource limits, RO `.git/hooks`/`.harness`,
 * and `--env-file` secret isolation).
 */
export class DockerBackend implements SandboxBackend {
  readonly name = "docker" as const;
  readonly supportsTty = false;
  private readonly image: string;
  private readonly spawn: SandboxSpawnFn;
  private readonly which: (bin: string) => string | null;
  private readonly pathExists: (path: string) => boolean;
  private readonly user: string;
  private readonly pidsLimit: number;
  private readonly memoryLimit: string;
  private readonly cpusLimit: string;

  constructor(options: DockerBackendOptions = {}) {
    this.image = options.image ?? "alpine:3.20";
    this.spawn = options.spawn ?? defaultSandboxSpawn;
    this.which = options.which ?? ((bin) => Bun.which(bin));
    this.pathExists = options.existsSync ?? existsSync;
    this.user = resolveNonRootUser(options.user);
    this.pidsLimit = Math.max(16, Math.floor(options.pidsLimit ?? 128));
    this.memoryLimit = options.memoryLimit ?? "512m";
    this.cpusLimit = options.cpusLimit ?? "1";
  }

  async isAvailable(): Promise<boolean> {
    return this.which("docker") !== null;
  }

  buildCommand(
    cmd: string,
    opts: SandboxExecOptions = {},
    envFilePath?: string,
  ): string[] {
    const argv: string[] = [
      "docker",
      "run",
      "--rm",
      "--init",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--read-only",
      "--user",
      this.user,
      "--pids-limit",
      String(this.pidsLimit),
      "--memory",
      this.memoryLimit,
      "--cpus",
      this.cpusLimit,
      "--tmpfs",
      "/tmp:rw,noexec,nosuid",
    ];

    if (opts.allowNetwork !== true) {
      argv.push("--network=none");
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
      argv.push("-v", `${ro}:${ro}:ro`);
    }

    const rwPaths = (opts.readWritePaths ?? []).filter((rw) => !isHostTmpRoot(rw));
    for (const rw of rwPaths) {
      argv.push("-v", `${rw}:${rw}:rw`);
    }

    // Mount read-only overlays over workspace-protected paths after RW mounts.
    const protectedOverlays = new Set<string>();
    const overlayRoots = new Set<string>([...rwPaths, ...(opts.cwd ? [opts.cwd] : [])]);
    for (const root of overlayRoots) {
      const hooksDir = join(root, ".git", "hooks");
      const configFile = join(root, ".git", "config");
      const harnessDir = join(root, ".harness");

      for (const dirTarget of [hooksDir, harnessDir]) {
        if (protectedOverlays.has(dirTarget)) {
          continue;
        }
        protectedOverlays.add(dirTarget);
        if (this.pathExists(dirTarget)) {
          argv.push("-v", `${dirTarget}:${dirTarget}:ro`);
        } else {
          argv.push("--mount", `type=tmpfs,destination=${dirTarget},readonly`);
        }
      }

      if (!protectedOverlays.has(configFile) && this.pathExists(configFile)) {
        protectedOverlays.add(configFile);
        argv.push("-v", `${configFile}:${configFile}:ro`);
      }
    }

    if (opts.cwd) {
      argv.push("-w", opts.cwd);
    }

    if (envFilePath) {
      argv.push("--env-file", envFilePath);
    }

    argv.push(this.image, "/bin/sh", "-c", cmd);
    return argv;
  }

  async exec(cmd: string, opts: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    const cleanEnv = sanitizeSandboxEnv(opts.env, process.env, {
      allowKeys: opts.allowEnvKeys,
    });
    const envDir = await mkdtemp(join(tmpdir(), "harness-docker-env-"));
    const envFilePath = join(envDir, "env.list");

    try {
      const envFileBody =
        Object.entries(cleanEnv)
          .map(([k, v]) => `${k}=${v.replace(/[\r\n]+/g, " ")}`)
          .join("\n") + "\n";
      await writeFile(envFilePath, envFileBody, { encoding: "utf8", mode: 0o600 });

      const argv = this.buildCommand(cmd, opts, envFilePath);
      const res = await this.spawn(argv, {
        env: cleanEnv,
        timeoutMs: opts.timeoutMs ?? 30_000,
        maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
        abortSignal: opts.abortSignal,
      });
      return { ...res, backend: this.name };
    } finally {
      await rm(envDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
