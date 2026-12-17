import { describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import {
  BUILTIN_MODELS,
  CostTracker,
  FastModeStateMachine,
  ModelNotAllowedError,
  ModelRegistry,
  SpendCapExceededError,
  UnknownModelError,
  discoverOllamaModels,
  queryOllamaModelInfo,
  clearOllamaShowCache,
  ensureLoopbackNoProxy,
  isLoopbackUrl,
  createLoopbackDirectFetch,
  resolveOllamaBaseUrl,
  type ModelCapabilities,
  type ProviderId,
} from "../src/index";

describe("BUILTIN_MODELS", () => {
  test("covers curated Claude, OpenAI, Gemini (incl. gemini-3.5-flash-lite), and Inkling models", () => {
    const ids = new Set(BUILTIN_MODELS.map((m) => m.id));
    expect(ids.has("anthropic/claude-opus-5-5")).toBe(true);
    expect(ids.has("anthropic/claude-sonnet-5-5")).toBe(true);
    expect(ids.has("anthropic/claude-sonnet-4-6")).toBe(true);
    expect(ids.has("anthropic/claude-haiku-4-5")).toBe(true);
    expect(ids.has("openai/gpt-5")).toBe(true);
    expect(ids.has("openai/gpt-5-mini")).toBe(true);
    expect(ids.has("openai/o3")).toBe(true);
    expect(ids.has("openai/o4-mini")).toBe(true);
    expect(ids.has("openai/gpt-4o")).toBe(true);
    expect(ids.has("google/gemini-3.5-flash-lite")).toBe(true);
    expect(ids.has("google/gemini-3.5-flash")).toBe(true);
    expect(ids.has("google/gemini-2.5-pro")).toBe(true);
    expect(ids.has("ollama/inkling-2-mini:UD-Q3_K_XL")).toBe(true);

    const providers = new Set<ProviderId>(BUILTIN_MODELS.map((m) => m.provider));
    expect(providers.has("anthropic")).toBe(true);
    expect(providers.has("openai")).toBe(true);
    expect(providers.has("google")).toBe(true);
    expect(providers.has("openai-compatible")).toBe(true);
  });
});

describe("ModelRegistry", () => {
  test("resolves model ID precedence: sessionOverride > cliFlag > envModel > roleOverrides > settingsModel > defaultModel", () => {
    const registry = new ModelRegistry({
      defaultModel: "anthropic/claude-haiku-4-5",
      roleOverrides: {
        explore: "google/gemini-3.5-flash-lite",
        architect: "anthropic/claude-opus-5-5",
      },
    });

    expect(
      registry.resolveModelId({
        sessionOverride: "openai/gpt-5",
        cliFlag: "openai/o3",
        envModel: "google/gemini-2.5-pro",
        role: "explore",
        settingsModel: "anthropic/claude-sonnet-4-6",
        defaultModel: "openai/gpt-4o",
      }),
    ).toBe("openai/gpt-5");

    expect(
      registry.resolveModelId({
        cliFlag: "openai/o3",
        envModel: "google/gemini-2.5-pro",
        role: "explore",
        settingsModel: "anthropic/claude-sonnet-4-6",
      }),
    ).toBe("openai/o3");

    expect(
      registry.resolveModelId({
        envModel: "google/gemini-2.5-pro",
        role: "explore",
        settingsModel: "anthropic/claude-sonnet-4-6",
      }),
    ).toBe("google/gemini-2.5-pro");

    expect(
      registry.resolveModelId({
        role: "explore",
        settingsModel: "anthropic/claude-sonnet-4-6",
      }),
    ).toBe("google/gemini-3.5-flash-lite");

    expect(
      registry.resolveModelId({
        role: "unknown-role",
        settingsModel: "anthropic/claude-sonnet-4-6",
      }),
    ).toBe("anthropic/claude-sonnet-4-6");

    expect(
      registry.resolveModelId({
        defaultModel: "openai/gpt-4o",
      }),
    ).toBe("openai/gpt-4o");

    expect(registry.resolveModelId({})).toBe("anthropic/claude-haiku-4-5");
  });

  test("resolves context-aware 'opusplan' alias to Opus in plan mode and Sonnet otherwise", () => {
    const registry = new ModelRegistry();

    expect(
      registry.resolveModelId({
        cliFlag: "opusplan",
        mode: "plan",
      }),
    ).toBe("anthropic/claude-opus-4-6");

    expect(
      registry.resolveModelId({
        cliFlag: "opusplan",
        mode: "execute",
      }),
    ).toBe("anthropic/claude-sonnet-4-6");

    expect(
      registry.resolveModelId({
        settingsModel: "opusplan",
      }),
    ).toBe("anthropic/claude-sonnet-4-6");

    const planResolved = registry.resolve("opusplan", {
      mode: "plan",
      effort: "max",
    });
    expect(planResolved.modelId).toBe("anthropic/claude-opus-4-6");
    expect(planResolved.effort).toBe("max");

    const execResolved = registry.resolve("opusplan", {
      mode: "execute",
      effort: "max",
    });
    expect(execResolved.modelId).toBe("anthropic/claude-sonnet-4-6");
    expect(execResolved.effort).toBe("high");
  });

  test("enforces enterprise availableModels allowlist and throws ModelNotAllowedError", () => {
    const registry = new ModelRegistry({
      availableModels: ["anthropic/claude-sonnet-4-6", "openai/gpt-4o"],
    });

    expect(registry.resolveModelId({ cliFlag: "sonnet" })).toBe(
      "anthropic/claude-sonnet-4-6",
    );
    expect(() =>
      registry.resolveModelId({ cliFlag: "anthropic/claude-opus-4-6" }),
    ).toThrow(ModelNotAllowedError);

    expect(() => registry.resolve("opusplan", { mode: "plan" })).toThrow(
      ModelNotAllowedError,
    );
    expect(() => registry.resolve("openai/gpt-5")).toThrow(ModelNotAllowedError);

    const allowed = registry.resolve("openai/gpt-4o");
    expect(allowed.modelId).toBe("openai/gpt-4o");
  });

  test("throws UnknownModelError for unrecognized bare or invalid-provider model IDs", () => {
    const registry = new ModelRegistry();
    expect(() => registry.resolve("nonexistent-model")).toThrow(
      UnknownModelError,
    );
    expect(() => registry.resolve("bogus-provider/some-model")).toThrow(
      UnknownModelError,
    );
  });

  test("clampEffort clamps 'max' to 'high' when supportsMaxEffort is false or unset", () => {
    const customModel: ModelCapabilities = {
      id: "openai-compatible/custom-reasoner",
      provider: "openai-compatible",
      modelName: "custom-reasoner",
      contextWindow: 64_000,
      maxOutputTokens: 8_192,
      supportsReasoning: true,
      supportsVision: false,
      supportsPromptCaching: false,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const registry = new ModelRegistry({ customModels: [customModel] });

    expect(registry.clampEffort("anthropic/claude-opus-4-6", "max")).toBe("max");
    expect(registry.clampEffort("openai/gpt-5", "max")).toBe("max");
    expect(registry.clampEffort("anthropic/claude-sonnet-4-6", "max")).toBe(
      "high",
    );
    expect(registry.clampEffort("anthropic/claude-haiku-4-5", "max")).toBe(
      "high",
    );
    expect(registry.clampEffort("google/gemini-2.5-pro", "max")).toBe("high");
    expect(registry.clampEffort("openai-compatible/custom-reasoner", "max")).toBe(
      "high",
    );
    expect(registry.clampEffort("anthropic/claude-haiku-4-5", "medium")).toBe(
      "medium",
    );
    expect(registry.clampEffort("anthropic/claude-haiku-4-5", "low")).toBe(
      "low",
    );
  });

  test("instantiates real @ai-sdk/* provider models for all 5 providers", () => {
    const registry = new ModelRegistry({
      providerCredentials: {
        anthropic: { apiKey: "test-anthropic-key" },
        openai: { apiKey: "test-openai-key" },
        google: { apiKey: "test-google-key" },
        bedrock: { region: "us-east-1", apiKey: "test-bedrock-key" },
        openaiCompatible: {
          name: "ollama",
          baseURL: "http://localhost:11434/v1",
        },
      },
    });

    const anthropic = registry.resolve("anthropic/claude-sonnet-4-6");
    expect(anthropic.capabilities.provider).toBe("anthropic");
    expect(typeof anthropic.model).toBe("object");
    expect((anthropic.model as { modelId: string }).modelId).toBe(
      "claude-sonnet-4-6",
    );

    const openai = registry.resolve("openai/gpt-4o");
    expect(openai.capabilities.provider).toBe("openai");
    expect((openai.model as { modelId: string }).modelId).toBe("gpt-4o");

    const google = registry.resolve("google/gemini-3.5-flash-lite");
    expect(google.capabilities.provider).toBe("google");
    expect((google.model as { modelId: string }).modelId).toBe(
      "gemini-3.5-flash-lite",
    );

    const bedrock = registry.resolve("bedrock/anthropic.claude-sonnet-4-6-v1");
    expect(bedrock.capabilities.provider).toBe("bedrock");
    expect((bedrock.model as { modelId: string }).modelId).toBe(
      "anthropic.claude-sonnet-4-6-v1",
    );

    const compat = registry.resolve("openai-compatible/llama3.3");
    expect(compat.capabilities.provider).toBe("openai-compatible");
    expect(compat.capabilities.modelName).toBe("llama3.3");
    expect((compat.model as { modelId: string }).modelId).toBe("llama3.3");
  });

  test("supports injectable providerFactories for offline deterministic testing", () => {
    const seenCalls: Array<{ provider: ProviderId; modelName: string }> = [];
    const registry = new ModelRegistry({
      providerFactories: {
        anthropic: (modelName) => {
          seenCalls.push({ provider: "anthropic", modelName });
          return new MockLanguageModelV3({ modelId: modelName });
        },
        openai: (modelName) => {
          seenCalls.push({ provider: "openai", modelName });
          return new MockLanguageModelV3({ modelId: modelName });
        },
      },
    });

    const r1 = registry.resolve("anthropic/claude-opus-4-6", { effort: "max" });
    const r2 = registry.resolve("openai/o3", { effort: "max" });

    expect(r1.effort).toBe("max");
    expect(r2.effort).toBe("high");
    expect(seenCalls).toEqual([
      { provider: "anthropic", modelName: "claude-opus-4-6" },
      { provider: "openai", modelName: "o3" },
    ]);
  });
});

describe("FastModeStateMachine", () => {
  test("tracks cooldown window on 429/529 rate limits and enable/disable toggles", () => {
    const fm = new FastModeStateMachine({ defaultCooldownMs: 30_000 });
    expect(fm.isFastModeActive(1_000)).toBe(true);

    fm.recordRateLimit(10_000, 1_000);
    expect(fm.isFastModeActive(1_000)).toBe(false);
    expect(fm.isFastModeActive(10_999)).toBe(false);
    expect(fm.isFastModeActive(11_000)).toBe(true);

    // Falls back to defaultCooldownMs when retryAfterMs omitted
    fm.recordRateLimit(undefined, 20_000);
    expect(fm.isFastModeActive(49_999)).toBe(false);
    expect(fm.isFastModeActive(50_000)).toBe(true);

    fm.setEnabled(false);
    expect(fm.isFastModeActive(100_000)).toBe(false);
    fm.setEnabled(true);
    expect(fm.isFastModeActive(100_000)).toBe(true);
  });
});

describe("CostTracker", () => {
  test("computes USD spend from catalog and custom pricing and enforces SpendCapExceededError", () => {
    const tracker = new CostTracker({
      customPricing: {
        "custom/test-model": {
          inputCostPer1M: 10,
          outputCostPer1M: 20,
          cacheReadCostPer1M: 2,
        },
      },
    });

    // anthropic/claude-sonnet-4-6: $3/1M input, $15/1M output, $0.30/1M cacheRead
    // 1_000_000 total input with 500_000 cacheRead -> 500_000 * $3 + 500_000 * $0.30 = $1.50 + $0.15 = $1.65
    // + 200_000 output * $15 = $3.00 -> total $4.65
    const delta1 = tracker.recordUsage("sess-1", "anthropic/claude-sonnet-4-6", {
      inputTokens: 1_000_000,
      outputTokens: 200_000,
      cacheReadTokens: 500_000,
    });
    expect(delta1).toBeCloseTo(4.65, 6);
    expect(tracker.getSessionSpendUsd("sess-1")).toBeCloseTo(4.65, 6);
    expect(() => tracker.assertWithinBudget("sess-1", 5.0)).not.toThrow();

    // Custom pricing: 100_000 input * $10/1M ($1.00) + 50_000 output * $20/1M ($1.00) = $2.00
    const delta2 = tracker.recordUsage("sess-1", "custom/test-model", {
      inputTokens: 100_000,
      outputTokens: 50_000,
    });
    expect(delta2).toBeCloseTo(2.0, 6);
    expect(tracker.getSessionSpendUsd("sess-1")).toBeCloseTo(6.65, 6);
    expect(() => tracker.assertWithinBudget("sess-1", 5.0)).toThrow(
      SpendCapExceededError,
    );
    expect(tracker.getSessionSpendUsd("sess-2")).toBe(0);
  });

  test("supports ollama/<model> shorthand, OLLAMA_HOST normalization, and /api/tags discovery", async () => {
    expect(resolveOllamaBaseUrl({})).toBe("http://127.0.0.1:11434/v1");
    expect(resolveOllamaBaseUrl({ OLLAMA_API_KEY: "test-ollama-cloud-key" })).toBe(
      "https://ollama.com/v1",
    );
    expect(
      resolveOllamaBaseUrl({
        OLLAMA_HOST: "127.0.0.1:11435",
        OLLAMA_API_KEY: "test-ollama-cloud-key",
      }),
    ).toBe("http://127.0.0.1:11435/v1");
    expect(resolveOllamaBaseUrl({ OLLAMA_BASE_URL: "https://ollama.internal/v1/" })).toBe(
      "https://ollama.internal/v1",
    );

    const registry = new ModelRegistry({
      providerFactories: {
        "openai-compatible": (modelName) =>
          new MockLanguageModelV3({
            provider: "ollama",
            modelId: modelName,
          }),
      },
    });
    const resolved = registry.resolve("ollama/gemma4:31b-cloud");
    expect(resolved.modelId).toBe("ollama/gemma4:31b-cloud");
    expect(resolved.capabilities.provider).toBe("openai-compatible");
    expect(resolved.capabilities.modelName).toBe("gemma4:31b-cloud");

    const discovered = await discoverOllamaModels({
      baseUrl: "http://127.0.0.1:11434/v1",
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            models: [{ name: "gemma4:31b-cloud" }, { model: "qwen2.5-coder:7b" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as unknown as typeof fetch,
    });
    expect(discovered.map((m) => m.id)).toEqual([
      "ollama/gemma4:31b-cloud",
      "ollama/qwen2.5-coder:7b",
    ]);
    registry.registerModels(discovered);
    expect(registry.resolveModelId({ cliFlag: "openai-compatible/qwen2.5-coder:7b" })).toBe(
      "ollama/qwen2.5-coder:7b",
    );

    const offline = await discoverOllamaModels({
      baseUrl: "http://127.0.0.1:11434/v1",
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(offline).toEqual([]);
  });

  test("ensureLoopbackNoProxy, isLoopbackUrl, and createLoopbackDirectFetch bypass HTTP_PROXY on loopback hosts", async () => {
    const mockEnv: Record<string, string | undefined> = {
      NO_PROXY: "corp.internal,10.0.0.0/8",
    };
    const merged = ensureLoopbackNoProxy(mockEnv);
    expect(merged).toContain("corp.internal");
    expect(merged).toContain("127.0.0.1");
    expect(merged).toContain("localhost");
    expect(mockEnv.no_proxy).toBe(merged);
    // Idempotent second call preserves single entries
    expect(ensureLoopbackNoProxy(mockEnv)).toBe(merged);

    expect(isLoopbackUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isLoopbackUrl("http://localhost:18790/health")).toBe(true);
    expect(isLoopbackUrl("https://api.openai.com/v1")).toBe(false);

    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const spyFetch = (async (
      input: Parameters<typeof fetch>[0],
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const wrapped = createLoopbackDirectFetch(spyFetch);
    await wrapped("http://127.0.0.1:11434/api/tags");
    await wrapped("https://api.openai.com/v1/models");

    expect((calls[0]?.init as Record<string, unknown>)?.proxy).toBe("");
    expect((calls[1]?.init as Record<string, unknown> | undefined)?.proxy).toBeUndefined();
  });

  test("createLoopbackDirectFetch streams loopback HTTP via node:http without Bun 6m fetch timeout", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString();
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write(`echo:${body}`);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    try {
      const directFetch = createLoopbackDirectFetch(fetch);
      const res = await directFetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('echo:{"ok":true}');

      const ac = new AbortController();
      ac.abort(new Error("cancelled"));
      await expect(
        directFetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
          signal: ac.signal,
        }),
      ).rejects.toThrow("cancelled");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("discoverOllamaModels probes /api/show concurrently and expires ollamaShowCache via TTL", async () => {
    clearOllamaShowCache();
    let inFlight = 0;
    let maxInFlight = 0;
    let showCalls = 0;

    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/tags")) {
        return new Response(
          JSON.stringify({
            models: [
              { name: "m1:7b" },
              { name: "m2:7b" },
              { name: "m3:7b" },
              { name: "m4:7b" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/show")) {
        showCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        return new Response(
          JSON.stringify({
            model_info: { "qwen.context_length": 32_768 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as unknown as typeof fetch;

    const models = await discoverOllamaModels({
      baseUrl: "http://127.0.0.1:11434/v1",
      fetchFn: mockFetch,
      concurrency: 4,
      cacheTtlMs: 25,
    });
    expect(models.map((m) => m.id)).toEqual([
      "ollama/m1:7b",
      "ollama/m2:7b",
      "ollama/m3:7b",
      "ollama/m4:7b",
    ]);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(showCalls).toBe(4);

    // Immediate query hits cache
    await queryOllamaModelInfo("m1:7b", {
      baseUrl: "http://127.0.0.1:11434/v1",
      fetchFn: mockFetch,
      cacheTtlMs: 25,
    });
    expect(showCalls).toBe(4);

    // Wait past TTL -> cache expires and re-fetches
    await new Promise((r) => setTimeout(r, 35));
    await queryOllamaModelInfo("m1:7b", {
      baseUrl: "http://127.0.0.1:11434/v1",
      fetchFn: mockFetch,
      cacheTtlMs: 25,
    });
    expect(showCalls).toBe(5);
    clearOllamaShowCache();
  });
});
