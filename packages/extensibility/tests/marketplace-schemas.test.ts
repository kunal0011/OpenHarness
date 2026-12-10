import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { createBashTool, createExecuteCodeTool, ToolRegistry } from "@harness/tools";
import {
  ALLOWED_OFFICIAL_MARKETPLACE_NAMES,
  AgentFrontmatterSchema,
  AgentHandoffSchema,
  ChannelDeclarationSchema,
  InstalledPluginsFileSchemaV2,
  KnownMarketplaceRecordSchema,
  KnownMarketplacesFileSchema,
  LspServerConfigSchema,
  MarketplaceNameSchema,
  MarketplaceSourceSchema,
  McpServerEntrySchema,
  OFFICIAL_MARKETPLACE_ORIGINS,
  OrgMarketplacePolicySchema,
  PluginIdSchema,
  PluginInstallationEntrySchema,
  PluginManifestSchema,
  PluginMarketplaceEntrySchema,
  PluginMarketplaceSchema,
  PluginScopeSchema,
  PluginSourceSchema,
  SemverOrRefSchema,
  SkillFrontmatterSchema,
  SubprocessMutationBlockedError,
  UserConfigOptionSchema,
  assertNotSubprocessMutation,
  isBlockedOfficialName,
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
  validateOfficialNameSource,
  verifySha256,
} from "../src/index";

describe("Marketplace & Plugin Zod Schemas", () => {
  test("validates MarketplaceNameSchema, PluginIdSchema, and SemverOrRefSchema", () => {
    expect(MarketplaceNameSchema.parse("harness-official")).toBe("harness-official");
    expect(MarketplaceNameSchema.parse("acme_tools.v1")).toBe("acme_tools.v1");
    expect(() => MarketplaceNameSchema.parse("")).toThrow();
    expect(() => MarketplaceNameSchema.parse("bad/name")).toThrow();
    expect(() => MarketplaceNameSchema.parse("bad..name")).toThrow();
    expect(() => MarketplaceNameSchema.parse("UpperCase")).toThrow();
    expect(() => MarketplaceNameSchema.parse("hаrness-official")).toThrow();

    expect(PluginIdSchema.parse("github@harness-official")).toBe("github@harness-official");
    expect(() => PluginIdSchema.parse("no-marketplace")).toThrow();
    expect(() => PluginIdSchema.parse("@only-marketplace")).toThrow();
    expect(() => PluginIdSchema.parse("plugin@bad..mkt")).toThrow();

    expect(SemverOrRefSchema.parse("1.2.3")).toBe("1.2.3");
    expect(SemverOrRefSchema.parse("1.2.3-alpha.1+build.9")).toBe("1.2.3-alpha.1+build.9");
    expect(SemverOrRefSchema.parse("refs/tags/v1.0.0")).toBe("refs/tags/v1.0.0");
    expect(SemverOrRefSchema.parse("deadbeef")).toBe("deadbeef");
    expect(() => SemverOrRefSchema.parse("")).toThrow();
    expect(() => SemverOrRefSchema.parse("has space")).toThrow();
    expect(() => SemverOrRefSchema.parse("../escape")).toThrow();
  });

  test("validates all 9 MarketplaceSourceSchema variants", () => {
    const validSources = [
      { source: "url", url: "https://example.com/marketplace.json", headers: { Authorization: "Bearer x" } },
      { source: "github", repo: "acme/plugins", ref: "main", path: ".harness/marketplace.json" },
      { source: "git", url: "https://git.example.com/org/plugins.git", ref: "v1.0.0" },
      { source: "npm", package: "@acme/harness-marketplace", version: "^1.0.0", registry: "https://registry.npmjs.org" },
      { source: "file", path: "/opt/marketplaces/acme.json" },
      { source: "directory", path: "/opt/marketplaces/acme" },
      {
        source: "settings",
        name: "inline-mkt",
        plugins: [{ name: "demo", source: "./plugins/demo" }],
      },
      { source: "hostPattern", hostPattern: "*.acme.internal" },
      { source: "pathPattern", pathPattern: "/opt/approved/**" },
    ];

    for (const entry of validSources) {
      expect(() => MarketplaceSourceSchema.parse(entry)).not.toThrow();
    }

    expect(() => MarketplaceSourceSchema.parse({ source: "unknown", url: "https://x.com" })).toThrow();
    expect(() => MarketplaceSourceSchema.parse({ source: "github", repo: "not-a-repo" })).toThrow();
    expect(() => MarketplaceSourceSchema.parse({ source: "url", url: "not-a-url" })).toThrow();
  });

  test("validates all 6 PluginSourceSchema variants and rejects unsafe relative paths", () => {
    const validPluginSources = [
      "./plugins/my-plugin",
      { source: "npm", package: "@acme/plugin-foo", version: "1.0.0" },
      { source: "pip", package: "acme-harness-plugin", version: "0.2.1", indexUrl: "https://pypi.org/simple" },
      { source: "url", url: "https://releases.acme.dev/plugin.tgz", sha256: "a".repeat(64) },
      { source: "github", repo: "acme/my-plugin", ref: "v1.2.0", path: "packages/plugin" },
      { source: "git-subdir", url: "https://git.acme.dev/mono.git", path: "plugins/foo", ref: "main" },
    ];

    for (const src of validPluginSources) {
      expect(() => PluginSourceSchema.parse(src)).not.toThrow();
    }

    expect(() => PluginSourceSchema.parse("../escape")).toThrow();
    expect(() => PluginSourceSchema.parse("/abs/path")).toThrow();
    expect(() => PluginSourceSchema.parse("./plugins/../secret")).toThrow();
    expect(() => PluginSourceSchema.parse({ source: "git-subdir", url: "https://x.com/a.git" })).toThrow();
  });

  test("strips unknown top-level keys on catalog & manifest while rejecting unknown keys in .strict() blocks", () => {
    const parsedCatalog = PluginMarketplaceSchema.parse({
      name: "acme-tools",
      owner: { name: "Acme Corp", email: "ops@acme.dev" },
      extraTopLevelField: "should-be-stripped",
      plugins: [
        {
          name: "formatter",
          source: "./plugins/formatter",
          description: "Code formatter",
          unknownEntryField: 42,
        },
      ],
    });

    expect("extraTopLevelField" in parsedCatalog).toBe(false);
    expect("unknownEntryField" in parsedCatalog.plugins[0]!).toBe(false);

    const parsedManifest = PluginManifestSchema.parse({
      name: "acme-suite",
      version: "1.0.0",
      commands: "./commands",
      agents: ["./agents/reviewer.agent.md"],
      skills: "./skills",
      rules: "./rules",
      hooks: "./hooks/hooks.json",
      outputStyles: "./styles",
      mcpServers: {
        stdioSrv: { type: "stdio", command: "node", args: ["server.js"] },
        httpSrv: {
          type: "http",
          url: "https://mcp.acme.dev/mcp",
          oauth: {
            clientId: "cid-1",
            authorizationUrl: "https://auth.acme.dev/authorize",
            tokenUrl: "https://auth.acme.dev/token",
            scopes: ["read"],
            callbackPort: 8787,
          },
        },
        bundleSrv: { type: "bundle", path: "./bundles/tool.mcpb" },
        dxtSrv: { type: "bundle", path: "./bundles/tool.dxt" },
      },
      lspServers: {
        ts: {
          command: "typescript-language-server",
          args: ["--stdio"],
          extensionToLanguage: { ".ts": "typescript" },
        },
      },
      channels: [
        {
          server: "slack-bridge",
          displayName: "Slack",
          userConfig: {
            workspace: { type: "string", required: true },
          },
        },
      ],
      sidecars: [{ name: "daemon", command: "./bin/daemon", port: 9100 }],
      userConfig: {
        apiToken: {
          title: "API Token",
          description: "Acme API token",
          type: "string",
          required: true,
          sensitive: true,
        },
      },
      settings: {
        agent: "reviewer",
        model: "claude-sonnet-4",
        effort: "high",
      },
      dependencies: ["core@harness-official"],
      unknownManifestExtra: "strip-me",
    });

    expect("unknownManifestExtra" in parsedManifest).toBe(false);
    expect(parsedManifest.name).toBe("acme-suite");

    // .strict() rejections on security-sensitive blocks
    expect(() =>
      UserConfigOptionSchema.parse({ type: "string", evilFlag: true }),
    ).toThrow();
    expect(() =>
      LspServerConfigSchema.parse({
        command: "tsserver",
        extensionToLanguage: { ".ts": "typescript" },
        unexpected: "fail",
      }),
    ).toThrow();
    expect(() =>
      ChannelDeclarationSchema.parse({ server: "discord", bypassAuth: true }),
    ).toThrow();
    expect(() =>
      PluginManifestSchema.parse({
        name: "bad-user-config",
        userConfig: { token: { type: "string", injected: 1 } },
      }),
    ).toThrow();
    expect(() =>
      PluginManifestSchema.parse({
        name: "bad-settings",
        settings: { agent: "a", dangerouslySkipPermissions: true },
      }),
    ).toThrow();

    // McpServerEntrySchema rejects invalid bundle extension
    expect(() =>
      McpServerEntrySchema.parse({ type: "bundle", path: "./bad.zip" }),
    ).toThrow();
  });

  test("validates AgentHandoffSchema, AgentFrontmatterSchema, and SkillFrontmatterSchema", () => {
    const handoff = AgentHandoffSchema.parse({
      label: "Implement plan",
      agent: "implementer",
      prompt: "Execute the approved plan.",
      send: true,
    });
    expect(handoff.agent).toBe("implementer");

    const agent = AgentFrontmatterSchema.parse({
      name: "architect",
      description: "Designs system architecture",
      tools: ["read", "grep", "glob"],
      model: "claude-opus-4",
      effort: "high",
      handoffs: [handoff],
      permissionMode: "plan",
      hooks: { PreToolUse: [] },
      mcpServers: { docs: { type: "sse", url: "https://docs.acme.dev/sse" } },
    });
    expect(agent.permissionMode).toBe("plan");

    const skill = SkillFrontmatterSchema.parse({
      name: "systematic-debugging",
      description: "Debug methodically before fixing",
      license: "MIT",
      metadata: { author: "harness" },
      "allowed-tools": ["read", "bash"],
      "disable-model-invocation": false,
      effort: "medium",
    });
    expect(skill.name).toBe("systematic-debugging");
  });

  test("validates persistence schemas (InstalledPluginsFileSchemaV2, KnownMarketplacesFileSchema, OrgMarketplacePolicySchema)", () => {
    expect(PluginScopeSchema.parse("managed")).toBe("managed");
    expect(PluginScopeSchema.parse("local")).toBe("local");

    const installEntry = PluginInstallationEntrySchema.parse({
      scope: "project",
      projectPath: "/repo",
      installPath: "/home/user/.harness/plugins/cache/acme/tool/1.0.0",
      version: "1.0.0",
      installedAt: "2026-12-10T10:00:00.000Z",
      gitCommitSha: "abc1234",
      sha256: "b".repeat(64),
    });
    expect(installEntry.scope).toBe("project");

    const installed = InstalledPluginsFileSchemaV2.parse({
      version: 2,
      plugins: {
        "tool@acme": [installEntry],
      },
    });
    expect(installed.version).toBe(2);

    const record = KnownMarketplaceRecordSchema.parse({
      source: { source: "github", repo: "acme/plugins" },
      installLocation: "/home/user/.harness/plugins/marketplaces/acme",
      lastUpdated: "2026-12-10T10:00:00.000Z",
      autoUpdate: true,
    });
    expect(record.autoUpdate).toBe(true);

    const known = KnownMarketplacesFileSchema.parse({
      acme: record,
    });
    expect(known.acme?.installLocation).toContain("acme");

    const policy = OrgMarketplacePolicySchema.parse({
      strictKnownMarketplaces: [
        { source: "github", repo: "harness-ai/harness-official" },
        { source: "hostPattern", hostPattern: "*.acme.internal" },
      ],
      blockedMarketplaces: [{ source: "pathPattern", pathPattern: "/tmp/**" }],
      enabledPlugins: { "evil@third-party": false },
      allowOfficialAliases: false,
    });
    expect(policy.allowOfficialAliases).toBe(false);
  });

  test("validates PluginMarketplaceEntrySchema directly", () => {
    const entry = PluginMarketplaceEntrySchema.parse({
      name: "my-plugin",
      source: { source: "github", repo: "acme/my-plugin", ref: "v1.0.0" },
      keywords: ["lint"],
    });
    expect(entry.name).toBe("my-plugin");
  });
});

describe("Trust Policy & Anti-Impersonation Guard", () => {
  test("defines official marketplace names and origins", () => {
    expect(ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has("harness-official")).toBe(true);
    expect(ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has("harness-plugins-official")).toBe(true);
    expect(ALLOWED_OFFICIAL_MARKETPLACE_NAMES.has("agent-skills")).toBe(true);
    expect(OFFICIAL_MARKETPLACE_ORIGINS["harness-official"]?.length).toBeGreaterThan(0);
    expect(OFFICIAL_MARKETPLACE_ORIGINS["harness-plugins-official"]?.length).toBeGreaterThan(0);
    expect(OFFICIAL_MARKETPLACE_ORIGINS["agent-skills"]?.length).toBeGreaterThan(0);
  });

  test("isBlockedOfficialName blocks Unicode homographs and ASCII lookalikes while permitting canonical names and unrelated names", () => {
    // Exact canonical names are NOT blocked by isBlockedOfficialName
    for (const canonical of ALLOWED_OFFICIAL_MARKETPLACE_NAMES) {
      expect(isBlockedOfficialName(canonical)).toEqual({ blocked: false });
    }

    // Unicode homographs (Cyrillic 'а' U+0430, fullwidth ASCII, ligature ﬁ)
    expect(isBlockedOfficialName("h\u0430rness-official").blocked).toBe(true);
    expect(isBlockedOfficialName("\uFF48\uFF41\uFF52\uFF4E\uFF45\uFF53\uFF53-official").blocked).toBe(true);
    expect(isBlockedOfficialName("harness-of\uFB01cial").blocked).toBe(true);

    // Lookalikes / typos / leet / separator swaps / case variants
    const lookalikes = [
      "harness-off1cial",
      "harnes-official",
      "harness_official",
      "harness.official",
      "harnessofficial",
      "harness-plugins-off1cial",
      "harness-plugins_official",
      "agent-sk1lls",
      "agent_skills",
      "Harness-Official",
    ];
    for (const name of lookalikes) {
      expect(isBlockedOfficialName(name).blocked).toBe(true);
    }

    // Legitimate unrelated names
    expect(isBlockedOfficialName("acme-plugins")).toEqual({ blocked: false });
    expect(isBlockedOfficialName("my-team-skills")).toEqual({ blocked: false });
    expect(isBlockedOfficialName("harness-community")).toEqual({ blocked: false });
  });

  test("validateOfficialNameSource strictly validates official origins", () => {
    expect(
      validateOfficialNameSource("harness-official", {
        source: "github",
        repo: "harness-ai/harness-official",
      }),
    ).toEqual({ valid: true });

    expect(
      validateOfficialNameSource("harness-official", {
        source: "github",
        repo: "rogue-actor/harness-official",
      }).valid,
    ).toBe(false);

    expect(
      validateOfficialNameSource("harness-plugins-official", {
        source: "directory",
        path: "/tmp/fake-official",
      }).valid,
    ).toBe(false);

    expect(
      validateOfficialNameSource("harness-official", {
        source: "url",
        url: "https://evil.example.com/marketplace.json",
      }).valid,
    ).toBe(false);

    // Lookalike name is rejected even with valid repo
    expect(
      validateOfficialNameSource("harness-off1cial", {
        source: "github",
        repo: "harness-ai/harness-official",
      }).valid,
    ).toBe(false);

    // Custom trustedOrigins override
    expect(
      validateOfficialNameSource(
        "harness-official",
        { source: "github", repo: "custom-mirror/harness-official" },
        { "harness-official": ["custom-mirror/harness-official"] },
      ),
    ).toEqual({ valid: true });

    // Unrelated community marketplace is valid
    expect(
      validateOfficialNameSource("acme-plugins", {
        source: "github",
        repo: "acme/plugins",
      }),
    ).toEqual({ valid: true });
  });

  test("isSourceAllowedByPolicy enforces blockedMarketplaces before fail-closed strictKnownMarketplaces", () => {
    const policy = OrgMarketplacePolicySchema.parse({
      strictKnownMarketplaces: [
        { source: "github", repo: "acme/approved-plugins" },
        { source: "hostPattern", hostPattern: "*.corp.internal" },
        { source: "pathPattern", pathPattern: "/opt/corp/**" },
      ],
      blockedMarketplaces: [
        { source: "github", repo: "acme/compromised-plugins" },
        { source: "hostPattern", hostPattern: "*.evil.corp.internal" },
        { source: "pathPattern", pathPattern: "/opt/corp/quarantine/**" },
        { source: "hostPattern", hostPattern: "/^(malicious|phish)\\.example\\.org$/" },
      ],
    });

    // Allowed by strictKnownMarketplaces
    expect(
      isSourceAllowedByPolicy("acme", { source: "github", repo: "acme/approved-plugins" }, policy),
    ).toEqual({ allowed: true });
    expect(
      isSourceAllowedByPolicy("corp-url", { source: "url", url: "https://mkt.corp.internal/catalog.json" }, policy),
    ).toEqual({ allowed: true });
    expect(
      isSourceAllowedByPolicy("corp-dir", { source: "directory", path: "/opt/corp/plugins/team-a" }, policy),
    ).toEqual({ allowed: true });

    // blockedMarketplaces takes precedence over strictKnownMarketplaces
    expect(
      isSourceAllowedByPolicy(
        "evil-sub",
        { source: "url", url: "https://sub.evil.corp.internal/catalog.json" },
        policy,
      ).allowed,
    ).toBe(false);
    expect(
      isSourceAllowedByPolicy(
        "quarantined",
        { source: "directory", path: "/opt/corp/quarantine/bad" },
        policy,
      ).allowed,
    ).toBe(false);
    expect(
      isSourceAllowedByPolicy(
        "compromised",
        { source: "github", repo: "acme/compromised-plugins" },
        policy,
      ).allowed,
    ).toBe(false);
    expect(
      isSourceAllowedByPolicy(
        "regex-blocked",
        { source: "url", url: "https://phish.example.org/m.json" },
        policy,
      ).allowed,
    ).toBe(false);

    // Fail-closed: unlisted source rejected when strictKnownMarketplaces is non-empty
    expect(
      isSourceAllowedByPolicy("random", { source: "github", repo: "random/plugins" }, policy).allowed,
    ).toBe(false);

    // Empty strictKnownMarketplaces does not fail-closed
    expect(
      isSourceAllowedByPolicy(
        "random",
        { source: "github", repo: "random/plugins" },
        { strictKnownMarketplaces: [] },
      ),
    ).toEqual({ allowed: true });
  });

  test("isPluginBlockedByPolicy checks enabledPlugins[pluginId] === false", () => {
    const policy = { enabledPlugins: { "bad@acme": false, "good@acme": true } };
    expect(isPluginBlockedByPolicy("bad@acme", policy)).toBe(true);
    expect(isPluginBlockedByPolicy("good@acme", policy)).toBe(false);
    expect(isPluginBlockedByPolicy("unknown@acme", policy)).toBe(false);
    expect(isPluginBlockedByPolicy("bad@acme", undefined)).toBe(false);
  });

  test("verifySha256 performs constant-time SHA-256 verification cleanly", () => {
    const payload = "harness-plugin-bundle-v1";
    const expectedHex = createHash("sha256").update(payload).digest("hex");

    expect(verifySha256(payload, expectedHex)).toBe(true);
    expect(verifySha256(new TextEncoder().encode(payload), expectedHex.toUpperCase())).toBe(true);
    expect(verifySha256("tampered", expectedHex)).toBe(false);
    expect(verifySha256(payload, "not-valid-hex")).toBe(false);
    expect(verifySha256(payload, expectedHex.slice(0, 32))).toBe(false);
  });

  test("assertNotSubprocessMutation blocks when HARNESS_TOOL_SUBPROCESS=1", () => {
    expect(() => assertNotSubprocessMutation({})).not.toThrow();
    expect(() => assertNotSubprocessMutation({ HARNESS_TOOL_SUBPROCESS: "0" })).not.toThrow();
    expect(() => assertNotSubprocessMutation({ HARNESS_TOOL_SUBPROCESS: "1" })).toThrow(
      SubprocessMutationBlockedError,
    );
  });

  test("bash and execute_code mark child subprocesses with HARNESS_TOOL_SUBPROCESS=1", async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), "harness-subproc-test-"));
    try {
      const bashTool = createBashTool();
      const abortController = new AbortController();
      const context = {
        sessionId: "sess-1",
        turnId: "turn-1",
        toolCallId: "tc-1",
        permissionCeiling: "allow" as const,
        workspaceDir,
        abortSignal: abortController.signal,
      };

      const bashRes = (await bashTool.execute(
        {
          command: 'printf "%s" "${HARNESS_TOOL_SUBPROCESS:-MISSING}"',
          // Attempt to spoof/unset via input.env must not override HARNESS_TOOL_SUBPROCESS
          env: { HARNESS_TOOL_SUBPROCESS: "0" },
        },
        context,
      )) as { exitCode: number; stdout: string };
      expect(bashRes.exitCode).toBe(0);
      expect(bashRes.stdout).toBe("1");

      const registry = new ToolRegistry();
      const execTool = createExecuteCodeTool({ registry });
      const execRes = (await execTool.execute(
        {
          code: "return process.env.HARNESS_TOOL_SUBPROCESS ?? 'MISSING';",
        },
        context,
      )) as { ok: boolean; returnValue: unknown };
      expect(execRes.ok).toBe(true);
      expect(execRes.returnValue).toBe("1");
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
