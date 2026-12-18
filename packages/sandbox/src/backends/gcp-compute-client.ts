import type { CloudRunJobClient, CloudRunJobExecutionRequest } from "./cloud-run-job";
import type {
  GceSpotClient,
  GceSpotStartConfig,
  GceSpotStopConfig,
} from "./gce-spot";
import type { SandboxExecResult } from "./types";

const DEFAULT_METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const DEFAULT_COMPUTE_API_BASE = "https://compute.googleapis.com/compute/v1";
const DEFAULT_CLOUD_RUN_API_BASE = "https://run.googleapis.com/v2";

export type GcpAccessTokenProvider = () => Promise<string>;

export interface GcpAuthOptions {
  /** Static bearer token override (highest priority). */
  accessToken?: string;
  /** Custom token provider callback. */
  getAccessToken?: GcpAccessTokenProvider;
  /** Override GCE metadata server token endpoint. */
  metadataTokenUrl?: string;
  /** Environment source checked for `GCP_ACCESS_TOKEN` / `GOOGLE_OAUTH_ACCESS_TOKEN`. */
  env?: Record<string, string | undefined>;
  /** Injectable fetch implementation. */
  fetchFn?: typeof fetch;
}

/**
 * Resolves a GCP OAuth2 bearer token from explicit config, env vars, or the
 * GCE/Cloud Run metadata server (caching tokens until 60s before expiry).
 */
export function createGcpAccessTokenProvider(
  options: GcpAuthOptions = {},
): GcpAccessTokenProvider {
  if (options.getAccessToken) {
    return options.getAccessToken;
  }
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const metadataUrl = options.metadataTokenUrl ?? DEFAULT_METADATA_TOKEN_URL;
  const env = options.env ?? process.env;

  let cachedToken: string | null = null;
  let expiresAtMs = 0;

  return async () => {
    if (options.accessToken?.trim()) {
      return options.accessToken.trim();
    }
    const envTok =
      env.GCP_ACCESS_TOKEN?.trim() || env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim();
    if (envTok) {
      return envTok;
    }

    if (cachedToken && Date.now() < expiresAtMs - 60_000) {
      return cachedToken;
    }

    const res = await fetchFn(metadataUrl, {
      headers: { "Metadata-Flavor": "Google" },
    });
    if (!res.ok) {
      throw new Error(
        `GCP metadata token request failed with HTTP ${res.status}`,
      );
    }
    const body = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!body.access_token) {
      throw new Error("GCP metadata token response missing access_token");
    }
    cachedToken = body.access_token;
    const ttlSec = typeof body.expires_in === "number" ? body.expires_in : 300;
    expiresAtMs = Date.now() + ttlSec * 1000;
    return cachedToken;
  };
}

export interface GcpComputeSpotClientOptions extends GcpAuthOptions {
  projectId: string;
  zone: string;
  instanceName: string;
  /** Optional GCE Instance Template self-link/name for auto-provisioning missing per-user Spot VMs. */
  sourceInstanceTemplate?: string;
  computeApiBase?: string;
}

/**
 * Concrete GCE Compute Engine REST client implementing {@link GceSpotClient}
 * using GCE metadata / bearer token authentication.
 */
export class GcpComputeSpotClient implements GceSpotClient {
  private readonly projectId: string;
  private readonly zone: string;
  private readonly instanceName: string;
  private readonly sourceInstanceTemplate?: string;
  private readonly computeApiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly getToken: GcpAccessTokenProvider;

  constructor(options: GcpComputeSpotClientOptions) {
    this.projectId = options.projectId;
    this.zone = options.zone;
    this.instanceName = options.instanceName;
    this.sourceInstanceTemplate = options.sourceInstanceTemplate?.trim() || undefined;
    this.computeApiBase = (
      options.computeApiBase ?? DEFAULT_COMPUTE_API_BASE
    ).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.getToken = createGcpAccessTokenProvider(options);
  }

  private instanceUrl(
    projectId: string,
    zone: string,
    instanceName: string,
    action?: "start" | "stop",
  ): string {
    const base = `${this.computeApiBase}/projects/${encodeURIComponent(projectId)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(instanceName)}`;
    return action ? `${base}/${action}` : base;
  }

  async isReachable(): Promise<boolean> {
    try {
      const token = await this.getToken();
      const url = this.instanceUrl(
        this.projectId,
        this.zone,
        this.instanceName,
      );
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async startInstance(config: GceSpotStartConfig): Promise<void> {
    const token = await this.getToken();
    const url = this.instanceUrl(
      config.projectId,
      config.zone,
      config.instanceName,
      "start",
    );
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        machineType: config.machineType,
        provisioningModel: config.provisioningModel,
        metadata: config.metadata,
      }),
    });
    if (res.status === 404 && this.sourceInstanceTemplate) {
      await this.createInstanceFromTemplate({
        projectId: config.projectId,
        zone: config.zone,
        instanceName: config.instanceName,
        sourceInstanceTemplate: this.sourceInstanceTemplate,
      });
      return;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `GCE startInstance failed (HTTP ${res.status}): ${detail || res.statusText}`,
      );
    }
  }

  /** Auto-provisions a new per-user GCE Spot VM from a configured instance template. */
  async createInstanceFromTemplate(params: {
    projectId: string;
    zone: string;
    instanceName: string;
    sourceInstanceTemplate: string;
  }): Promise<void> {
    const token = await this.getToken();
    const templateRef = params.sourceInstanceTemplate.includes("/")
      ? params.sourceInstanceTemplate
      : `projects/${encodeURIComponent(params.projectId)}/global/instanceTemplates/${encodeURIComponent(params.sourceInstanceTemplate)}`;
    const url = `${this.computeApiBase}/projects/${encodeURIComponent(params.projectId)}/zones/${encodeURIComponent(params.zone)}/instances?sourceInstanceTemplate=${encodeURIComponent(templateRef)}`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: params.instanceName }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `GCE createInstanceFromTemplate failed (HTTP ${res.status}): ${detail || res.statusText}`,
      );
    }
  }

  async stopInstance(config: GceSpotStopConfig): Promise<void> {
    const token = await this.getToken();
    const url = this.instanceUrl(
      config.projectId,
      config.zone,
      config.instanceName,
      "stop",
    );
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `GCE stopInstance failed (HTTP ${res.status}): ${detail || res.statusText}`,
      );
    }
  }
}

export interface GcpCloudRunJobClientOptions extends GcpAuthOptions {
  projectId: string;
  region: string;
  jobName: string;
  cloudRunApiBase?: string;
}

/**
 * Concrete Google Cloud Run Jobs v2 REST client implementing {@link CloudRunJobClient}.
 */
export class GcpCloudRunJobClient implements CloudRunJobClient {
  private readonly projectId: string;
  private readonly region: string;
  private readonly jobName: string;
  private readonly cloudRunApiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly getToken: GcpAccessTokenProvider;

  constructor(options: GcpCloudRunJobClientOptions) {
    this.projectId = options.projectId;
    this.region = options.region;
    this.jobName = options.jobName;
    this.cloudRunApiBase = (
      options.cloudRunApiBase ?? DEFAULT_CLOUD_RUN_API_BASE
    ).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.getToken = createGcpAccessTokenProvider(options);
  }

  private jobUrl(projectId: string, region: string, jobName: string): string {
    return `${this.cloudRunApiBase}/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(region)}/jobs/${encodeURIComponent(jobName)}`;
  }

  async isReachable(): Promise<boolean> {
    try {
      const token = await this.getToken();
      const res = await this.fetchFn(
        this.jobUrl(this.projectId, this.region, this.jobName),
        {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      return res.ok;
    } catch {
      return false;
    }
  }

  async runJobExecution(
    request: CloudRunJobExecutionRequest,
  ): Promise<Omit<SandboxExecResult, "backend">> {
    const token = await this.getToken();
    const runUrl = `${this.jobUrl(request.projectId, request.region, request.jobName)}:run`;
    const timeoutSec = Math.max(1, Math.ceil(request.timeoutMs / 1000));

    const envList = Object.entries(request.env).map(([name, value]) => ({
      name,
      value,
    }));

    const res = await this.fetchFn(runUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        overrides: {
          timeout: `${timeoutSec}s`,
          containerOverrides: [
            {
              args: ["/bin/sh", "-c", request.command],
              env: envList,
            },
          ],
        },
      }),
      signal: request.abortSignal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Cloud Run Job execution failed (HTTP ${res.status}): ${detail || res.statusText}`,
        timedOut: false,
      };
    }

    const body = (await res.json().catch(() => ({}))) as {
      name?: string;
      metadata?: { name?: string };
      done?: boolean;
      error?: { message?: string };
      response?: { stdout?: string; stderr?: string; exitCode?: number };
    };

    if (body.error) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: body.error.message ?? "Cloud Run Job operation error",
        timedOut: false,
      };
    }

    return {
      exitCode: body.response?.exitCode ?? 0,
      stdout:
        body.response?.stdout ??
        JSON.stringify({
          operation: body.name ?? body.metadata?.name ?? "started",
          done: body.done ?? false,
        }),
      stderr: body.response?.stderr ?? "",
      timedOut: false,
    };
  }
}
