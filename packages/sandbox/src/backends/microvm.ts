import {
  sanitizeSandboxEnv,
  type SandboxBackend,
  type SandboxBackendName,
  type SandboxExecOptions,
  type SandboxExecResult,
} from "./types";
import { SeatbeltBackend } from "./seatbelt";
import { BwrapBackend } from "./bwrap";
import { DockerBackend } from "./docker";

/**
 * Pluggable adapter interface for remote/cloud MicroVM sandboxes
 * (e.g. E2B, Vercel Sandbox, Firecracker).
 */
export interface MicroVmProvider {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  exec(
    cmd: string,
    opts: SandboxExecOptions,
  ): Promise<Omit<SandboxExecResult, "backend">>;
}

/**
 * MicroVM sandbox backend delegating execution to a pluggable {@link MicroVmProvider}.
 */
export class MicroVmBackend implements SandboxBackend {
  readonly name = "microvm" as const;
  private readonly provider: MicroVmProvider;

  constructor(provider: MicroVmProvider) {
    this.provider = provider;
  }

  get providerName(): string {
    return this.provider.name;
  }

  async isAvailable(): Promise<boolean> {
    return this.provider.isAvailable();
  }

  async exec(cmd: string, opts: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    const sanitizedOpts: SandboxExecOptions = {
      ...opts,
      env: sanitizeSandboxEnv(opts.env),
      allowNetwork: opts.allowNetwork ?? false,
      timeoutMs: opts.timeoutMs ?? 30_000,
      maxOutputBytes: opts.maxOutputBytes ?? 1_048_576,
    };
    const res = await this.provider.exec(cmd, sanitizedOpts);
    return { ...res, backend: this.name };
  }
}

export interface CreateSandboxBackendOptions {
  preferred?: SandboxBackendName;
  microvmProvider?: MicroVmProvider;
  dockerImage?: string;
}

/**
 * Auto-select an available fail-closed sandbox backend.
 * Throws if no isolation backend is available (never falls back to unsandboxed execution).
 */
export async function createSandboxBackend(
  options: CreateSandboxBackendOptions = {},
): Promise<SandboxBackend> {
  const candidates: SandboxBackend[] = [];

  if (options.microvmProvider) {
    candidates.push(new MicroVmBackend(options.microvmProvider));
  }
  candidates.push(new SeatbeltBackend());
  candidates.push(new BwrapBackend());
  candidates.push(new DockerBackend({ image: options.dockerImage }));

  if (options.preferred) {
    const preferred = candidates.find((c) => c.name === options.preferred);
    if (preferred && (await preferred.isAvailable())) {
      return preferred;
    }
    throw new Error(
      `Preferred sandbox backend "${options.preferred}" is not available`,
    );
  }

  for (const candidate of candidates) {
    if (await candidate.isAvailable()) {
      return candidate;
    }
  }

  throw new Error(
    "No available sandbox backend found (checked microvm, seatbelt, bwrap, docker)",
  );
}
