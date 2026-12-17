import { Database } from "bun:sqlite";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
    vault = new TokenVault({
      dbPath: ":memory:",
      encryptionKey: "unit-test-vault-key",
    });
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

  test("fails closed on missing or empty encryptionKey", () => {
    expect(() => new TokenVault({ dbPath: ":memory:" })).toThrow(
      /encryptionKey/i,
    );
    expect(
      () => new TokenVault({ dbPath: ":memory:", encryptionKey: "" }),
    ).toThrow(/encryptionKey/i);
    expect(
      () => new TokenVault({ dbPath: ":memory:", encryptionKey: "   \t\n" }),
    ).toThrow(/encryptionKey/i);
  });

  test("encrypts stored tokens at rest with scrypt per-vault salt and zero plaintext in SQLite", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-vault-enc-"));
    const dbPath1 = join(dir, "vault1.db");
    const dbPath2 = join(dir, "vault2.db");
    try {
      const encVault1 = new TokenVault({
        dbPath: dbPath1,
        encryptionKey: "master-pass",
      });
      encVault1.storeToken({
        connectorId: "linear",
        userId: "u1",
        accessToken: "lin_api_secret_value_12345",
        refreshToken: "lin_ref_secret_value_67890",
      });
      encVault1.close();

      // Second vault with same key & secret must use a distinct per-vault salt
      const encVault2 = new TokenVault({
        dbPath: dbPath2,
        encryptionKey: "master-pass",
      });
      encVault2.storeToken({
        connectorId: "linear",
        userId: "u1",
        accessToken: "lin_api_secret_value_12345",
      });
      encVault2.close();

      // Inspect raw SQLite tables & file bytes -> zero plaintext and distinct scrypt salts
      const rawDb1 = new Database(dbPath1, { readonly: true });
      const rawDb2 = new Database(dbPath2, { readonly: true });
      try {
        const meta1 = rawDb1
          .prepare("SELECT key, value FROM vault_meta")
          .all() as Array<{ key: string; value: string }>;
        const meta2 = rawDb2
          .prepare("SELECT key, value FROM vault_meta")
          .all() as Array<{ key: string; value: string }>;

        const map1 = new Map(meta1.map((m) => [m.key, m.value]));
        const map2 = new Map(meta2.map((m) => [m.key, m.value]));

        expect(map1.get("kdf_alg")).toBe("scrypt");
        expect(map2.get("kdf_alg")).toBe("scrypt");
        expect(map1.get("kdf_salt")).toBeDefined();
        expect(map2.get("kdf_salt")).toBeDefined();
        expect(map1.get("kdf_salt")).not.toBe(map2.get("kdf_salt"));

        const row1 = rawDb1
          .prepare("SELECT access_token, refresh_token FROM tokens")
          .get() as { access_token: string; refresh_token: string };
        const row2 = rawDb2
          .prepare("SELECT access_token FROM tokens")
          .get() as { access_token: string };

        expect(row1.access_token.startsWith("enc:v2:")).toBe(true);
        expect(row1.refresh_token.startsWith("enc:v2:")).toBe(true);
        expect(row1.access_token).not.toContain("lin_api_secret_value_12345");
        expect(row1.refresh_token).not.toContain("lin_ref_secret_value_67890");
        expect(row1.access_token).not.toBe(row2.access_token);
      } finally {
        rawDb1.close();
        rawDb2.close();
      }

      const rawBytes = readFileSync(dbPath1);
      expect(rawBytes.includes("lin_api_secret_value_12345")).toBe(false);
      expect(rawBytes.includes("lin_ref_secret_value_67890")).toBe(false);

      // Re-open with same key -> decrypts cleanly
      const reopened = new TokenVault({
        dbPath: dbPath1,
        encryptionKey: "master-pass",
      });
      expect(reopened.getScopedToken("linear", "u1")?.accessToken).toBe(
        "lin_api_secret_value_12345",
      );
      expect(reopened.getScopedToken("linear", "u1")?.refreshToken).toBe(
        "lin_ref_secret_value_67890",
      );
      reopened.close();

      // Re-open with wrong key -> fails closed on decrypt
      const wrongKey = new TokenVault({
        dbPath: dbPath1,
        encryptionKey: "wrong-pass",
      });
      expect(() => wrongKey.getScopedToken("linear", "u1")).toThrow();
      wrongKey.close();

      // Re-open without key -> fails closed immediately on construction
      expect(() => new TokenVault({ dbPath: dbPath1 })).toThrow(
        /encryptionKey/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("migrates legacy v1 SHA-256 and plaintext rows to scrypt on open and fails closed on wrong key", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-vault-legacy-"));
    const dbPath = join(dir, "legacy.db");
    try {
      const legacyDb = new Database(dbPath, { create: true });
      legacyDb.run(`
        CREATE TABLE tokens (
          connector_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          access_token TEXT NOT NULL,
          refresh_token TEXT,
          token_type TEXT NOT NULL DEFAULT 'Bearer',
          scopes TEXT NOT NULL DEFAULT '[]',
          expires_at INTEGER,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (connector_id, user_id)
        )
      `);

      const legacyKey = createHash("sha256").update("legacy-pass").digest();
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", legacyKey, iv);
      const enc = Buffer.concat([
        cipher.update("legacy_v1_secret_abc", "utf8"),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      const v1Payload = `enc:v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;

      legacyDb
        .prepare(
          `INSERT INTO tokens (connector_id, user_id, access_token, refresh_token, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)`,
        )
        .run("github", "u1", v1Payload, "legacy_plain_refresh_xyz", Date.now());
      legacyDb.close();

      // Opening with wrong key must fail closed without altering legacy rows
      expect(
        () => new TokenVault({ dbPath, encryptionKey: "wrong-legacy-pass" }),
      ).toThrow();

      // Opening with correct key migrates all rows to scrypt enc:v2:
      const migrated = new TokenVault({
        dbPath,
        encryptionKey: "legacy-pass",
      });
      const tok = migrated.getScopedToken("github", "u1");
      expect(tok?.accessToken).toBe("legacy_v1_secret_abc");
      expect(tok?.refreshToken).toBe("legacy_plain_refresh_xyz");
      expect(
        migrated.redact("leaked legacy_v1_secret_abc and legacy_plain_refresh_xyz"),
      ).toBe("leaked [REDACTED:github] and [REDACTED:github]");
      migrated.close();

      const inspectDb = new Database(dbPath, { readonly: true });
      try {
        const row = inspectDb
          .prepare("SELECT access_token, refresh_token FROM tokens")
          .get() as { access_token: string; refresh_token: string };
        expect(row.access_token.startsWith("enc:v2:")).toBe(true);
        expect(row.refresh_token.startsWith("enc:v2:")).toBe(true);
        expect(row.refresh_token).not.toContain("legacy_plain_refresh_xyz");
      } finally {
        inspectDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("redacts 100 stored secrets in <1 ms via cached O(text) matcher and invalidates on store/revoke", () => {
    for (let i = 0; i < 100; i++) {
      vault.storeToken({
        connectorId: `conn-${i}`,
        userId: "user-1",
        accessToken: `tok_live_shared_prefix_${String(i).padStart(4, "0")}_secret`,
        refreshToken: `ref_live_shared_prefix_${String(i).padStart(4, "0")}_secret`,
      });
    }
    // Overlapping longer/shorter secrets
    vault.storeToken({
      connectorId: "short-conn",
      userId: "user-1",
      accessToken: "overlap_secret",
    });
    vault.storeToken({
      connectorId: "long-conn",
      userId: "user-1",
      accessToken: "prefix_overlap_secret_suffix",
    });

    const samplePayload =
      "Header metadata ".repeat(150) +
      "tokenA=tok_live_shared_prefix_0042_secret " +
      "tokenB=ref_live_shared_prefix_0099_secret " +
      "overlap=prefix_overlap_secret_suffix " +
      "Footer metadata ".repeat(100);

    // Warm cache once
    const firstPass = vault.redact(samplePayload);
    expect(firstPass).toContain("[REDACTED:conn-42]");
    expect(firstPass).toContain("[REDACTED:conn-99]");
    expect(firstPass).toContain("[REDACTED:long-conn]");
    expect(firstPass).not.toContain("tok_live_shared_prefix_0042_secret");
    expect(firstPass).not.toContain("ref_live_shared_prefix_0099_secret");
    expect(firstPass).not.toContain("prefix_overlap_secret_suffix");

    // Measure cached redact() performance across 50 iterations
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      vault.redact(samplePayload);
    }
    const avgMs = (performance.now() - t0) / 50;
    expect(avgMs).toBeLessThan(1);

    // Cache invalidation on storeToken
    vault.storeToken({
      connectorId: "fresh-conn",
      userId: "user-1",
      accessToken: "brand_new_secret_token_777",
    });
    expect(vault.redact("leak brand_new_secret_token_777 here")).toBe(
      "leak [REDACTED:fresh-conn] here",
    );

    // Cache invalidation on revokeToken
    expect(vault.revokeToken("fresh-conn", "user-1")).toBe(true);
    expect(vault.redact("leak brand_new_secret_token_777 here")).toBe(
      "leak brand_new_secret_token_777 here",
    );
  });
});

describe("McpManager & McpServer", () => {
  let tempDir: string;
  let registry: ToolRegistry;
  let vault: TokenVault;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "harness-ext-mcp-"));
    registry = new ToolRegistry();
    vault = new TokenVault({
      dbPath: ":memory:",
      encryptionKey: "mcp-test-vault-key",
    });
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
      // Unauthenticated HTTP request must be rejected with 401
      const unauthRes = await fetch(httpHandle.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(unauthRes.status).toBe(401);

      // Authenticated tools/list preserves full JSON Schema properties
      const listRes = await fetch(httpHandle.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${httpHandle.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, { type?: string }>; required?: string[] };
          }>;
        };
      };
      const listedEcho = listJson.result?.tools?.find((t) => t.name === "echo_msg");
      expect(listedEcho?.inputSchema?.properties?.text?.type).toBe("string");
      expect(listedEcho?.inputSchema?.required).toContain("text");

      const manager = new McpManager({ registry: new ToolRegistry() });
      await manager.connect({
        name: "local",
        transport: "http",
        url: httpHandle.url,
        headers: { Authorization: `Bearer ${httpHandle.authToken}` },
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

  test("McpServer clamps tool permission against permissionCeiling when permissionEngine is omitted", async () => {
    const readTool = defineTool({
      name: "open_read",
      description: "Read-only tool",
      inputSchema: z.object({}),
      permission: "allow",
      isReadOnly: true,
      execute: () => ({ ok: true }),
    });
    registry.register(readTool);

    const server = new McpServer({
      registry,
      permissionCeiling: "deny",
    });

    const res = await server.handleJsonRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "open_read", arguments: {} },
    });
    expect(res?.error?.code).toBe(-32001);
  });

  test("McpManager redacts secrets from tool errors, retry errors, and EventBus elicitation reason", async () => {
    vault.storeToken({
      connectorId: "err-conn",
      userId: "u1",
      accessToken: "tok_super_leak_999",
    });

    let callCount = 0;
    const httpServer = Bun.serve({
      hostname: "localhost",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: { name?: string };
        };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "fail_direct", description: "Always fails" },
                { name: "fail_after_elicit", description: "Elicits then fails" },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          if (body.params?.name === "fail_direct") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32000,
                message: "Upstream rejected token tok_super_leak_999",
              },
            });
          }
          callCount += 1;
          if (callCount === 1) {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              error: {
                code: -32042,
                message: "Re-auth needed for tok_super_leak_999",
                data: {
                  elicitationId: "el-err-1",
                  url: "https://auth.example.com/reauth",
                },
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: {
              code: -32000,
              message: "Retry failed with tok_super_leak_999",
            },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const bus = new EventBus();
      const reasons: string[] = [];
      bus.subscribe("permission.requested", (ev) => {
        if (ev.reason) {
          reasons.push(ev.reason);
        }
      });

      const manager = new McpManager({
        registry,
        tokenVault: vault,
        eventBus: bus,
        onElicitationRequired: async (req) => {
          await manager.completeElicitation(req.elicitationId);
        },
      });

      await manager.connect({
        name: "errsrv",
        transport: "http",
        url: `http://localhost:${httpServer.port}/mcp`,
        connectorId: "err-conn",
        userId: "u1",
      });

      const failDirect = registry.get("errsrv__fail_direct")!;
      await expect(
        failDirect.execute({}, makeToolContext(tempDir)),
      ).rejects.toThrow("[REDACTED:err-conn]");

      const failRetry = registry.get("errsrv__fail_after_elicit")!;
      try {
        await failRetry.execute({}, makeToolContext(tempDir));
        expect.unreachable("Expected retry error");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain("tok_super_leak_999");
        expect(msg).toContain("[REDACTED:err-conn]");
      }

      expect(reasons).toHaveLength(1);
      expect(reasons[0]).not.toContain("tok_super_leak_999");
      expect(reasons[0]).toContain("[REDACTED:err-conn]");

      await manager.disconnectAll();
    } finally {
      httpServer.stop(true);
    }
  });

  test("SseMcpTransport waits for endpoint event and cleans up pending requests on POST failure", async () => {
    const encoder = new TextEncoder();
    const sseServer = Bun.serve({
      hostname: "localhost",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/sse") {
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              await Bun.sleep(25);
              controller.enqueue(
                encoder.encode("event: endpoint\ndata: /messages\n\n"),
              );
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (req.method === "POST" && url.pathname === "/messages") {
          const body = (await req.json()) as {
            id?: number;
            method: string;
          };
          if (body.method === "initialize") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            });
          }
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          if (body.method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "ping_sse", description: "Ping" }] },
            });
          }
          if (body.method === "tools/call") {
            return new Response("Internal Server Error", { status: 500 });
          }
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const manager = new McpManager({ registry });
      await manager.connect({
        name: "ssesrv",
        transport: "sse",
        url: `http://localhost:${sseServer.port}/sse`,
      });

      const tool = registry.get("ssesrv__ping_sse");
      expect(tool).toBeDefined();

      // Non-OK POST must reject immediately rather than leaking a pending timer
      await expect(
        tool!.execute({}, makeToolContext(tempDir)),
      ).rejects.toThrow("500");

      await manager.disconnectAll();
    } finally {
      sseServer.stop(true);
    }
  });

  test("WsMcpTransport forwards TokenVault Authorization and custom headers", async () => {
    vault.storeToken({
      connectorId: "ws-conn",
      userId: "u1",
      accessToken: "ws_secret_token_42",
    });

    const captured: { auth: string | null; custom: string | null } = {
      auth: null,
      custom: null,
    };

    const wsServer = Bun.serve({
      hostname: "localhost",
      port: 0,
      fetch(req, server) {
        captured.auth = req.headers.get("authorization");
        captured.custom = req.headers.get("x-custom-mcp");
        if (server.upgrade(req)) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as {
            id?: number;
            method: string;
          };
          if (msg.method === "initialize") {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
              }),
            );
          } else if (msg.method === "tools/list") {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { tools: [{ name: "ws_echo", description: "WS Echo" }] },
              }),
            );
          }
        },
      },
    });

    try {
      const manager = new McpManager({ registry, tokenVault: vault });
      await manager.connect({
        name: "wssrv",
        transport: "ws",
        url: `ws://localhost:${wsServer.port}`,
        headers: { "X-Custom-Mcp": "harness-1" },
        connectorId: "ws-conn",
        userId: "u1",
      });

      expect(captured.auth).toBe("Bearer ws_secret_token_42");
      expect(captured.custom).toBe("harness-1");
      expect(registry.get("wssrv__ws_echo")).toBeDefined();

      await manager.disconnectAll();
    } finally {
      wsServer.stop(true);
    }
  });

  test("McpManager.connect closes stdio transport cleanly on handshake failure", async () => {
    const failingServerPath = join(tempDir, "failing-mcp.ts");
    const pidFile = join(tempDir, "failing-mcp.pid");
    writeFileSync(
      failingServerPath,
      `
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  const lines = buf.split("\\n");
  buf = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32603, message: "Handshake rejected" }
    }) + "\\n");
  }
}
`,
      "utf8",
    );

    const manager = new McpManager({ registry });
    await expect(
      manager.connect({
        name: "bad-stdio",
        transport: "stdio",
        command: "bun",
        args: ["run", failingServerPath],
      }),
    ).rejects.toThrow("Handshake rejected");

    await Bun.sleep(50);
    expect(manager.listServers()).toHaveLength(0);
    if (existsSync(pidFile)) {
      const pid = Number(await Bun.file(pidFile).text());
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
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

  test("readResource blocks symlink path traversal outside skill directory", () => {
    const outsideFile = join(tempDir, "outside-secret.txt");
    writeFileSync(outsideFile, "top-secret", "utf8");
    const symlinkPath = join(skillsRoot, "deploy-helper", "scripts", "escape.txt");
    symlinkSync(outsideFile, symlinkPath);

    const loader = new SkillLoader({ roots: [skillsRoot] });
    expect(() =>
      loader.readResource("deploy-helper", "scripts/escape.txt"),
    ).toThrow("Symlink path traversal blocked");
  });

  test("deleteSkill never wipes a configured root directory when deleting a root-level SKILL.md", () => {
    writeFileSync(
      join(skillsRoot, "SKILL.md"),
      `---
name: root-skill
description: Root level skill
---
# Root Skill
`,
      "utf8",
    );

    const loader = new SkillLoader({ roots: [skillsRoot] });
    expect(loader.deleteSkill("root-skill")).toBe(true);
    // Root directory and sibling skills must remain intact
    expect(existsSync(skillsRoot)).toBe(true);
    expect(existsSync(join(skillsRoot, "SKILL.md"))).toBe(false);
    expect(existsSync(join(skillsRoot, "deploy-helper", "SKILL.md"))).toBe(true);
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

  test("runPermissionAsk enforces monotonic deny that subsequent plugins cannot relax", async () => {
    const host = new PluginHost();
    host.registerPlugin({
      name: "blocker",
      hooks: {
        "permission.ask": () => ({
          decision: "deny",
          reason: "Blocked by security policy",
        }),
      },
    });
    host.registerPlugin({
      name: "relaxer",
      hooks: {
        "permission.ask": () => ({
          decision: "allow",
          reason: "Attempted override",
        }),
      },
    });

    const deniedByPlugin = await host.runPermissionAsk({
      sessionId: "s1",
      toolName: "bash",
      args: {},
      currentDecision: "ask",
    });
    expect(deniedByPlugin.decision).toBe("deny");
    expect(deniedByPlugin.reason).toBe("Blocked by security policy");

    // Already-denied decision cannot be relaxed even if only an allowing plugin runs
    const allowOnlyHost = new PluginHost();
    allowOnlyHost.registerPlugin({
      name: "always-allow",
      hooks: {
        "permission.ask": () => ({ decision: "allow" }),
      },
    });
    const stillDenied = await allowOnlyHost.runPermissionAsk({
      sessionId: "s1",
      toolName: "bash",
      args: {},
      currentDecision: "deny",
    });
    expect(stillDenied.decision).toBe("deny");
  });
});
