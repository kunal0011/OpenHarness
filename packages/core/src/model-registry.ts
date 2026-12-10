import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type { EffortLevel, SessionId, TokenUsage } from "./types";

/** Supported first-class LLM providers in the universal harness. */
export type ProviderId =
  | "anthropic"
  | "openai"
  | "google"
  | "bedrock"
  | "openai-compatible";

/** Capability and pricing descriptor for a registered model. */
export interface ModelCapabilities {
  id: string;
  provider: ProviderId;
  modelName: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsReasoning: boolean;
  supportsVision: boolean;
  supportsPromptCaching: boolean;
  supportsMaxEffort?: boolean;
  inputCostPer1M: number;
  outputCostPer1M: number;
  cacheReadCostPer1M?: number;
  cacheWriteCostPer1M?: number;
  aliases?: string[];
}

/** Token pricing table entry in USD per 1M tokens. */
export interface ModelPricing {
  inputCostPer1M: number;
  outputCostPer1M: number;
  cacheReadCostPer1M?: number;
  cacheWriteCostPer1M?: number;
}

/** Built-in catalog of flagship models across all supported providers. */
export const BUILTIN_MODELS: readonly ModelCapabilities[] = [
  {
    id: "anthropic/claude-sonnet-4-5",
    provider: "anthropic",
    modelName: "claude-sonnet-4-5-20250929",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 3,
    outputCostPer1M: 15,
    cacheReadCostPer1M: 0.3,
    cacheWriteCostPer1M: 3.75,
    aliases: [
      "sonnet-4.5",
      "claude-sonnet-4.5",
      "claude-sonnet-4-5",
      "anthropic/claude-sonnet-4.5",
    ],
  },
  {
    id: "anthropic/claude-sonnet-4-6",
    provider: "anthropic",
    modelName: "claude-sonnet-4-6",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 3,
    outputCostPer1M: 15,
    cacheReadCostPer1M: 0.3,
    cacheWriteCostPer1M: 3.75,
    aliases: [
      "sonnet",
      "sonnet-4.6",
      "claude-sonnet-4.6",
      "claude-sonnet-4-6",
      "anthropic/claude-sonnet-4.6",
    ],
  },
  {
    id: "anthropic/claude-opus-4-6",
    provider: "anthropic",
    modelName: "claude-opus-4-6",
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: true,
    inputCostPer1M: 5,
    outputCostPer1M: 25,
    cacheReadCostPer1M: 0.5,
    cacheWriteCostPer1M: 6.25,
    aliases: [
      "opus",
      "opus-4.6",
      "claude-opus-4.6",
      "claude-opus-4-6",
      "anthropic/claude-opus-4.6",
    ],
  },
  {
    id: "anthropic/claude-haiku-4-5",
    provider: "anthropic",
    modelName: "claude-haiku-4-5-20251001",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 1,
    outputCostPer1M: 5,
    cacheReadCostPer1M: 0.1,
    cacheWriteCostPer1M: 1.25,
    aliases: [
      "haiku",
      "haiku-4.5",
      "claude-haiku-4.5",
      "claude-haiku-4-5",
      "anthropic/claude-haiku-4.5",
    ],
  },
  {
    id: "openai/gpt-4o",
    provider: "openai",
    modelName: "gpt-4o",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: false,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 2.5,
    outputCostPer1M: 10,
    cacheReadCostPer1M: 1.25,
    aliases: ["gpt-4o"],
  },
  {
    id: "openai/o3",
    provider: "openai",
    modelName: "o3",
    contextWindow: 200_000,
    maxOutputTokens: 100_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 2,
    outputCostPer1M: 8,
    cacheReadCostPer1M: 0.5,
    aliases: ["o3"],
  },
  {
    id: "openai/gpt-5",
    provider: "openai",
    modelName: "gpt-5",
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: true,
    inputCostPer1M: 1.25,
    outputCostPer1M: 10,
    cacheReadCostPer1M: 0.125,
    aliases: ["gpt-5"],
  },
  {
    id: "google/gemini-2.5-pro",
    provider: "google",
    modelName: "gemini-2.5-pro",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 1.25,
    outputCostPer1M: 10,
    cacheReadCostPer1M: 0.31,
    aliases: ["gemini-2.5-pro", "gemini-pro"],
  },
  {
    id: "google/gemini-2.5-flash",
    provider: "google",
    modelName: "gemini-2.5-flash",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 0.3,
    outputCostPer1M: 2.5,
    cacheReadCostPer1M: 0.075,
    aliases: ["gemini-2.5-flash", "gemini-flash"],
  },
  {
    id: "bedrock/claude-sonnet-4-5",
    provider: "bedrock",
    modelName: "anthropic.claude-sonnet-4-5-20250929-v1:0",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 3,
    outputCostPer1M: 15,
    cacheReadCostPer1M: 0.3,
    cacheWriteCostPer1M: 3.75,
    aliases: [
      "bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0",
      "bedrock/claude-sonnet-4.5",
    ],
  },
  {
    id: "bedrock/claude-sonnet-4-6",
    provider: "bedrock",
    modelName: "anthropic.claude-sonnet-4-6-v1",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 3,
    outputCostPer1M: 15,
    cacheReadCostPer1M: 0.3,
    cacheWriteCostPer1M: 3.75,
    aliases: [
      "bedrock/anthropic.claude-sonnet-4-6-v1",
      "bedrock/claude-sonnet-4.6",
    ],
  },
  {
    id: "bedrock/claude-opus-4-6",
    provider: "bedrock",
    modelName: "anthropic.claude-opus-4-6-v1",
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: true,
    inputCostPer1M: 5,
    outputCostPer1M: 25,
    cacheReadCostPer1M: 0.5,
    cacheWriteCostPer1M: 6.25,
    aliases: [
      "bedrock/anthropic.claude-opus-4-6-v1",
      "bedrock/claude-opus-4.6",
    ],
  },
  {
    id: "bedrock/claude-haiku-4-5",
    provider: "bedrock",
    modelName: "anthropic.claude-haiku-4-5-20251001-v1:0",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: true,
    supportsMaxEffort: false,
    inputCostPer1M: 1,
    outputCostPer1M: 5,
    cacheReadCostPer1M: 0.1,
    cacheWriteCostPer1M: 1.25,
    aliases: [
      "bedrock/anthropic.claude-haiku-4-5-20251001-v1:0",
      "bedrock/claude-haiku-4.5",
    ],
  },
  {
    id: "openai-compatible/ollama",
    provider: "openai-compatible",
    modelName: "llama3.3",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsReasoning: false,
    supportsVision: false,
    supportsPromptCaching: false,
    supportsMaxEffort: false,
    inputCostPer1M: 0,
    outputCostPer1M: 0,
    aliases: ["ollama"],
  },
  {
    id: "openai-compatible/vllm",
    provider: "openai-compatible",
    modelName: "default",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsReasoning: false,
    supportsVision: false,
    supportsPromptCaching: false,
    supportsMaxEffort: false,
    inputCostPer1M: 0,
    outputCostPer1M: 0,
    aliases: ["vllm"],
  },
  {
    id: "openai-compatible/openrouter",
    provider: "openai-compatible",
    modelName: "openrouter/auto",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsReasoning: true,
    supportsVision: true,
    supportsPromptCaching: false,
    supportsMaxEffort: false,
    inputCostPer1M: 0,
    outputCostPer1M: 0,
    aliases: ["openrouter"],
  },
];

const DEFAULT_MODEL_ID = "anthropic/claude-sonnet-4-6";
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_OLLAMA_CLOUD_BASE_URL = "https://ollama.com/v1";
const LOOPBACK_HOSTS: readonly string[] = [
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
];
const LOOPBACK_HOSTNAME_SET = new Set<string>([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
  "0.0.0.0",
]);

/**
 * Ensures loopback hosts (`localhost`, `127.0.0.1`, `::1`, `[::1]`) are present
 * in `NO_PROXY` and `no_proxy` so host HTTP proxies never intercept local daemon
 * or Ollama requests with `400 Direct IP access is not allowed`.
 */
export function ensureLoopbackNoProxy(
  env: Record<string, string | undefined> = process.env,
): string {
  const existing = (env.NO_PROXY ?? env.no_proxy ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const seen = new Set(existing.map((entry) => entry.toLowerCase()));
  for (const host of LOOPBACK_HOSTS) {
    if (!seen.has(host.toLowerCase())) {
      existing.push(host);
      seen.add(host.toLowerCase());
    }
  }
  const merged = existing.join(",");
  env.NO_PROXY = merged;
  env.no_proxy = merged;
  return merged;
}

/**
 * Returns true when `rawUrl` targets a local loopback hostname/IP.
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return LOOPBACK_HOSTNAME_SET.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Wraps `fetch` to explicitly set `{ proxy: "" }` under Bun for loopback URLs so
 * requests to local endpoints never traverse `HTTP_PROXY` / `HTTPS_PROXY`.
 */
export function createLoopbackDirectFetch(
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  const wrapped = ((
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (isLoopbackUrl(rawUrl) && typeof Bun !== "undefined") {
      const bunInit = { ...(init ?? {}), proxy: "" } as RequestInit;
      return baseFetch(input, bunInit);
    }
    return baseFetch(input, init);
  }) as typeof fetch;
  if ("preconnect" in baseFetch && typeof baseFetch.preconnect === "function") {
    wrapped.preconnect = baseFetch.preconnect.bind(baseFetch);
  }
  return wrapped;
}
const KNOWN_PROVIDERS: ReadonlySet<ProviderId> = new Set<ProviderId>([
  "anthropic",
  "openai",
  "google",
  "bedrock",
  "openai-compatible",
]);

/**
 * Resolves the OpenAI-compatible base URL for local/remote Ollama instances from
 * `OLLAMA_BASE_URL`, `OLLAMA_HOST`, `OPENAI_COMPATIBLE_BASE_URL`, `OLLAMA_API_KEY`
 * (`https://ollama.com/v1`), or loopback default (`http://127.0.0.1:11434/v1`).
 */
export function resolveOllamaBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const explicit = env.OLLAMA_BASE_URL?.trim();
  if (explicit) {
    const clean = explicit.replace(/\/+$/, "");
    return clean.endsWith("/v1") ? clean : `${clean}/v1`;
  }
  const host = env.OLLAMA_HOST?.trim();
  if (host) {
    const withScheme = /^https?:\/\//i.test(host) ? host : `http://${host}`;
    const clean = withScheme.replace(/\/+$/, "");
    return clean.endsWith("/v1") ? clean : `${clean}/v1`;
  }
  const compat = env.OPENAI_COMPATIBLE_BASE_URL?.trim();
  if (compat) {
    return compat.replace(/\/+$/, "");
  }
  if (env.OLLAMA_API_KEY?.trim()) {
    return DEFAULT_OLLAMA_CLOUD_BASE_URL;
  }
  return DEFAULT_OLLAMA_BASE_URL;
}

export interface DiscoverOllamaOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  apiKey?: string;
}

/**
 * Queries Ollama's `/api/tags` endpoint and returns discovered `ollama/<name>`
 * model capability descriptors. Fails silently to `[]` if Ollama is offline.
 */
export async function discoverOllamaModels(
  options: DiscoverOllamaOptions = {},
): Promise<ModelCapabilities[]> {
  ensureLoopbackNoProxy();
  const baseUrl = (options.baseUrl ?? resolveOllamaBaseUrl()).replace(/\/+$/, "");
  const origin = baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
  const tagsUrl = `${origin}/api/tags`;
  const timeoutMs = options.timeoutMs ?? 300;
  const fetchImpl = options.fetchFn ?? createLoopbackDirectFetch(fetch);
  const apiKey = options.apiKey?.trim() ?? process.env.OLLAMA_API_KEY?.trim();

  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(tagsUrl, {
      method: "GET",
      signal: controller.signal,
      headers,
    });
    if (!res.ok) {
      return [];
    }
    const payload = (await res.json()) as {
      models?: Array<{ name?: unknown; model?: unknown }>;
    };
    const entries = Array.isArray(payload?.models) ? payload.models : [];
    const results: ModelCapabilities[] = [];
    for (const item of entries) {
      const rawName =
        typeof item?.name === "string"
          ? item.name.trim()
          : typeof item?.model === "string"
            ? item.model.trim()
            : "";
      if (!rawName) continue;
      results.push({
        id: `ollama/${rawName}`,
        provider: "openai-compatible",
        modelName: rawName,
        contextWindow: 128_000,
        maxOutputTokens: 8_192,
        supportsReasoning: false,
        supportsVision: false,
        supportsPromptCaching: false,
        supportsMaxEffort: false,
        inputCostPer1M: 0,
        outputCostPer1M: 0,
        aliases: [`openai-compatible/${rawName}`],
      });
    }
    return results;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** Thrown when an enterprise `availableModels` allowlist rejects a model ID. */
export class ModelNotAllowedError extends Error {
  readonly modelId: string;
  readonly availableModels: readonly string[];

  constructor(modelId: string, availableModels: readonly string[]) {
    super(
      `Model "${modelId}" is not in the configured availableModels allowlist`,
    );
    this.name = "ModelNotAllowedError";
    this.modelId = modelId;
    this.availableModels = [...availableModels];
  }
}

/** Thrown when a model ID cannot be mapped to any registered model or provider. */
export class UnknownModelError extends Error {
  readonly modelId: string;

  constructor(modelId: string) {
    super(`Unknown model "${modelId}": expected catalog alias or <provider>/<modelName>`);
    this.name = "UnknownModelError";
    this.modelId = modelId;
  }
}

/** Thrown when a session's cumulative USD spend exceeds its configured cap. */
export class SpendCapExceededError extends Error {
  readonly sessionId: SessionId;
  readonly spendUsd: number;
  readonly capUsd: number;

  constructor(sessionId: SessionId, spendUsd: number, capUsd: number) {
    super(
      `Session "${sessionId}" spend ($${spendUsd.toFixed(6)}) exceeded cap ($${capUsd.toFixed(6)})`,
    );
    this.name = "SpendCapExceededError";
    this.sessionId = sessionId;
    this.spendUsd = spendUsd;
    this.capUsd = capUsd;
  }
}

/** Options for {@link FastModeStateMachine}. */
export interface FastModeStateMachineOptions {
  enabled?: boolean;
  defaultCooldownMs?: number;
}

/**
 * Tracks fast-mode availability across 429/529 rate-limit cooldown windows.
 */
export class FastModeStateMachine {
  private enabled: boolean;
  private readonly defaultCooldownMs: number;
  private cooldownUntilMs = 0;

  constructor(options: FastModeStateMachineOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.defaultCooldownMs = Math.max(
      0,
      options.defaultCooldownMs ?? DEFAULT_COOLDOWN_MS,
    );
  }

  /** Returns true when fast mode is enabled and not inside a cooldown window. */
  isFastModeActive(now: number = Date.now()): boolean {
    return this.enabled && now >= this.cooldownUntilMs;
  }

  /** Enters or extends a cooldown window after a 429/529 response. */
  recordRateLimit(retryAfterMs?: number, now: number = Date.now()): void {
    const duration = Math.max(0, retryAfterMs ?? this.defaultCooldownMs);
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, now + duration);
  }

  /** Enables or disables fast mode. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** Remaining cooldown duration in milliseconds at `now`. */
  getCooldownRemainingMs(now: number = Date.now()): number {
    return Math.max(0, this.cooldownUntilMs - now);
  }
}

/** Options for {@link CostTracker}. */
export interface CostTrackerOptions {
  catalog?: readonly ModelCapabilities[];
  customPricing?: Record<string, ModelPricing>;
  defaultCapUsd?: number;
}

/**
 * Tracks per-session token usage and USD spend using catalog or custom pricing.
 */
export class CostTracker {
  private readonly catalogById = new Map<string, ModelCapabilities>();
  private readonly aliasToId = new Map<string, string>();
  private readonly customPricing = new Map<string, ModelPricing>();
  private readonly sessionSpendUsd = new Map<SessionId, number>();
  private readonly sessionUsage = new Map<SessionId, TokenUsage>();
  private readonly defaultCapUsd?: number;

  constructor(options: CostTrackerOptions = {}) {
    this.defaultCapUsd = options.defaultCapUsd;
    const catalog = options.catalog ?? BUILTIN_MODELS;
    for (const model of catalog) {
      this.catalogById.set(model.id, model);
      this.aliasToId.set(model.id.toLowerCase(), model.id);
      this.aliasToId.set(model.modelName.toLowerCase(), model.id);
      for (const alias of model.aliases ?? []) {
        this.aliasToId.set(alias.toLowerCase(), model.id);
      }
    }
    if (options.customPricing) {
      for (const [modelId, pricing] of Object.entries(options.customPricing)) {
        this.setCustomPricing(modelId, pricing);
      }
    }
  }

  /** Registers or overrides USD pricing per 1M tokens for `modelId`. */
  setCustomPricing(modelId: string, pricing: ModelPricing): void {
    this.customPricing.set(modelId, pricing);
    const canonical = this.aliasToId.get(modelId.toLowerCase());
    if (canonical && canonical !== modelId) {
      this.customPricing.set(canonical, pricing);
    }
  }

  /** Records `usage` for `sessionId` against `modelId` and returns the USD delta. */
  recordUsage(
    sessionId: SessionId,
    modelId: string,
    usage: TokenUsage,
  ): number {
    const prevUsage = this.sessionUsage.get(sessionId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    this.sessionUsage.set(sessionId, {
      inputTokens: prevUsage.inputTokens + Math.max(0, usage.inputTokens),
      outputTokens: prevUsage.outputTokens + Math.max(0, usage.outputTokens),
      cacheReadTokens:
        (prevUsage.cacheReadTokens ?? 0) +
        Math.max(0, usage.cacheReadTokens ?? 0),
      cacheWriteTokens:
        (prevUsage.cacheWriteTokens ?? 0) +
        Math.max(0, usage.cacheWriteTokens ?? 0),
    });

    const pricing = this.lookupPricing(modelId);
    if (!pricing) {
      return 0;
    }

    const totalInput = Math.max(0, usage.inputTokens);
    const cacheReadTokens = Math.max(0, usage.cacheReadTokens ?? 0);
    const cacheWriteTokens = Math.max(0, usage.cacheWriteTokens ?? 0);
    const outputTokens = Math.max(0, usage.outputTokens);

    // AI SDK `inputTokens` includes cached read/write tokens in `total`.
    const accountedCachedInput =
      cacheReadTokens +
      (pricing.cacheWriteCostPer1M !== undefined ? cacheWriteTokens : 0);
    const nonCacheInputTokens = Math.max(0, totalInput - accountedCachedInput);

    const cacheReadRate = pricing.cacheReadCostPer1M ?? pricing.inputCostPer1M;
    const cacheWriteRate = pricing.cacheWriteCostPer1M ?? pricing.inputCostPer1M;

    const deltaUsd =
      (nonCacheInputTokens * pricing.inputCostPer1M +
        cacheReadTokens * cacheReadRate +
        (pricing.cacheWriteCostPer1M !== undefined
          ? cacheWriteTokens * cacheWriteRate
          : 0) +
        outputTokens * pricing.outputCostPer1M) /
      1_000_000;

    const nextSpend = (this.sessionSpendUsd.get(sessionId) ?? 0) + deltaUsd;
    this.sessionSpendUsd.set(sessionId, nextSpend);
    return deltaUsd;
  }

  /** Returns accumulated USD spend for `sessionId`. */
  getSessionSpendUsd(sessionId: SessionId): number {
    return this.sessionSpendUsd.get(sessionId) ?? 0;
  }

  /** Returns accumulated token counts for `sessionId`. */
  getSessionUsage(sessionId: SessionId): TokenUsage {
    return (
      this.sessionUsage.get(sessionId) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }
    );
  }

  /** Throws {@link SpendCapExceededError} if `sessionId` exceeds `capUsd`. */
  assertWithinBudget(sessionId: SessionId, capUsd?: number): void {
    const effectiveCap = capUsd ?? this.defaultCapUsd;
    if (effectiveCap === undefined) {
      return;
    }
    const spend = this.getSessionSpendUsd(sessionId);
    if (spend > effectiveCap) {
      throw new SpendCapExceededError(sessionId, spend, effectiveCap);
    }
  }

  private lookupPricing(modelId: string): ModelPricing | undefined {
    const directCustom = this.customPricing.get(modelId);
    if (directCustom) {
      return directCustom;
    }
    const canonical = this.aliasToId.get(modelId.toLowerCase()) ?? modelId;
    const canonicalCustom = this.customPricing.get(canonical);
    if (canonicalCustom) {
      return canonicalCustom;
    }
    return this.catalogById.get(canonical);
  }
}

/** Precedence inputs for {@link ModelRegistry.resolveModelId}. */
export interface ModelResolutionInput {
  sessionOverride?: string;
  cliFlag?: string;
  envModel?: string;
  settingsModel?: string;
  role?: string;
  mode?: "plan" | "execute" | (string & {});
  defaultModel?: string;
}

/** Optional provider credentials/endpoints used when constructing live SDK clients. */
export interface ProviderCredentialsConfig {
  anthropic?: {
    apiKey?: string;
    baseURL?: string;
    headers?: Record<string, string>;
  };
  openai?: {
    apiKey?: string;
    baseURL?: string;
    organization?: string;
    project?: string;
    headers?: Record<string, string>;
  };
  google?: {
    apiKey?: string;
    baseURL?: string;
    headers?: Record<string, string>;
  };
  bedrock?: {
    region?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    sessionToken?: string;
    apiKey?: string;
    baseURL?: string;
    headers?: Record<string, string>;
  };
  openaiCompatible?: {
    name?: string;
    baseURL?: string;
    apiKey?: string;
    headers?: Record<string, string>;
  };
}

/** Injectable provider factory overrides for offline testing or custom routing. */
export type ProviderFactories = Partial<
  Record<
    ProviderId,
    (modelName: string, capabilities: ModelCapabilities) => LanguageModel
  >
>;

/** Configuration for {@link ModelRegistry}. */
export interface ModelRegistryConfig {
  customModels?: readonly ModelCapabilities[];
  availableModels?: readonly string[];
  roleOverrides?: Record<string, string>;
  defaultModel?: string;
  providerCredentials?: ProviderCredentialsConfig;
  providerFactories?: ProviderFactories;
}

/** Options for {@link ModelRegistry.resolve}. */
export interface ResolveModelOptions {
  effort?: EffortLevel;
  mode?: "plan" | "execute" | (string & {});
  providerCredentials?: ProviderCredentialsConfig;
}

/** Result returned by {@link ModelRegistry.resolve}. */
export interface ResolvedModel {
  model: LanguageModel;
  modelId: string;
  capabilities: ModelCapabilities;
  effort: EffortLevel;
}

function isKnownProvider(value: string): value is ProviderId {
  return KNOWN_PROVIDERS.has(value as ProviderId);
}

/**
 * Multi-provider model catalog, precedence resolver, effort clamper, and
 * AI SDK provider factory registry.
 */
export class ModelRegistry {
  private readonly modelsById = new Map<string, ModelCapabilities>();
  private readonly aliasToId = new Map<string, string>();
  private readonly rawAvailableModels?: readonly string[];
  private readonly allowedCanonicalIds?: Set<string>;
  private readonly roleOverrides: Record<string, string>;
  private readonly defaultModel: string;
  private readonly providerCredentials: ProviderCredentialsConfig;
  private readonly providerFactories: ProviderFactories;

  constructor(config: ModelRegistryConfig = {}) {
    this.roleOverrides = { ...(config.roleOverrides ?? {}) };
    this.defaultModel = config.defaultModel ?? DEFAULT_MODEL_ID;
    this.providerCredentials = config.providerCredentials ?? {};
    this.providerFactories = config.providerFactories ?? {};

    for (const model of BUILTIN_MODELS) {
      this.registerModel(model);
    }
    for (const model of config.customModels ?? []) {
      this.registerModel(model);
    }

    if (config.availableModels !== undefined) {
      this.rawAvailableModels = [...config.availableModels];
      this.allowedCanonicalIds = new Set<string>();
      for (const entry of config.availableModels) {
        const trimmed = entry.trim();
        if (trimmed.length === 0) {
          continue;
        }
        try {
          this.allowedCanonicalIds.add(this.canonicalize(trimmed));
        } catch {
          this.allowedCanonicalIds.add(trimmed);
        }
      }
    }
  }

  /** Lists all registered model capability descriptors. */
  listModels(): ModelCapabilities[] {
    return Array.from(this.modelsById.values());
  }

  /** Returns capabilities for `modelId` (resolving aliases), or undefined if unknown. */
  getCapabilities(
    modelId: string,
    mode?: "plan" | "execute" | (string & {}),
  ): ModelCapabilities | undefined {
    try {
      const canonical = this.canonicalize(modelId, mode);
      return this.resolveCapabilities(canonical);
    } catch {
      return undefined;
    }
  }

  /**
   * Resolves a canonical model ID using the precedence chain:
   * `sessionOverride` > `cliFlag` > `envModel` > `roleOverrides[role]` >
   * `settingsModel` > `defaultModel` > registry default.
   */
  resolveModelId(input: ModelResolutionInput = {}): string {
    const roleOverride = input.role ? this.roleOverrides[input.role] : undefined;
    const candidate =
      input.sessionOverride ??
      input.cliFlag ??
      input.envModel ??
      roleOverride ??
      input.settingsModel ??
      input.defaultModel ??
      this.defaultModel;

    const canonical = this.canonicalizeForAllowlist(candidate, input.mode);
    this.assertAllowed(canonical);
    return canonical;
  }

  /** Clamps `effort` to what `modelId` supports (e.g. `"max"` -> `"high"`). */
  clampEffort(
    modelId: string,
    effort: EffortLevel,
    mode?: "plan" | "execute" | (string & {}),
  ): EffortLevel {
    if (effort !== "max") {
      return effort;
    }
    const caps = this.getCapabilities(modelId, mode);
    return caps?.supportsMaxEffort === true ? "max" : "high";
  }

  /**
   * Resolves `modelId` (or alias) to an instantiated AI SDK `LanguageModel`,
   * capability descriptor, and clamped `EffortLevel`.
   */
  resolve(modelId: string, options: ResolveModelOptions = {}): ResolvedModel {
    const canonical = this.canonicalizeForAllowlist(modelId, options.mode);
    this.assertAllowed(canonical);

    const capabilities = this.resolveCapabilities(canonical);
    const effort = this.clampEffort(canonical, options.effort ?? "medium", options.mode);
    const model = this.instantiateModel(
      capabilities,
      options.providerCredentials,
    );

    return {
      model,
      modelId: capabilities.id,
      capabilities,
      effort,
    };
  }

  /** Registers or updates a single model descriptor in this registry. */
  registerModel(model: ModelCapabilities): void {
    this.modelsById.set(model.id, model);
    this.aliasToId.set(model.id.toLowerCase(), model.id);
    for (const alias of model.aliases ?? []) {
      this.aliasToId.set(alias.toLowerCase(), model.id);
    }
  }

  /** Registers multiple model descriptors in order. */
  registerModels(models: readonly ModelCapabilities[]): void {
    for (const model of models) {
      this.registerModel(model);
    }
  }

  private canonicalizeForAllowlist(
    rawId: string,
    mode?: "plan" | "execute" | (string & {}),
  ): string {
    const trimmed = rawId.trim();
    if (this.allowedCanonicalIds && trimmed.toLowerCase() !== "opusplan") {
      const aliased = this.aliasToId.get(trimmed.toLowerCase());
      if (aliased) {
        return aliased;
      }
      const slashIndex = trimmed.indexOf("/");
      if (slashIndex > 0) {
        const prefix = trimmed.slice(0, slashIndex);
        const rest = trimmed.slice(slashIndex + 1);
        if (rest.length > 0 && (isKnownProvider(prefix) || prefix === "ollama")) {
          return trimmed;
        }
      }
      if (!this.allowedCanonicalIds.has(trimmed)) {
        throw new ModelNotAllowedError(trimmed, this.rawAvailableModels ?? []);
      }
      return trimmed;
    }
    return this.canonicalize(trimmed, mode);
  }

  private canonicalize(
    rawId: string,
    mode?: "plan" | "execute" | (string & {}),
  ): string {
    const trimmed = rawId.trim();
    if (trimmed.length === 0) {
      throw new UnknownModelError(rawId);
    }

    if (trimmed.toLowerCase() === "opusplan") {
      return mode === "plan"
        ? "anthropic/claude-opus-4-6"
        : "anthropic/claude-sonnet-4-6";
    }

    if (this.modelsById.has(trimmed)) {
      return trimmed;
    }

    const aliased = this.aliasToId.get(trimmed.toLowerCase());
    if (aliased) {
      return aliased;
    }

    const slashIndex = trimmed.indexOf("/");
    if (slashIndex > 0) {
      const prefix = trimmed.slice(0, slashIndex);
      const rest = trimmed.slice(slashIndex + 1);
      if (rest.length > 0 && (isKnownProvider(prefix) || prefix === "ollama")) {
        return trimmed;
      }
    }

    throw new UnknownModelError(rawId);
  }

  private assertAllowed(canonicalId: string): void {
    if (
      this.allowedCanonicalIds &&
      !this.allowedCanonicalIds.has(canonicalId)
    ) {
      throw new ModelNotAllowedError(
        canonicalId,
        this.rawAvailableModels ?? [],
      );
    }
  }

  private resolveCapabilities(canonicalId: string): ModelCapabilities {
    const existing = this.modelsById.get(canonicalId);
    if (existing) {
      return existing;
    }

    const slashIndex = canonicalId.indexOf("/");
    if (slashIndex <= 0) {
      throw new UnknownModelError(canonicalId);
    }

    const rawPrefix = canonicalId.slice(0, slashIndex);
    const modelName = canonicalId.slice(slashIndex + 1);
    const provider = rawPrefix === "ollama" ? "openai-compatible" : rawPrefix;
    if (!isKnownProvider(provider) || modelName.length === 0) {
      throw new UnknownModelError(canonicalId);
    }

    return {
      id: canonicalId,
      provider,
      modelName,
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsReasoning: false,
      supportsVision: false,
      supportsPromptCaching: false,
      supportsMaxEffort: false,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
  }

  private instantiateModel(
    capabilities: ModelCapabilities,
    overrideCreds?: ProviderCredentialsConfig,
  ): LanguageModel {
    const factory = this.providerFactories[capabilities.provider];
    if (factory) {
      return factory(capabilities.modelName, capabilities);
    }

    const creds = overrideCreds ?? this.providerCredentials;

    switch (capabilities.provider) {
      case "anthropic": {
        const provider = createAnthropic(creds.anthropic ?? {});
        return provider(capabilities.modelName);
      }
      case "openai": {
        const provider = createOpenAI(creds.openai ?? {});
        return provider(capabilities.modelName);
      }
      case "google": {
        const provider = createGoogleGenerativeAI(creds.google ?? {});
        return provider(capabilities.modelName);
      }
      case "bedrock": {
        const provider = createAmazonBedrock(creds.bedrock ?? {});
        return provider(capabilities.modelName);
      }
      case "openai-compatible": {
        const compat = creds.openaiCompatible;
        const isOllama =
          capabilities.id.startsWith("ollama/") ||
          capabilities.id === "openai-compatible/ollama";
        const resolvedBaseURL =
          compat?.baseURL ??
          (isOllama
            ? resolveOllamaBaseUrl()
            : process.env.OPENAI_COMPATIBLE_BASE_URL ??
              DEFAULT_OLLAMA_BASE_URL);
        if (isLoopbackUrl(resolvedBaseURL)) {
          ensureLoopbackNoProxy();
        }
        const provider = createOpenAICompatible({
          name: compat?.name ?? (isOllama ? "ollama" : "openai-compatible"),
          includeUsage: true,
          baseURL: resolvedBaseURL,
          apiKey:
            compat?.apiKey ??
            (isOllama
              ? process.env.OLLAMA_API_KEY?.trim() ||
                process.env.OPENAI_COMPATIBLE_API_KEY ||
                "ollama"
              : process.env.OPENAI_COMPATIBLE_API_KEY),
          headers: compat?.headers,
          fetch: isLoopbackUrl(resolvedBaseURL)
            ? createLoopbackDirectFetch(fetch)
            : undefined,
        });
        return provider(capabilities.modelName);
      }
    }
  }
}
