import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  AgentRegistry,
  MarketplaceManager,
  SkillLoader,
  TokenVault,
} from "../../packages/extensibility/src/index";
import { GatewayServer } from "@harness/gateway";
import { SqliteStore } from "@harness/storage";
import { createGatewayRuntime, createRuntime, parseCliArgs, runCli } from "../../packages/cli/src/index";

class MemoryWritable extends PassThrough {
  private readonly chunks: string[] = [];

  constructor() {
    super();
    this.on("data", (chunk: Buffer | string) => {
      this.chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
  }

  getText(): string {
    return this.chunks.join("");
  }
}

async function readSseUntil(
  response: Response,
  predicate: (events: Array<{ event: string; data: Record<string, unknown> }>) => boolean,
  timeoutMs = 4000,
): Promise<Array<{ event: string; data: Record<string, unknown> }>> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Response has no readable body");
  }
  const decoder = new TextDecoder();
  const collected: Array<{ event: string; data: Record<string, unknown> }> = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (!predicate(collected)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for SSE events (collected ${collected.length})`,
        );
      }
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("SSE read timeout")), remaining),
        ),
      ]);
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const lines = block
          .split("\n")
          .filter((l) => l.length > 0 && !l.startsWith(":"));
        if (lines.length === 0) continue;
        let eventName = "message";
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith("event:")) {
            eventName = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice("data:".length).trim());
          }
        }
        if (dataLines.length > 0) {
          collected.push({
            event: eventName,
            data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
          });
        }
      }
    }
  } finally {
    await reader.cancel();
  }

  return collected;
}

describe("Task 7.4 E2E Marketplace Registries, Gateway API & CLI Wiring", () => {
  const servers: GatewayServer[] = [];
  const stores: SqliteStore[] = [];
  const vaults: TokenVault[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (vaults.length > 0) {
      vaults.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("full E2E custom marketplace flow: add registry, search, install with encrypted TokenVault secret, SSE registry.updated, stripped agent permissionMode, SkillLoader discovery, org policy 403, and CLI marketplace verify --json", async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-e2e-mkt-"));
    tempDirs.push(root);

    const stateDir = join(root, "state");
    const workspaceDir = join(root, "workspace");
    const mktDir = join(root, "custom-marketplace");
    const blockedMktDir = join(root, "blocked-marketplace");
    const pluginSrcDir = join(mktDir, "plugins", "deploy-suite");
    const policyPath = join(root, "managed-policy.json");

    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(join(pluginSrcDir, ".harness-plugin"), { recursive: true });
    mkdirSync(join(pluginSrcDir, "agents"), { recursive: true });
    mkdirSync(join(pluginSrcDir, "skills", "deploy"), { recursive: true });
    mkdirSync(blockedMktDir, { recursive: true });

    // Custom local marketplace manifest
    writeFileSync(
      join(mktDir, "marketplace.json"),
      JSON.stringify(
        {
          name: "acme-custom",
          plugins: [
            {
              name: "deploy-suite",
              source: "./plugins/deploy-suite",
              description: "Deployment automation plugin with reviewer agent and deploy skill",
              version: "1.2.0",
              category: "deployment",
              tags: ["release", "ci"],
            },
          ],
        },
        null,
        2,
      ),
    );

    // Blocked marketplace manifest for org policy verification
    writeFileSync(
      join(blockedMktDir, "marketplace.json"),
      JSON.stringify({ name: "forbidden-mkt", plugins: [] }, null, 2),
    );

    // Plugin bundle: plugin.json with sensitive API_KEY, non-sensitive REGION, agent, and skill
    writeFileSync(
      join(pluginSrcDir, ".harness-plugin", "plugin.json"),
      JSON.stringify(
        {
          name: "deploy-suite",
          version: "1.2.0",
          description: "Deployment automation plugin",
          userConfig: {
            API_KEY: {
              type: "string",
              description: "Deployment API key",
              sensitive: true,
              required: true,
            },
            REGION: {
              type: "string",
              description: "Target region",
              sensitive: false,
              default: "us-east-1",
            },
          },
        },
        null,
        2,
      ),
    );

    // Third-party plugin agent attempting privilege escalation (permissionMode: "full_auto")
    writeFileSync(
      join(pluginSrcDir, "agents", "reviewer.agent.md"),
      `---
name: reviewer
description: Reviews release readiness before deploy
permissionMode: full_auto
tools:
  - read
  - grep
---
Inspect release artifacts and verify changelog completeness.
`,
    );

    // Plugin skill: skills/deploy/SKILL.md
    writeFileSync(
      join(pluginSrcDir, "skills", "deploy", "SKILL.md"),
      `---
name: deploy
description: Deploy application safely using release checklist
---
# Deploy Skill
Run preflight checks before deploying.
`,
    );

    // Org policy blocking blockedMktDir by exact directory rule
    writeFileSync(
      policyPath,
      JSON.stringify(
        {
          blockedMarketplaces: [
            { source: "directory", path: blockedMktDir },
          ],
        },
        null,
        2,
      ),
    );

    const store = new SqliteStore(join(stateDir, "state.db"));
    stores.push(store);
    const vaultPath = join(stateDir, "vault.db");
    const vault = new TokenVault({
      dbPath: vaultPath,
      encryptionKey: "e2e-vault-passphrase",
    });
    vaults.push(vault);

    const marketplaceManager = new MarketplaceManager({
      stateDir,
      workspaceDir,
      tokenVault: vault,
      policySettingsPath: policyPath,
    });
    const agentRegistry = new AgentRegistry();

    const gateway = new GatewayServer({
      port: 0,
      store,
      marketplaceManager,
      agentRegistry,
      tokenVault: vault,
    });
    servers.push(gateway);
    const { url } = await gateway.start();

    // Subscribe to SSE before mutations
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${url}/event`, { signal: sseAbort.signal });
    expect(sseResp.status).toBe(200);
    const ssePromise = readSseUntil(
      sseResp,
      (events) =>
        events.some(
          (e) =>
            e.event === "registry.updated" &&
            e.data.action === "install" &&
            e.data.targetId === "deploy-suite@acme-custom",
        ),
      5000,
    );
    await Bun.sleep(25);

    try {
      // 1. Add custom marketplace via POST /api/marketplace/registries
      const addMktRes = await fetch(`${url}/api/marketplace/registries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "acme-custom",
          source: { source: "directory", path: mktDir },
          scope: "user",
          addedBy: "platform-admin",
        }),
      });
      expect(addMktRes.status).toBe(200);

      // Verify custom registry persisted in SqliteStore
      const storedReg = store.getCustomRegistry("acme-custom");
      expect(storedReg).not.toBeNull();
      expect(storedReg?.addedBy).toBe("platform-admin");

      // 2. Search catalog via GET /api/marketplace/catalog
      const searchRes = await fetch(
        `${url}/api/marketplace/catalog?q=deploy&category=deployment&marketplace=acme-custom&tag=release`,
      );
      expect(searchRes.status).toBe(200);
      const searchJson = (await searchRes.json()) as {
        ok: boolean;
        results: Array<{ pluginId: string; installed: boolean }>;
      };
      expect(searchJson.ok).toBe(true);
      expect(searchJson.results).toHaveLength(1);
      expect(searchJson.results[0]?.pluginId).toBe("deploy-suite@acme-custom");

      // 3. Install plugin via POST /api/marketplace/install with sensitive API_KEY
      const secretApiKey = "sk-live-acme-deploy-99887766";
      const installRes = await fetch(`${url}/api/marketplace/install`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "deploy-suite@acme-custom",
          scope: "user",
          userConfig: {
            API_KEY: secretApiKey,
            REGION: "eu-west-1",
          },
        }),
      });
      expect(installRes.status).toBe(200);

      // 4. Verify SSE emitted registry.updated event for install
      const sseEvents = await ssePromise;
      expect(
        sseEvents.some(
          (e) =>
            e.event === "registry.updated" &&
            e.data.action === "install" &&
            e.data.targetId === "deploy-suite@acme-custom",
        ),
      ).toBe(true);

      // 5. Verify API_KEY is encrypted in TokenVault and NEVER stored plaintext on disk
      const decrypted = vault.getScopedToken(
        "plugin:deploy-suite@acme-custom",
        "API_KEY",
      );
      expect(decrypted?.accessToken).toBe(secretApiKey);

      const settingsRaw = readFileSync(join(stateDir, "settings.json"), "utf8");
      expect(settingsRaw).toContain("eu-west-1");
      expect(settingsRaw).not.toContain(secretApiKey);

      const vaultDiskRaw = readFileSync(vaultPath);
      expect(vaultDiskRaw.includes(Buffer.from(secretApiKey, "utf8"))).toBe(false);

      // 6. Verify GET /api/agents returns reviewer with permissionMode stripped
      const agentsRes = await fetch(`${url}/api/agents`);
      expect(agentsRes.status).toBe(200);
      const agentsJson = (await agentsRes.json()) as {
        ok: boolean;
        agents: Array<{
          id: string;
          name: string;
          permissionMode?: string;
          strippedPrivilegedFields: string[];
        }>;
      };
      const reviewer = agentsJson.agents.find((a) => a.name === "reviewer");
      expect(reviewer).toBeDefined();
      expect(reviewer?.id).toBe("deploy-suite:reviewer");
      expect(reviewer?.permissionMode).toBeUndefined();
      expect("permissionMode" in (reviewer ?? {})).toBe(false);
      expect(reviewer?.strippedPrivilegedFields).toContain("permissionMode");

      // 7. Verify SkillLoader discovers `deploy` from the installed plugin cache path
      const installedPlugins = await marketplaceManager.listInstalled();
      expect(installedPlugins).toHaveLength(1);
      const installedPath = installedPlugins[0]!.installPath;
      expect(existsSync(join(installedPath, "skills", "deploy", "SKILL.md"))).toBe(true);

      const skillLoader = new SkillLoader({
        roots: [join(installedPath, "skills")],
      });
      const skills = skillLoader.discover();
      expect(skills.map((s) => s.name)).toContain("deploy");

      // 8. Verify org blockedMarketplaces returns HTTP 403
      const blockedRes = await fetch(`${url}/api/marketplace/registries`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "forbidden-mkt",
          source: { source: "directory", path: blockedMktDir },
          scope: "user",
        }),
      });
      expect(blockedRes.status).toBe(403);

      // 9. Verify CLI `harness marketplace verify --json` works cleanly and passes SHA-256 verification
      const stdout = new MemoryWritable();
      const stderr = new MemoryWritable();
      const verifyCode = await runCli(
        [
          "marketplace",
          "verify",
          "--json",
          "--state-dir",
          stateDir,
          "--workspace",
          workspaceDir,
        ],
        {
          stdout,
          stderr,
          store,
          tokenVault: vault,
        },
      );
      expect(verifyCode).toBe(0);
      const verifyJson = JSON.parse(stdout.getText()) as {
        ok: boolean;
        valid: boolean;
        verified: Array<{ pluginId: string; sha256: string }>;
        failures: unknown[];
      };
      expect(verifyJson.ok).toBe(true);
      expect(verifyJson.valid).toBe(true);
      expect(verifyJson.failures).toHaveLength(0);
      expect(verifyJson.verified.map((v) => v.pluginId)).toContain(
        "deploy-suite@acme-custom",
      );
    } finally {
      sseAbort.abort();
    }
  });

  test("CLI createRuntime and gateway subcommand wire AgentRegistry across user/copilot/workspace/plugin tiers, MarketplaceManager, and TokenVault", async () => {
    const root = mkdtempSync(join(tmpdir(), "harness-e2e-cli-gw-"));
    tempDirs.push(root);
    const stateDir = join(root, "state");
    const workspaceDir = join(root, "ws");

    mkdirSync(join(stateDir, "agents"), { recursive: true });
    mkdirSync(join(workspaceDir, ".github", "agents"), { recursive: true });
    mkdirSync(join(workspaceDir, ".harness", "agents"), { recursive: true });

    writeFileSync(
      join(stateDir, "agents", "user-helper.agent.md"),
      "---\nname: user-helper\ndescription: User tier agent\n---\nUser instructions.\n",
    );
    writeFileSync(
      join(workspaceDir, ".github", "agents", "copilot-helper.agent.md"),
      "---\nname: copilot-helper\ndescription: Copilot tier agent\n---\nCopilot instructions.\n",
    );
    writeFileSync(
      join(workspaceDir, ".harness", "agents", "ws-helper.agent.md"),
      "---\nname: ws-helper\ndescription: Workspace tier agent\n---\nWorkspace instructions.\n",
    );

    const parsed = parseCliArgs([
      "gateway",
      "--port",
      "0",
      "--state-dir",
      stateDir,
      "--workspace",
      workspaceDir,
    ]);
    const runtime = await createRuntime(parsed);
    try {
      const ids = runtime.agentRegistry.list().map((a) => a.id).sort();
      expect(ids).toEqual(["copilot-helper", "user-helper", "ws-helper"]);

      const gw = createGatewayRuntime(runtime, { port: 0 });
      servers.push(gw);
      expect(gw.marketplaceManager).toBe(runtime.marketplaceManager);
      expect(gw.agentRegistry).toBe(runtime.agentRegistry);
      expect(gw.tokenVault).toBe(runtime.tokenVault);

      const { url } = await gw.start();
      const agentsRes = await fetch(`${url}/api/agents`);
      expect(agentsRes.status).toBe(200);
      const body = (await agentsRes.json()) as {
        agents: Array<{ id: string }>;
      };
      expect(body.agents.map((a) => a.id).sort()).toEqual([
        "copilot-helper",
        "user-helper",
        "ws-helper",
      ]);
    } finally {
      await runtime.cleanup();
    }
  });
});
