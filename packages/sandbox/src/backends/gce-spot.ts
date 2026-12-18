import { randomBytes, randomUUID } from "node:crypto";
import type { MicroVmProvider } from "./microvm";
import {
  sanitizeSandboxEnv,
  type SandboxExecOptions,
  type SandboxExecResult,
} from "./types";

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const SAFE_TENANT_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Mints a high-entropy (256-bit) per-VM ephemeral bearer token for `harness-envd`. */
export function mintEphemeralEnvdToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Builds a strictly validated tenant-isolated GCS workspace prefix:
 * `spaces/<userId>/<spaceId>`. Rejects path traversal (`..`), slashes, or empty segments.
 */
export function buildTenantWorkspaceGcsPrefix(
  userId: string,
  spaceId: string,
): string {
  const uid = userId.trim();
  const sid = spaceId.trim();
  if (!SAFE_TENANT_SEGMENT.test(uid) || uid.includes("..")) {
    throw new Error(`Invalid tenant userId for GCS workspace prefix: ${userId}`);
  }
  if (!SAFE_TENANT_SEGMENT.test(sid) || sid.includes("..")) {
    throw new Error(`Invalid spaceId for GCS workspace prefix: ${spaceId}`);
  }
  return `spaces/${uid}/${sid}`;
}

export type GceSpotMachineType = "e2-medium" | "e2-standard-2";
export type GceSpotVmState = "stopped" | "starting" | "running" | "draining";

export interface GceSpotStartConfig {
  projectId: string;
  zone: string;
  instanceName: string;
  machineType: GceSpotMachineType;
  provisioningModel: "SPOT";
  dockerFlags: string[];
  metadata: Record<string, string>;
  netnsIsolation?: boolean;
  blockMetadataServer?: boolean;
  blockRfc1918?: boolean;
  envdTokenSource?: "secret-manager" | "tmpfs-token-file";
  envdPort?: number;
}

export interface GceSpotStopConfig {
  projectId: string;
  zone: string;
  instanceName: string;
}

export interface GceSpotClient {
  isReachable(): Promise<boolean>;
  startInstance(config: GceSpotStartConfig): Promise<void>;
  stopInstance(config: GceSpotStopConfig): Promise<void>;
}

export interface GcsSyncOptions {
  mountMode: "posix-pack";
  includeShadowGit?: boolean;
}

export interface GcsSyncClient {
  pullWorkspacePack(
    gcsBucket: string,
    spaceId: string,
    workspaceDir: string,
    opts?: GcsSyncOptions,
  ): Promise<void>;
  pushWorkspacePack(
    gcsBucket: string,
    spaceId: string,
    workspaceDir: string,
    opts?: GcsSyncOptions,
  ): Promise<void>;
}

export interface EnvdExecClient {
  exec(
    cmd: string,
    opts: SandboxExecOptions,
  ): Promise<Omit<SandboxExecResult, "backend">>;
}

export interface GceSpotGvisorProviderOptions {
  projectId: string;
  zone: string;
  instanceName: string;
  machineType?: GceSpotMachineType;
  gcsBucket: string;
  spaceId: string;
  workspaceDir: string;
  idleTimeoutMs?: number;
  netnsIsolation?: boolean;
  envdPort?: number;
  envdTokenSecretName?: string;
  gceClient: GceSpotClient;
  gcsSyncClient: GcsSyncClient;
  envdExecClient: EnvdExecClient;
}

/**
 * Creates a WebSocket `EnvdExecClient` that connects to a running `harness-envd`
 * daemon over WSS/WS using bearer token authentication.
 */
export function createEnvdWssExecClient(config: {
  url: string;
  token: string;
}): EnvdExecClient {
  return {
    exec: (cmd, opts) =>
      new Promise<Omit<SandboxExecResult, "backend">>((resolve, reject) => {
        const bearerToken = config.token?.trim();
        if (!bearerToken) {
          reject(
            new Error(
              "EnvdWssExecClient requires a non-empty bearer token (fail-closed)",
            ),
          );
          return;
        }
        const execId = randomUUID();
        const timeoutMs = opts.timeoutMs ?? 30_000;
        const maxOutputBytes = opts.maxOutputBytes ?? 1_048_576;
        const sanitizedEnv = sanitizeSandboxEnv(opts.env);
        const BunWebSocket = WebSocket as unknown as new (
          url: string | URL,
          options?: { headers?: Record<string, string>; protocols?: string[] },
        ) => WebSocket;
        const ws = new BunWebSocket(config.url, {
          headers: { Authorization: `Bearer ${bearerToken}` },
        });

        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let settled = false;

        const timer = setTimeout(() => {
          timedOut = true;
          try {
            ws.send(JSON.stringify({ type: "pty.kill", id: execId }));
          } catch {
            // Ignore send failure on timeout
          }
          finish({ exitCode: 124, stdout, stderr, timedOut: true });
        }, timeoutMs);

        const onAbort = () => {
          try {
            ws.send(JSON.stringify({ type: "pty.kill", id: execId }));
          } catch {
            // Ignore send failure on abort
          }
          finish({ exitCode: 130, stdout, stderr: stderr || "Aborted", timedOut: false });
        };
        opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

        const finish = (result: Omit<SandboxExecResult, "backend">) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.abortSignal?.removeEventListener("abort", onAbort);
          try {
            ws.close();
          } catch {
            // Ignore close errors
          }
          resolve(result);
        };

        ws.addEventListener("open", () => {
          ws.send(
            JSON.stringify({
              type: "exec",
              id: execId,
              cmd,
              cwd: opts.cwd,
              env: sanitizedEnv,
            }),
          );
        });

        ws.addEventListener("message", (ev) => {
          try {
            const frame = JSON.parse(String(ev.data)) as {
              type: string;
              id?: string;
              stream?: string;
              data?: string;
              exitCode?: number;
              message?: string;
            };
            if (frame.id && frame.id !== execId) return;
            if (frame.type === "pty.output" && frame.data) {
              if (frame.stream === "stderr") {
                if (stderr.length < maxOutputBytes) {
                  stderr += frame.data.slice(0, maxOutputBytes - stderr.length);
                }
              } else if (stdout.length < maxOutputBytes) {
                stdout += frame.data.slice(0, maxOutputBytes - stdout.length);
              }
            } else if (frame.type === "pty.exit") {
              finish({
                exitCode: frame.exitCode ?? 1,
                stdout,
                stderr,
                timedOut,
              });
            } else if (frame.type === "error") {
              settled = true;
              clearTimeout(timer);
              opts.abortSignal?.removeEventListener("abort", onAbort);
              ws.close();
              reject(new Error(frame.message ?? "envd exec failed"));
            }
          } catch {
            // Ignore malformed frame
          }
        });

        ws.addEventListener("error", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          opts.abortSignal?.removeEventListener("abort", onAbort);
          reject(new Error("envd WebSocket connection error"));
        });
      }),
  };
}

/**
 * `MicroVmProvider` backed by a GCE Spot VM running gVisor (`--runtime=runsc`),
 * hydrating mutable workspaces onto local POSIX disk via GCS pack sync
 * (never GCS FUSE) and executing commands over `harness-envd`.
 */
export class GceSpotGvisorProvider implements MicroVmProvider {
  readonly name = "gce-spot-gvisor";
  readonly mountMode = "posix-pack" as const;

  readonly projectId: string;
  readonly zone: string;
  readonly instanceName: string;
  readonly machineType: GceSpotMachineType;
  readonly gcsBucket: string;
  readonly spaceId: string;
  readonly workspaceDir: string;
  readonly idleTimeoutMs: number;
  readonly netnsIsolation: boolean;
  readonly envdPort: number;
  readonly envdTokenSecretName: string;

  private readonly gceClient: GceSpotClient;
  private readonly gcsSyncClient: GcsSyncClient;
  private readonly envdExecClient: EnvdExecClient;

  private _state: GceSpotVmState = "stopped";
  private hydrated = false;
  private disposed = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private startPromise: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(options: GceSpotGvisorProviderOptions) {
    this.projectId = options.projectId;
    this.zone = options.zone;
    this.instanceName = options.instanceName;
    this.machineType = options.machineType ?? "e2-medium";
    this.gcsBucket = options.gcsBucket;
    this.spaceId = options.spaceId;
    this.workspaceDir = options.workspaceDir;
    this.idleTimeoutMs =
      typeof options.idleTimeoutMs === "number" && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : DEFAULT_IDLE_TIMEOUT_MS;
    this.netnsIsolation = options.netnsIsolation ?? true;
    this.envdPort =
      typeof options.envdPort === "number" && options.envdPort > 0
        ? options.envdPort
        : 49983;
    this.envdTokenSecretName =
      options.envdTokenSecretName?.trim() || "harness-envd-token";
    this.gceClient = options.gceClient;
    this.gcsSyncClient = options.gcsSyncClient;
    this.envdExecClient = options.envdExecClient;
  }

  get state(): GceSpotVmState {
    return this._state;
  }

  private hasValidConfig(): boolean {
    return (
      this.projectId.trim().length > 0 &&
      this.zone.trim().length > 0 &&
      this.instanceName.trim().length > 0 &&
      this.gcsBucket.trim().length > 0 &&
      this.spaceId.trim().length > 0 &&
      this.workspaceDir.trim().length > 0
    );
  }

  async isAvailable(): Promise<boolean> {
    if (this.disposed || !this.hasValidConfig()) {
      return false;
    }
    try {
      return await this.gceClient.isReachable();
    } catch {
      return false;
    }
  }

  /**
   * Ensures the GCE Spot VM is booted with gVisor (`--runtime=runsc`) and the
   * workspace pack is pulled onto local POSIX disk (`mountMode: "posix-pack"`).
   */
  async ensureRunning(): Promise<void> {
    if (this.disposed) {
      throw new Error("GceSpotGvisorProvider has been disposed");
    }
    if (this._state === "draining") {
      throw new Error("GceSpotGvisorProvider is draining due to preemption or stop");
    }
    if (this._state === "running" && this.hydrated) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.bootAndHydrate().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async bootAndHydrate(): Promise<void> {
    this._state = "starting";
    await this.gceClient.startInstance({
      projectId: this.projectId,
      zone: this.zone,
      instanceName: this.instanceName,
      machineType: this.machineType,
      provisioningModel: "SPOT",
      dockerFlags: [
        "--runtime=runsc",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
      ],
      metadata: {
        "gvisor-runtime": "runsc",
        "mount-mode": this.mountMode,
        "netns-isolation": this.netnsIsolation ? "netns-ebpf" : "disabled",
        "metadata-blocked": this.netnsIsolation ? "169.254.169.254" : "false",
        "rfc1918-blocked": this.netnsIsolation ? "true" : "false",
        "envd-token-secret": this.envdTokenSecretName,
        "envd-token-source": "secret-manager",
        "envd-port": String(this.envdPort),
        "block-project-ssh-keys": "true",
      },
      netnsIsolation: this.netnsIsolation,
      blockMetadataServer: this.netnsIsolation,
      blockRfc1918: this.netnsIsolation,
      envdTokenSource: "secret-manager",
      envdPort: this.envdPort,
    });

    if (this.mountMode !== "posix-pack") {
      throw new Error("Mutable workspace mounts must use posix-pack, never GCS FUSE");
    }
    await this.gcsSyncClient.pullWorkspacePack(
      this.gcsBucket,
      this.spaceId,
      this.workspaceDir,
      { mountMode: "posix-pack" },
    );

    this.hydrated = true;
    this._state = "running";
  }

  async exec(
    cmd: string,
    opts: SandboxExecOptions = {},
  ): Promise<Omit<SandboxExecResult, "backend">> {
    if (this.disposed) {
      throw new Error("GceSpotGvisorProvider has been disposed");
    }
    if (this._state === "draining") {
      throw new Error("GceSpotGvisorProvider is draining and cannot accept commands");
    }

    this.clearIdleTimer();
    await this.ensureRunning();

    const sanitizedOpts: SandboxExecOptions = {
      ...opts,
      allowNetwork: opts.allowNetwork ?? false,
      env: sanitizeSandboxEnv(opts.env),
    };

    try {
      return await this.envdExecClient.exec(cmd, sanitizedOpts);
    } finally {
      if (!this.disposed && this._state === "running") {
        this.resetIdleTimer();
      }
    }
  }

  /**
   * Traps 30s ACPI `SIGTERM` preemption to immediately flush dirty checkpoints
   * and `ShadowGit` packs to GCS and mark the VM stopped.
   */
  async handlePreemptionSignal(): Promise<void> {
    return this.flushAndStop({ includeShadowGit: true });
  }

  private async flushAndStop(options: { includeShadowGit: boolean }): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.clearIdleTimer();
    if (this._state === "stopped" && !this.hydrated) {
      return;
    }

    this._state = "draining";
    this.stopPromise = (async () => {
      try {
        await this.gcsSyncClient.pushWorkspacePack(
          this.gcsBucket,
          this.spaceId,
          this.workspaceDir,
          {
            mountMode: "posix-pack",
            ...(options.includeShadowGit ? { includeShadowGit: true } : {}),
          },
        );
      } finally {
        await this.gceClient.stopInstance({
          projectId: this.projectId,
          zone: this.zone,
          instanceName: this.instanceName,
        });
        this.hydrated = false;
        this._state = "stopped";
        this.stopPromise = null;
      }
    })();

    return this.stopPromise;
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.flushAndStop({ includeShadowGit: false });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  /** Clears active timers cleanly without performing remote I/O. */
  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
  }
}
