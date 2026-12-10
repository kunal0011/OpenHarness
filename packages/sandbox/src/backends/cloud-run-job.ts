import type { MicroVmProvider } from "./microvm";
import {
  sanitizeSandboxEnv,
  type SandboxExecOptions,
  type SandboxExecResult,
} from "./types";

const DEFAULT_MAX_DURATION_MS = 600_000;

export interface CloudRunJobExecutionRequest {
  projectId: string;
  region: string;
  jobName: string;
  command: string;
  env: Record<string, string>;
  timeoutMs: number;
  cwd?: string;
  allowNetwork: boolean;
  maxOutputBytes: number;
  abortSignal?: AbortSignal;
}

export interface CloudRunJobClient {
  isReachable?(): Promise<boolean>;
  runJobExecution(
    request: CloudRunJobExecutionRequest,
  ): Promise<Omit<SandboxExecResult, "backend">>;
}

export interface CloudRunJobProviderOptions {
  projectId: string;
  region: string;
  jobName: string;
  maxDurationMs?: number;
  client: CloudRunJobClient;
}

/**
 * `MicroVmProvider` for 1–10 minute headless cron/batch runs via Google Cloud Run Jobs.
 */
export class CloudRunJobProvider implements MicroVmProvider {
  readonly name = "cloud-run-job";
  readonly projectId: string;
  readonly region: string;
  readonly jobName: string;
  readonly maxDurationMs: number;

  private readonly client: CloudRunJobClient;

  constructor(options: CloudRunJobProviderOptions) {
    this.projectId = options.projectId;
    this.region = options.region;
    this.jobName = options.jobName;
    this.maxDurationMs =
      typeof options.maxDurationMs === "number" && options.maxDurationMs > 0
        ? Math.min(DEFAULT_MAX_DURATION_MS, Math.floor(options.maxDurationMs))
        : DEFAULT_MAX_DURATION_MS;
    this.client = options.client;
  }

  async isAvailable(): Promise<boolean> {
    if (
      this.projectId.trim().length === 0 ||
      this.region.trim().length === 0 ||
      this.jobName.trim().length === 0
    ) {
      return false;
    }
    if (!this.client.isReachable) {
      return true;
    }
    try {
      return await this.client.isReachable();
    } catch {
      return false;
    }
  }

  async exec(
    cmd: string,
    opts: SandboxExecOptions = {},
  ): Promise<Omit<SandboxExecResult, "backend">> {
    const requestedTimeout = opts.timeoutMs ?? this.maxDurationMs;
    const timeoutMs = Math.max(1, Math.min(requestedTimeout, this.maxDurationMs));

    return this.client.runJobExecution({
      projectId: this.projectId,
      region: this.region,
      jobName: this.jobName,
      command: cmd,
      env: sanitizeSandboxEnv(opts.env),
      timeoutMs,
      cwd: opts.cwd,
      allowNetwork: opts.allowNetwork ?? false,
      maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
      abortSignal: opts.abortSignal,
    });
  }
}
