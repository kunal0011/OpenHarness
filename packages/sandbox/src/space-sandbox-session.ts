import type { DockerBackend } from "./backends/docker";
import {
  createEnvdWssExecClient,
  type EnvdExecClient,
  type GceSpotGvisorProvider,
} from "./backends/gce-spot";
import {
  sanitizeSandboxEnv,
  type SandboxExecOptions,
  type SandboxExecResult,
} from "./backends/types";

/**
 * Fail-closed error raised when a `"cloud"` session / Space cannot provision
 * any configured container or GCE Spot sandbox runtime. Never falls back to host OS.
 */
export class SpaceSandboxUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "CLOUD_SANDBOX_UNAVAILABLE";

  constructor(
    message = "Cloud Space sandbox runtime is unavailable: configure Docker or GCE Spot + envd before starting a cloud session",
  ) {
    super(message);
    this.name = "SpaceSandboxUnavailableError";
  }
}

export type SpaceSandboxBackendKind = "gce-spot" | "envd" | "docker";

export interface EnvdEndpointConfig {
  /** WebSocket URL for `harness-envd` (e.g. `wss://space.internal:9000` or `ws://127.0.0.1:9000`). */
  wsUrl: string;
  /** Optional HTTP base URL for `harness-envd` `/health` & `/fs/*` endpoints (inferred from `wsUrl` if omitted). */
  httpUrl?: string;
  /** Bearer token required by `harness-envd`. */
  token: string;
}

export interface SpaceSandboxSessionOptions {
  spaceId: string;
  sessionId: string;
  workspaceDir: string;
  repoUrl?: string;
  branch?: string;
  allowNetwork?: boolean;
  /** GCE Spot gVisor provider (production cloud Space). */
  gceSpotProvider?: GceSpotGvisorProvider;
  /** Direct `harness-envd` endpoint (local/remote container running `envd`). */
  envdEndpoint?: EnvdEndpointConfig;
  /** Pre-constructed `EnvdExecClient` (for testing or custom transports). */
  envdExecClient?: EnvdExecClient;
  /** Local dev `DockerBackend` container fallback. */
  dockerBackend?: DockerBackend;
  /** Injectable `fetch` for `envd` HTTP `/health` and FS RPC calls. */
  fetchFn?: typeof fetch;
}

export interface SpaceSandboxStatus {
  spaceId: string;
  sessionId: string;
  backend: SpaceSandboxBackendKind;
  workspaceDir: string;
  ready: boolean;
  repoCloned: boolean;
}

export interface SpaceSandboxCapabilityStatus {
  available: boolean;
  backend: SpaceSandboxBackendKind | null;
  reason?: string;
}

function wsUrlToHttpUrl(wsUrl: string): string {
  return wsUrl
    .replace(/^wss:\/\//i, "https://")
    .replace(/^ws:\/\//i, "http://")
    .replace(/\/+$/, "");
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Checks whether at least one Cloud Space runtime (`GceSpotGvisorProvider`,
 * reachable `envd`, or `DockerBackend`) is available.
 */
export async function checkSpaceSandboxCapabilities(
  options: Pick<
    SpaceSandboxSessionOptions,
    "gceSpotProvider" | "envdEndpoint" | "envdExecClient" | "dockerBackend" | "fetchFn"
  >,
): Promise<SpaceSandboxCapabilityStatus> {
  if (options.gceSpotProvider) {
    try {
      if (await options.gceSpotProvider.isAvailable()) {
        return { available: true, backend: "gce-spot" };
      }
    } catch {
      // Try next configured runtime
    }
  }

  if (options.envdExecClient) {
    return { available: true, backend: "envd" };
  }

  if (options.envdEndpoint) {
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    const httpUrl =
      options.envdEndpoint.httpUrl?.replace(/\/+$/, "") ??
      wsUrlToHttpUrl(options.envdEndpoint.wsUrl);
    try {
      const res = await fetchFn(`${httpUrl}/health`, {
        headers: { Authorization: `Bearer ${options.envdEndpoint.token}` },
      });
      if (res.ok) {
        return { available: true, backend: "envd" };
      }
    } catch {
      // Unreachable
    }
  }

  if (options.dockerBackend) {
    try {
      if (await options.dockerBackend.isAvailable()) {
        return { available: true, backend: "docker" };
      }
    } catch {
      // Unavailable
    }
  }

  return {
    available: false,
    backend: null,
    reason:
      "No cloud Space backend (GCE Spot, reachable envd, or Docker) is configured or available",
  };
}

/**
 * Manages an isolated remote or container execution session for `"cloud"`
 * threads & Spaces. Enforces fail-closed provisioning (`503 CLOUD_SANDBOX_UNAVAILABLE`)
 * so `"cloud"` threads NEVER silently fall back to host OS execution.
 */
export class SpaceSandboxSession {
  readonly spaceId: string;
  readonly sessionId: string;
  readonly workspaceDir: string;
  readonly backend: SpaceSandboxBackendKind;

  private readonly repoUrl?: string;
  private readonly branch?: string;
  private readonly defaultAllowNetwork: boolean;
  private readonly gceSpotProvider?: GceSpotGvisorProvider;
  private readonly envdExecClient?: EnvdExecClient;
  private readonly envdHttpUrl?: string;
  private readonly envdToken?: string;
  private readonly dockerBackend?: DockerBackend;
  private readonly fetchFn: typeof fetch;

  private ready = false;
  private repoCloned = false;
  private disposed = false;

  private constructor(
    backend: SpaceSandboxBackendKind,
    options: SpaceSandboxSessionOptions,
    resolvedEnvdClient?: EnvdExecClient,
  ) {
    this.backend = backend;
    this.spaceId = options.spaceId;
    this.sessionId = options.sessionId;
    this.workspaceDir = options.workspaceDir;
    this.repoUrl = options.repoUrl;
    this.branch = options.branch;
    this.defaultAllowNetwork = options.allowNetwork ?? false;
    this.gceSpotProvider = options.gceSpotProvider;
    this.envdExecClient = resolvedEnvdClient;
    this.envdHttpUrl = options.envdEndpoint
      ? (options.envdEndpoint.httpUrl?.replace(/\/+$/, "") ??
        wsUrlToHttpUrl(options.envdEndpoint.wsUrl))
      : undefined;
    this.envdToken = options.envdEndpoint?.token;
    this.dockerBackend = options.dockerBackend;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  /**
   * Provisions a new {@link SpaceSandboxSession} or fails closed with
   * {@link SpaceSandboxUnavailableError} (`503 CLOUD_SANDBOX_UNAVAILABLE`).
   */
  static async provision(
    options: SpaceSandboxSessionOptions,
  ): Promise<SpaceSandboxSession> {
    const cap = await checkSpaceSandboxCapabilities(options);
    if (!cap.available || !cap.backend) {
      throw new SpaceSandboxUnavailableError(
        cap.reason ??
          "Cloud Space sandbox runtime is unavailable: configure Docker or GCE Spot + envd",
      );
    }

    let resolvedEnvdClient: EnvdExecClient | undefined = options.envdExecClient;
    if (cap.backend === "envd" && !resolvedEnvdClient && options.envdEndpoint) {
      resolvedEnvdClient = createEnvdWssExecClient({
        url: options.envdEndpoint.wsUrl,
        token: options.envdEndpoint.token,
      });
    }

    const session = new SpaceSandboxSession(
      cap.backend,
      options,
      resolvedEnvdClient,
    );

    if (cap.backend === "gce-spot" && options.gceSpotProvider) {
      try {
        await options.gceSpotProvider.ensureRunning();
      } catch (err) {
        throw new SpaceSandboxUnavailableError(
          `Failed to boot GCE Spot sandbox: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    session.ready = true;
    return session;
  }

  getStatus(): SpaceSandboxStatus {
    return {
      spaceId: this.spaceId,
      sessionId: this.sessionId,
      backend: this.backend,
      workspaceDir: this.workspaceDir,
      ready: this.ready && !this.disposed,
      repoCloned: this.repoCloned,
    };
  }

  /**
   * Clones `repoUrl` inside the isolated sandbox workspace if configured and
   * not already cloned.
   */
  async ensureRepoCloned(): Promise<void> {
    if (!this.repoUrl || this.repoCloned) {
      return;
    }
    const branchFlag = this.branch ? `--branch ${shellQuote(this.branch)} ` : "";
    const cmd = `[ -d .git ] || git clone --depth 1 ${branchFlag}${shellQuote(this.repoUrl)} .`;
    const res = await this.exec(cmd, { allowNetwork: true, timeoutMs: 120_000 });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to clone repository "${this.repoUrl}" in Space "${this.spaceId}": ${res.stderr || res.stdout}`,
      );
    }
    this.repoCloned = true;
  }

  /** Executes a command strictly inside the provisioned Space sandbox runtime. */
  async exec(
    cmd: string,
    opts: SandboxExecOptions = {},
  ): Promise<SandboxExecResult> {
    if (this.disposed) {
      throw new SpaceSandboxUnavailableError(
        `SpaceSandboxSession "${this.spaceId}" has been disposed`,
      );
    }

    const mergedOpts: SandboxExecOptions = {
      cwd: opts.cwd ?? this.workspaceDir,
      readWritePaths: opts.readWritePaths ?? [this.workspaceDir],
      readOnlyPaths: opts.readOnlyPaths,
      allowNetwork: opts.allowNetwork ?? this.defaultAllowNetwork,
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
      abortSignal: opts.abortSignal,
      env: sanitizeSandboxEnv(opts.env),
    };

    if (this.backend === "gce-spot" && this.gceSpotProvider) {
      const res = await this.gceSpotProvider.exec(cmd, mergedOpts);
      return { ...res, backend: "microvm" };
    }

    if (this.backend === "envd" && this.envdExecClient) {
      const res = await this.envdExecClient.exec(cmd, mergedOpts);
      return { ...res, backend: "microvm" };
    }

    if (this.backend === "docker" && this.dockerBackend) {
      return await this.dockerBackend.exec(cmd, mergedOpts);
    }

    throw new SpaceSandboxUnavailableError(
      `SpaceSandboxSession "${this.spaceId}" lost its sandbox backend`,
    );
  }

  /** Reads a UTF-8 file inside the Space via `envd` HTTP FS RPC when available. */
  async readFile(relPath: string): Promise<string> {
    if (this.envdHttpUrl && this.envdToken) {
      const res = await this.fetchFn(
        `${this.envdHttpUrl}/fs/read?path=${encodeURIComponent(relPath)}`,
        {
          headers: { Authorization: `Bearer ${this.envdToken}` },
        },
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`envd fs.read failed (HTTP ${res.status}): ${errText}`);
      }
      const body = (await res.json()) as { content: string };
      return body.content;
    }

    const res = await this.exec(`cat -- ${shellQuote(relPath)}`);
    if (res.exitCode !== 0) {
      throw new Error(
        `Sandbox readFile("${relPath}") failed: ${res.stderr || `exit ${res.exitCode}`}`,
      );
    }
    return res.stdout;
  }

  /** Writes a UTF-8 file inside the Space via `envd` HTTP FS RPC when available. */
  async writeFile(relPath: string, content: string): Promise<void> {
    if (this.envdHttpUrl && this.envdToken) {
      const res = await this.fetchFn(`${this.envdHttpUrl}/fs/write`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.envdToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: relPath, content }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`envd fs.write failed (HTTP ${res.status}): ${errText}`);
      }
      return;
    }

    const encoded = Buffer.from(content, "utf8").toString("base64");
    const res = await this.exec(
      `mkdir -p "$(dirname -- ${shellQuote(relPath)})" && printf '%s' ${shellQuote(encoded)} | base64 -d > ${shellQuote(relPath)}`,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Sandbox writeFile("${relPath}") failed: ${res.stderr || `exit ${res.exitCode}`}`,
      );
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.ready = false;
    if (this.gceSpotProvider) {
      this.gceSpotProvider.dispose();
    }
  }
}
