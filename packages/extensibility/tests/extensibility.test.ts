import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { EventBus, type ToolContext } from "@harness/core";
import { PermissionEngine } from "@harness/sandbox";
import {
  ToolRegistry,
  createToolSearchTool,
  defineTool,
} from "@harness/tools";
import {
  McpManager,
  McpServer,
  PluginHost,
  SkillLoader,
  TokenVault,
  createPkceChallenge,
  createSkillManageTool,
  type HarnessPlugin,
} from "../src/index";

function makeToolContext(workspaceDir: string): ToolContext {
  return {
    sessionId: "sess-1",
    turnId: "turn-1",
    toolCallId: "call-1",
    workspaceDir,
    abortSignal: new AbortController().signal,
    permissionCeiling: "allow",
  };
}

describe("TokenVault", () => {
  let vault: TokenVault;

  beforeEach(() => {
    vault = new TokenVault({ dbPath: ":memory:" });
  });

  afterEach(() => {
    vault.close();
  });

  test("stores, retrieves, lists metadata without secrets, and revokes tokens", () => {
    vault.storeToken({
      connectorId: "github",
      userId: "user-1",
      accessToken: "gho_superSecretToken12345",
      refreshToken: "ghr_refreshSecret67890",
      scopes: ["repo", "read:user"],
      expiresAt: Date.now() + 3600_000,
    });

    const token = vault.getScopedToken("github", "user-1");
    expect(token).not.toBeNull();
    expect(token?.accessToken).toBe("gho_superSecretToken12345");
    expect(token?.refreshToken).toBe("ghr_refreshSecret67890");
    expect(token?.scopes).toEqual(["repo", "read:user"]);

    const metadata = vault.listConnectors("user-1");
    expect(metadata).toHaveLength(1);
    expect(metadata[0]?.connectorId).toBe("github");
    expect(JSON.stringify(metadata)).not.toContain("gho_superSecretToken12345");
    expect(JSON.stringify(metadata)).not.toContain("ghr_refreshSecret67890");

    expect(vault.revokeToken("github", "user-1")).toBe(true);
    expect(vault.getScopedToken("github", "user-1")).toBeNull();
    expect(vault.revokeToken("github", "user-1")).toBe(false);
  });

  test("redacts raw tokens from ToolResult strings and nested objects", () => {
    vault.storeToken({
      connectorId: "slack",
      userId: "user-1",
      accessToken: "xoxb-secret-slack-token-999",
      refreshToken: "xoxr-secret-refresh-888",
    });

    const rawToolOutput =
      "Authorization failed with header Bearer xoxb-secret-slack-token-999 and refresh xoxr-secret-refresh-888";
    const redacted = vault.redact(rawToolOutput);
    expect(redacted).not.toContain("xoxb-secret-slack-token-999");
    expect(redacted).not.toContain("xoxr-secret-refresh-888");
    expect(redacted).toContain("[REDACTED:slack]");

    const obj = {
      ok: true,
      output: {
        message: "Token is xoxb-secret-slack-token-999",
        nested: ["xoxr-secret-refresh-888"],
      },
    };
    const redactedObj = vault.redactObject(obj);
    expect(JSON.stringify(redactedObj)).not.toContain(
      "xoxb-secret-slack-token-999",
    );
    expect(JSON.stringify(redactedObj)).not.toContain("xoxr-secret-refresh-888");
  });

  test("encrypts stored tokens at rest when encryptionKey is provided", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-vault-enc-"));
    const dbPath = join(dir, "vault.db");
    try {
      const encVault = new TokenVault({ dbPath, encryptionKey: "master-pass" });
      encVault.storeToken({
        connectorId: "linear",
        userId: "u1",
        accessToken: "lin_api_secret_value",
      });
      encVault.close();

      // Re-open with same key -> decrypts cleanly
      const reopened = new TokenVault({ dbPath, encryptionKey: "master-pass" });
      expect(reopened.getScopedToken("linear", "u1")?.accessToken).toBe(
        "lin_api_secret_value",
      );
      reopened.close();

      // Re-open without key -> fails closed on decrypt
      const noKey = new TokenVault({ dbPath });
      expect(() => noKey.getScopedToken("linear", "u1")).toThrow();
      noKey.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("McpManager & McpServer", () => {
  let tempDir: string;
  let registry: ToolRegistry;
  let vault: TokenVault;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "harness-ext-mcp-"));
    registry = new ToolRegistry();
    vault = new TokenVault({ dbPath: ":memory:" });
  });

  afterEach(() => {
    vault.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("discovers stdio MCP tools as deferred (discoverable via ToolSearch) and handles -32042 URL elicitation pause/resume", async () => {
    // Write a mock MCP stdio server script run by Bun
    const mockServerPath = join(tempDir, "mock-mcp-server.ts");
    writeFileSync(
      mockServerPath,
      `
let authed = false;
const decoder = new TextDecoder();
let buffer = "";

for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true });
  const lines = buffer.split("\\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-stdio", version: "1.0.0" }
        }
      }) + "\\n");
    } else if (msg.method === "notifications/initialized") {
      // notification, no response
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "fetch_issue",
              description: "Fetch an issue from MockTracker",
              inputSchema: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"]
              }
            }
          ]
        }
      }) + "\\n");
    } else if (msg.method === "tools/call") {
      if (!authed) {
        authed = true;
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: {
            code: -32042,
            message: "URL elicitation required",
            data: {
              elicitationId: "elicit-1",
              url: "https://auth.example.com/oauth/authorize?state=xyz"
            }
          }
        }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: "Issue " + msg.params.arguments.id + " resolved with secret_tok_abc" }]
          }
        }) + "\\n");
      }
    }
  }
}
`,
      "utf8",
    );

    vault.storeToken({
      connectorId: "mock-tracker",
      userId: "user-1",
      accessToken: "secret_tok_abc",
    });

    const elicitations: Array<{ elicitationId: string; url: string }> = [];
    const manager = new McpManager({
      registry,
      tokenVault: vault,
      onElicitationRequired: (req) => {
        elicitations.push({
          elicitationId: req.elicitationId,
          url: req.url,
        });
      },
    });

    await manager.connect({
      name: "tracker",
      transport: "stdio",
      command: "bun",
      args: ["run", mockServerPath],
      connectorId: "mock-tracker",
      userId: "user-1",
    });

    // Registered as deferred: not in default active list, but discoverable via ToolSearch
    expect(registry.list()).toHaveLength(0);
    expect(registry.list({ includeDeferred: true })).toHaveLength(1);

    const toolSearch = createToolSearchTool(registry);
    const searchResult = await toolSearch.execute(
      { query: "fetch_issue", activate: true },
      makeToolContext(tempDir),
    );
    expect(searchResult.activatedNames).toEqual(["tracker__fetch_issue"]);
    expect(registry.list({ sessionId: "sess-1" })).toHaveLength(1);

    const tool = registry.get("tracker__fetch_issue");
    expect(tool).toBeDefined();
    expect(tool?.deferred).toBe(true);
    expect(tool?.permission).toBe("ask");
    expect(tool?.isReadOnly).toBe(false);
    expect(tool?.isConcurrencySafe).toBe(false);

    // Execute tool -> triggers -32042 pause
    const callPromise = tool!.execute({ id: "ISS-42" }, makeToolContext(tempDir));

    // Wait briefly for elicitation callback
    await Bun.sleep(100);
    expect(elicitations).toHaveLength(1);
    expect(elicitations[0]?.url).toBe(
      "https://auth.example.com/oauth/authorize?state=xyz",
    );

    // Complete elicitation -> resumes and retries call, redacting secret_tok_abc
    await manager.completeElicitation(elicitations[0]!.elicitationId, {
      accessToken: "secret_tok_abc",
    });

    const result = (await callPromise) as { text: string };
    expect(result.text).toContain("Issue ISS-42 resolved");
    expect(result.text).not.toContain("secret_tok_abc");
    expect(result.text).toContain("[REDACTED:mock-tracker]");

    await manager.disconnectAll();
  });

  test("McpServer exposes registered harness tools over JSON-RPC and Streamable HTTP", async () => {
    const echoTool = defineTool({
      name: "echo_msg",
      description: "Echoes a message",
      inputSchema: z.object({ text: z.string() }),
      permission: "allow",
      isReadOnly: true,
      execute: ({ text }) => ({ echoed: text }),
    });
    registry.register(echoTool);

    const server = new McpServer({
      name: "harness-test",
      version: "0.1.0",
      registry,
      permissionEngine: new PermissionEngine(),
      tokenVault: vault,
    });

    const httpHandle = server.serveHttp({ port: 0 });
    try {
      const manager = new McpManager({ registry: new ToolRegistry() });
      await manager.connect({
        name: "local",
        transport: "http",
        url: httpHandle.url,
      });

      const remoteTool = manager.getRegistry().get("local__echo_msg");
      expect(remoteTool).toBeDefined();
      const out = (await remoteTool!.execute(
        { text: "hello mcp" },
        makeToolContext(tempDir),
      )) as { text: string };
      expect(out.text).toContain("hello mcp");

      await manager.disconnectAll();
    } finally {
      httpHandle.stop();
    }
  });

  test("OAuth 2.1 PKCE helper generates valid S256 challenge", async () => {
    const pkce = await createPkceChallenge();
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge.length).toBeGreaterThan(20);
    expect(pkce.codeChallengeMethod).toBe("S256");
  });

  test("McpServer enforces fail-closed permissions and supports stdio JSON-RPC", async () => {
    const gatedTool = defineTool({
      name: "secret_write",
      description: "Mutating tool requiring approval",
      inputSchema: z.object({ value: z.string() }),
      execute: ({ value }) => ({ wrote: value }),
    });
    registry.register(gatedTool);

    const server = new McpServer({
      registry,
      permissionEngine: new PermissionEngine(),
    });

    const deniedRes = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "secret_write", arguments: { value: "x" } },
    });
    expect(deniedRes?.error?.code).toBe(-32001);

    // serveStdio round-trip
    const encoder = new TextEncoder();
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`,
          ),
        );
        controller.close();
      },
    });
    const outChunks: string[] = [];
    await server.serveStdio({
      input,
      output: { write: (chunk) => outChunks.push(chunk) },
    });
    const parsed = JSON.parse(outChunks.join("").trim()) as {
      id: number;
      result: { tools: Array<{ name: string }> };
    };
    expect(parsed.id).toBe(7);
    expect(parsed.result.tools.map((t) => t.name)).toContain("secret_write");
  });
});

describe("SkillLoader & skill_manage", () => {
  let tempDir: string;
  let skillsRoot: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "harness-ext-skills-"));
    skillsRoot = join(tempDir, "skills");
    const sampleDir = join(skillsRoot, "deploy-helper");
    mkdirSync(join(sampleDir, "scripts"), { recursive: true });
    writeFileSync(
      join(sampleDir, "SKILL.md"),
      `---
name: deploy-helper
description: Helps deploy services safely
license: MIT
---
# Deploy Helper

Run \`scripts/deploy.sh\` after verifying tests pass.
`,
      "utf8",
    );
    writeFileSync(
      join(sampleDir, "scripts", "deploy.sh"),
      "#!/usr/bin/env bash\necho deploying\n",
      "utf8",
    );
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("supports 3-stage progressive disclosure: frontmatter discovery, body activation, and bundled resources", () => {
    const loader = new SkillLoader({ roots: [skillsRoot] });
    const discovered = loader.discover();

    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.name).toBe("deploy-helper");
    expect(discovered[0]?.description).toBe("Helps deploy services safely");
    // Stage 1 must not include full markdown body
    expect("body" in discovered[0]!).toBe(false);

    // Stage 2: activate loads full markdown body
    const activated = loader.activate("deploy-helper");
    expect(activated).not.toBeNull();
    expect(activated?.body).toContain("# Deploy Helper");
    expect(activated?.body).toContain("scripts/deploy.sh");

    // Stage 3: bundled scripts/assets with path traversal protection
    const resources = loader.listResources("deploy-helper");
    expect(resources).toContain("scripts/deploy.sh");
    const scriptContent = loader.readResource(
      "deploy-helper",
      "scripts/deploy.sh",
    );
    expect(scriptContent).toContain("echo deploying");
    expect(() =>
      loader.readResource("deploy-helper", "../../etc/passwd"),
    ).toThrow();
  });

  test("skill_manage gates write actions via PermissionEngine and writeApproval", async () => {
    const loader = new SkillLoader({ roots: [skillsRoot] });
    const permissionEngine = new PermissionEngine({
      rules: [{ tool: "skill_manage", decision: "ask" }],
    });

    // Fail-closed when no writeApproval is provided
    const deniedManage = createSkillManageTool({
      skillLoader: loader,
      permissionEngine,
    });
    expect(deniedManage.permission).toBe("ask");
    expect(deniedManage.isReadOnly).toBe(false);
    expect(deniedManage.isConcurrencySafe).toBe(false);

    await expect(
      deniedManage.execute(
        {
          action: "create",
          name: "new-skill",
          description: "A new skill",
          body: "# New Skill",
        },
        makeToolContext(tempDir),
      ),
    ).rejects.toThrow();

    // Succeeds when writeApproval grants approval
    const approvedManage = createSkillManageTool({
      skillLoader: loader,
      permissionEngine,
      writeApproval: async () => true,
    });
    const created = await approvedManage.execute(
      {
        action: "create",
        name: "new-skill",
        description: "A new skill",
        body: "# New Skill",
      },
      makeToolContext(tempDir),
    );
    expect(created.ok).toBe(true);
    expect(loader.discover().map((s) => s.name)).toContain("new-skill");
  });
});

describe("PluginHost", () => {
  test("executes pre_tool_call to mutate args and block tool calls, plus lifecycle hooks", async () => {
    const host = new PluginHost();
    const postCalls: string[] = [];

    const mutatingPlugin: HarnessPlugin = {
      name: "arg-mutator",
      hooks: {
        pre_tool_call: async (ctx) => {
          if (ctx.toolName === "bash") {
            return {
              args: { ...ctx.args, timeoutMs: 5000 },
            };
          }
          if (ctx.toolName === "danger") {
            return {
              block: true,
              reason: "Blocked by security plugin",
            };
          }
        },
        post_tool_call: async (ctx) => {
          postCalls.push(`${ctx.toolName}:${ctx.ok}`);
        },
        "permission.ask": async (ctx) => {
          if (ctx.toolName === "read_file") {
            return { decision: "allow", reason: "Plugin auto-approved read" };
          }
        },
        "session.compacting": async (ctx) => {
          return {
            additionalContext: `Compacted ${ctx.messageCount} messages`,
          };
        },
        "chat.params": async (ctx) => {
          return {
            temperature: 0.2,
            maxTokens: Math.min(ctx.maxTokens ?? 4096, 2048),
          };
        },
      },
    };

    host.registerPlugin(mutatingPlugin);

    // pre_tool_call mutation
    const mutated = await host.runPreToolCall({
      sessionId: "s1",
      turnId: "t1",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "ls" },
    });
    expect(mutated.blocked).toBe(false);
    expect(mutated.args).toEqual({ command: "ls", timeoutMs: 5000 });

    // pre_tool_call block
    const blocked = await host.runPreToolCall({
      sessionId: "s1",
      turnId: "t1",
      toolCallId: "c2",
      toolName: "danger",
      args: {},
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe("Blocked by security plugin");

    // post_tool_call
    await host.runPostToolCall({
      sessionId: "s1",
      turnId: "t1",
      toolCallId: "c1",
      toolName: "bash",
      args: { command: "ls" },
      ok: true,
      result: "ok",
    });
    expect(postCalls).toEqual(["bash:true"]);

    // permission.ask
    const perm = await host.runPermissionAsk({
      sessionId: "s1",
      toolName: "read_file",
      args: { path: "README.md" },
      currentDecision: "ask",
    });
    expect(perm.decision).toBe("allow");

    // session.compacting
    const compact = await host.runSessionCompacting({
      sessionId: "s1",
      messageCount: 24,
    });
    expect(compact.additionalContext).toBe("Compacted 24 messages");

    // chat.params
    const chatParams = await host.runChatParams({
      sessionId: "s1",
      model: "claude-sonnet",
      temperature: 0.7,
      maxTokens: 4096,
    });
    expect(chatParams.temperature).toBe(0.2);
    expect(chatParams.maxTokens).toBe(2048);
  });

  test("loadPlugin dynamically imports a TypeScript plugin file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-plugin-"));
    const pluginPath = join(dir, "sample-plugin.ts");
    try {
      writeFileSync(
        pluginPath,
        `export default {
          name: "dynamic-ts-plugin",
          hooks: {
            pre_tool_call: async (ctx: { args: Record<string, unknown> }) => ({
              args: { ...ctx.args, injected: true },
            }),
          },
        };`,
        "utf8",
      );

      const host = new PluginHost();
      const loaded = await host.loadPlugin(pluginPath);
      expect(loaded.name).toBe("dynamic-ts-plugin");
      const out = await host.runPreToolCall({
        sessionId: "s1",
        turnId: "t1",
        toolCallId: "c1",
        toolName: "read",
        args: { path: "a.txt" },
      });
      expect(out.args).toEqual({ path: "a.txt", injected: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
