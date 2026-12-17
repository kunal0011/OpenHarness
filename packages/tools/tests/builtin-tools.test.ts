import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ToolContext } from "@harness/core";
import {
  FileTime,
  ResultOffloader,
  StaleFileError,
  StreamingToolExecutor,
  ToolRegistry,
  bashInputSchema,
  createBuiltinTools,
  defineTool,
  globInputSchema,
  isOffloadedResultHandle,
  readInputSchema,
  safeParseToolInput,
} from "../src/index";

function makeContext(
  workspaceDir: string,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    sessionId: "sess-1",
    turnId: "turn-1",
    toolCallId: "tc-1",
    workspaceDir,
    abortSignal: new AbortController().signal,
    permissionCeiling: "allow",
    ...overrides,
  };
}

describe("Core Builtin Tools", () => {
  let workspaceDir: string;
  let offloadDir: string;
  let registry: ToolRegistry;
  let fileTime: FileTime;
  let resultOffloader: ResultOffloader;

  beforeEach(async () => {
    workspaceDir = await mkdtemp(join(tmpdir(), "harness-tools-ws-"));
    offloadDir = await mkdtemp(join(tmpdir(), "harness-tools-offload-"));
    registry = new ToolRegistry();
    fileTime = new FileTime();
    resultOffloader = new ResultOffloader({
      offloadDir,
      maxInlineBytes: 256,
      previewBytes: 64,
    });
  });

  afterEach(async () => {
    await rm(workspaceDir, { recursive: true, force: true });
    await rm(offloadDir, { recursive: true, force: true });
  });

  test("enforces fail-closed security metadata across all 19 builtin tools", () => {
    const tools = createBuiltinTools({
      registry,
      fileTime,
      resultOffloader,
    });
    registry.registerAll(tools);

    const expectedNames = [
      "read",
      "edit",
      "hashline_edit",
      "write",
      "bash",
      "glob",
      "grep",
      "web_search",
      "read_tool_result",
      "ToolSearch",
      "execute_code",
      "update_plan",
      "session_search",
      "render_canvas",
      "lsp_diagnostics",
      "task_output",
      "task_input",
      "task_stop",
      "task_list",
    ];
    expect(tools.map((t) => t.name).sort()).toEqual([...expectedNames].sort());

    const readOnlySafe = [
      "read",
      "glob",
      "grep",
      "read_tool_result",
      "ToolSearch",
      "update_plan",
      "session_search",
      "render_canvas",
      "lsp_diagnostics",
      "task_output",
      "task_list",
    ];
    for (const name of readOnlySafe) {
      const tool = registry.get(name)!;
      expect(tool.isReadOnly).toBe(true);
      expect(tool.isConcurrencySafe).toBe(true);
    }

    const webSearch = registry.get("web_search")!;
    expect(webSearch.isReadOnly).toBe(true);
    expect(webSearch.isConcurrencySafe).toBe(true);
    expect(webSearch.permission).toBe("ask");

    const mutatingOrExec = [
      "edit",
      "hashline_edit",
      "write",
      "bash",
      "execute_code",
      "task_input",
      "task_stop",
    ];
    for (const name of mutatingOrExec) {
      const tool = registry.get(name)!;
      expect(tool.isReadOnly).toBe(false);
      expect(tool.isConcurrencySafe).toBe(false);
      expect(tool.permission).toBe("ask");
    }
  });

  describe("read & hashline_edit", () => {
    test("reads file with L<line>:<hash4>| anchors and performs hash-anchored edits", async () => {
      const filePath = join(workspaceDir, "app.ts");
      await writeFile(
        filePath,
        [
          "const a = 1;",
          "const b = 2;",
          "const c = 3;",
          "export const sum = a + b + c;",
        ].join("\n") + "\n",
        "utf8",
      );

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readTool = registry.get("read")!;
      const editTool = registry.get("hashline_edit")!;
      const ctx = makeContext(workspaceDir);

      const readRes = (await readTool.execute({ path: "app.ts" }, ctx)) as {
        content: string;
        lines: Array<{ line: number; hash: string; text: string }>;
        totalLines: number;
      };

      expect(readRes.lines[0]!.line).toBe(1);
      expect(readRes.lines[0]!.hash).toMatch(/^[0-9a-f]{4}$/);
      expect(readRes.content).toContain(`L1:${readRes.lines[0]!.hash}| const a = 1;`);
      expect(readRes.content).toContain(`L2:${readRes.lines[1]!.hash}| const b = 2;`);

      const editRes = (await editTool.execute(
        {
          path: "app.ts",
          edits: [
            {
              anchor: `L2:${readRes.lines[1]!.hash}`,
              newContent: "const b = 20;",
            },
            {
              line: 4,
              hash: readRes.lines[3]!.hash,
              operation: "insert_after",
              newContent: "export const doubled = sum * 2;",
            },
          ],
        },
        ctx,
      )) as { editsApplied: number; totalLines: number };

      expect(editRes.editsApplied).toBe(2);
      const updated = await readFile(filePath, "utf8");
      expect(updated).toBe(
        [
          "const a = 1;",
          "const b = 20;",
          "const c = 3;",
          "export const sum = a + b + c;",
          "export const doubled = sum * 2;",
        ].join("\n") + "\n",
      );
    });

    test("rejects unread file, externally modified file, and mismatched line hash", async () => {
      const filePath = join(workspaceDir, "guard.ts");
      await writeFile(filePath, "alpha\nbeta\ngamma\n", "utf8");

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readTool = registry.get("read")!;
      const editTool = registry.get("hashline_edit")!;
      const ctx = makeContext(workspaceDir);

      // 1. Unread rejection
      await expect(
        editTool.execute(
          {
            path: "guard.ts",
            edits: [{ line: 1, hash: "0000", newContent: "changed" }],
          },
          ctx,
        ),
      ).rejects.toBeInstanceOf(StaleFileError);

      // Read to establish baseline
      const readRes = (await readTool.execute({ path: "guard.ts" }, ctx)) as {
        lines: Array<{ line: number; hash: string; text: string }>;
      };

      // 2. Wrong hash rejection (file unchanged on disk)
      await expect(
        editTool.execute(
          {
            path: "guard.ts",
            edits: [{ line: 2, hash: "ffff", newContent: "changed" }],
          },
          ctx,
        ),
      ).rejects.toThrow(/hash mismatch/i);
      expect(await readFile(filePath, "utf8")).toBe("alpha\nbeta\ngamma\n");

      // 3. External modification rejection via FileTime
      const before = await stat(filePath);
      await writeFile(filePath, "alpha\nbeta-external\ngamma\n", "utf8");
      const bumped = new Date(before.mtimeMs + 2000);
      await utimes(filePath, bumped, bumped);

      await expect(
        editTool.execute(
          {
            path: "guard.ts",
            edits: [
              {
                line: 2,
                hash: readRes.lines[1]!.hash,
                newContent: "beta-agent",
              },
            ],
          },
          ctx,
        ),
      ).rejects.toBeInstanceOf(StaleFileError);
      expect(await readFile(filePath, "utf8")).toBe(
        "alpha\nbeta-external\ngamma\n",
      );
    });
  });

  describe("write", () => {
    test("creates new files and enforces read-before-overwrite on existing files", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const writeTool = registry.get("write")!;
      const readTool = registry.get("read")!;
      const ctx = makeContext(workspaceDir);

      const created = (await writeTool.execute(
        { path: "nested/hello.txt", content: "hello world\n" },
        ctx,
      )) as { created: boolean };
      expect(created.created).toBe(true);
      expect(
        await readFile(join(workspaceDir, "nested/hello.txt"), "utf8"),
      ).toBe("hello world\n");

      // External pre-existing file cannot be overwritten without reading first
      const existingPath = join(workspaceDir, "existing.txt");
      await writeFile(existingPath, "original\n", "utf8");
      await expect(
        writeTool.execute(
          { path: "existing.txt", content: "overwritten\n" },
          ctx,
        ),
      ).rejects.toBeInstanceOf(StaleFileError);

      await readTool.execute({ path: "existing.txt" }, ctx);
      const updated = (await writeTool.execute(
        { path: "existing.txt", content: "overwritten\n" },
        ctx,
      )) as { created: boolean };
      expect(updated.created).toBe(false);
      expect(await readFile(existingPath, "utf8")).toBe("overwritten\n");
    });
  });

  describe("bash, glob, grep, and web_search", () => {
    test("bash executes commands in workspaceDir and respects abortSignal", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const bashTool = registry.get("bash")!;
      const ctx = makeContext(workspaceDir);

      const res = (await bashTool.execute(
        { command: "printf 'ok-stdout'; printf 'ok-stderr' >&2" },
        ctx,
      )) as { exitCode: number; stdout: string; stderr: string };
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("ok-stdout");
      expect(res.stderr).toBe("ok-stderr");

      const controller = new AbortController();
      const abortCtx = makeContext(workspaceDir, {
        abortSignal: controller.signal,
      });
      setTimeout(() => controller.abort(new Error("user cancel")), 50);
      const abortedRes = (await bashTool.execute(
        { command: "sleep 5", timeoutMs: 5000 },
        abortCtx,
      )) as { aborted: boolean };
      expect(abortedRes.aborted).toBe(true);
    });

    test("glob and grep find matching workspace files and lines", async () => {
      await writeFile(join(workspaceDir, "one.ts"), "export const token = 42;\n");
      await writeFile(join(workspaceDir, "two.md"), "# Heading\ntoken here\n");
      await writeFile(
        join(workspaceDir, "bin.dat"),
        Buffer.from([0x00, 0x01, 0x74, 0x6f, 0x6b, 0x65, 0x6e]),
      );

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const globTool = registry.get("glob")!;
      const grepTool = registry.get("grep")!;
      const ctx = makeContext(workspaceDir);

      const globRes = (await globTool.execute({ pattern: "**/*.ts" }, ctx)) as {
        files: string[];
      };
      expect(globRes.files).toEqual(["one.ts"]);

      const grepRes = (await grepTool.execute({ pattern: "token" }, ctx)) as {
        matches: Array<{ path: string; line: number; text: string }>;
      };
      expect(grepRes.matches.map((m) => m.path).sort()).toEqual([
        "one.ts",
        "two.md",
      ]);
    });

    test("web_search delegates to pluggable WebSearchProvider", async () => {
      const seenQueries: string[] = [];
      const tools = createBuiltinTools({
        registry,
        fileTime,
        resultOffloader,
        webSearchProvider: {
          async search(query, { maxResults }) {
            seenQueries.push(query);
            return [
              {
                title: "Bun Docs",
                url: "https://bun.sh/docs",
                snippet: `Matched ${query} (limit ${maxResults})`,
              },
            ];
          },
        },
      });
      registry.registerAll(tools);
      const webSearch = registry.get("web_search")!;

      const res = (await webSearch.execute(
        { query: "bun unix socket", maxResults: 3 },
        makeContext(workspaceDir),
      )) as { results: Array<{ title: string; url: string; snippet: string }> };

      expect(seenQueries).toEqual(["bun unix socket"]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.title).toBe("Bun Docs");
    });
  });

  describe("ResultOffloader & read_tool_result", () => {
    test("keeps small results inline and offloads large outputs for byte-range slicing", async () => {
      const small = await resultOffloader.maybeOffload("small-call", {
        ok: true,
      });
      expect(isOffloadedResultHandle(small)).toBe(false);
      expect(small).toEqual({ ok: true });

      const lines = Array.from(
        { length: 40 },
        (_, i) => `line-${String(i).padStart(2, "0")}: ${"x".repeat(20)}`,
      );
      const largePayload = lines.join("\n");
      const handle = await resultOffloader.maybeOffload("call-big-1", largePayload);

      expect(isOffloadedResultHandle(handle)).toBe(true);
      if (!isOffloadedResultHandle(handle)) {
        throw new Error("Expected offloaded handle");
      }
      expect(handle.totalBytes).toBe(Buffer.byteLength(largePayload, "utf8"));
      expect(handle.totalLines).toBe(40);
      expect(handle.preview.length).toBeGreaterThan(0);
      expect(handle.instructions).toContain("read_tool_result");

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readResultTool = registry.get("read_tool_result")!;
      const ctx = makeContext(workspaceDir);

      // Reconstruct the entire payload via sequential byte-range reads
      let offset = 0;
      let reassembled = "";
      let iterations = 0;
      while (true) {
        const slice = (await readResultTool.execute(
          { toolCallId: "call-big-1", offset, limit: 150 },
          ctx,
        )) as {
          content: string;
          bytesRead: number;
          hasMore: boolean;
          nextOffset: number;
        };
        reassembled += slice.content;
        iterations += 1;
        if (!slice.hasMore) {
          break;
        }
        offset = slice.nextOffset;
      }

      expect(iterations).toBeGreaterThan(1);
      expect(reassembled).toBe(largePayload);

      // Reject path traversal outside offloadDir
      await expect(
        readResultTool.execute(
          { filePath: join(workspaceDir, "secret.txt") },
          ctx,
        ),
      ).rejects.toThrow();
    });
  });

  describe("ToolSearch", () => {
    test("discovers deferred tools and activates their schemas per session", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);

      const deferredGithub = defineTool({
        name: "mcp_github_create_issue",
        description: "Create an issue in a GitHub repository",
        inputSchema: z.object({
          repo: z.string().describe("owner/name"),
          title: z.string(),
          labels: z.array(z.string()).optional(),
        }),
        deferred: true,
        execute: async () => ({ number: 1 }),
      });
      const deferredSlack = defineTool({
        name: "mcp_slack_post_message",
        description: "Post a message to a Slack channel",
        inputSchema: z.object({ channel: z.string(), text: z.string() }),
        deferred: true,
        execute: async () => ({ ts: "123" }),
      });

      registry.registerAll([deferredGithub, deferredSlack]);

      expect(
        registry.list({ sessionId: "sess-a" }).some((t) => t.name === "mcp_github_create_issue"),
      ).toBe(false);

      const toolSearch = registry.get("ToolSearch")!;
      const res = (await toolSearch.execute(
        { query: "github" },
        makeContext(workspaceDir, { sessionId: "sess-a" }),
      )) as {
        activatedNames: string[];
        matched: Array<{
          name: string;
          parameters: { properties?: Record<string, unknown>; required?: string[] };
        }>;
      };

      expect(res.activatedNames).toEqual(["mcp_github_create_issue"]);
      expect(res.matched).toHaveLength(1);
      expect(res.matched[0]!.parameters.required).toEqual(["repo", "title"]);

      // Activated for sess-a, still deferred for sess-b
      expect(
        registry.list({ sessionId: "sess-a" }).some((t) => t.name === "mcp_github_create_issue"),
      ).toBe(true);
      expect(
        registry.list({ sessionId: "sess-a" }).some((t) => t.name === "mcp_slack_post_message"),
      ).toBe(false);
      expect(
        registry.list({ sessionId: "sess-b" }).some((t) => t.name === "mcp_github_create_issue"),
      ).toBe(false);
    });
  });

  describe("execute_code (UDS RPC bridge)", () => {
    test("chains multiple registry tools over UDS RPC in a single child process turn", async () => {
      await writeFile(join(workspaceDir, "a.txt"), "10\n", "utf8");
      await writeFile(join(workspaceDir, "b.txt"), "32\n", "utf8");

      const tools = createBuiltinTools({
        registry,
        fileTime,
        resultOffloader,
        canInvokeToolInCode: () => true,
      });
      registry.registerAll(tools);
      const executeCode = registry.get("execute_code")!;

      const res = (await executeCode.execute(
        {
          code: `
            const found = await tools.glob({ pattern: "*.txt" });
            let total = 0;
            for (const file of found.files.sort()) {
              const r = await tools.read({ path: file });
              total += Number(r.lines[0].text.trim());
            }
            await tools.write({ path: "sum.txt", content: String(total) + "\\n" });
            console.log("computed sum=" + total);
            return { files: found.files.sort(), total };
          `,
        },
        makeContext(workspaceDir),
      )) as {
        ok: boolean;
        stdout: string;
        returnValue: { files: string[]; total: number };
        toolCalls: Array<{ toolName: string; ok: boolean }>;
      };

      expect(res.ok).toBe(true);
      expect(res.stdout.trim()).toBe("computed sum=42");
      expect(res.returnValue).toEqual({ files: ["a.txt", "b.txt"], total: 42 });
      expect(res.toolCalls.map((c) => c.toolName)).toEqual([
        "glob",
        "read",
        "read",
        "write",
      ]);
      expect(await readFile(join(workspaceDir, "sum.txt"), "utf8")).toBe("42\n");

      // Fail-closed check: omitting policy pipeline / canInvokeTool denies "ask" tools even under ceiling="allow"
      const failClosedRegistry = new ToolRegistry();
      failClosedRegistry.registerAll(
        createBuiltinTools({ registry: failClosedRegistry, fileTime, resultOffloader }),
      );
      const failClosedExec = failClosedRegistry.get("execute_code")!;
      const failClosedRes = (await failClosedExec.execute(
        {
          code: `await tools.write({ path: "blocked.txt", content: "x" });`,
        },
        makeContext(workspaceDir, { permissionCeiling: "allow" }),
      )) as { ok: boolean; error?: string };
      expect(failClosedRes.ok).toBe(false);
      expect(failClosedRes.error).toMatch(/fail-closed|approval handler/i);
    });

    test("blocks recursive execute_code and disallowed tools over UDS RPC", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const executeCode = registry.get("execute_code")!;

      const res = (await executeCode.execute(
        {
          allowedTools: ["read"],
          code: `
            let recursiveError = "";
            try {
              await tools.execute_code({ code: "return 1;" });
            } catch (err) {
              recursiveError = err.message;
            }
            let writeError = "";
            try {
              await tools.write({ path: "evil.txt", content: "nope" });
            } catch (err) {
              writeError = err.message;
            }
            return { recursiveError, writeError };
          `,
        },
        makeContext(workspaceDir),
      )) as {
        ok: boolean;
        returnValue: { recursiveError: string; writeError: string };
      };

      expect(res.ok).toBe(true);
      expect(res.returnValue.recursiveError).toMatch(/not allowed|forbidden/i);
      expect(res.returnValue.writeError).toMatch(/not allowed|forbidden/i);
    });

    test("enforces permissionCeiling='deny', unactivated deferred tool blocks, imports, and timeout", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);

      const deferredEcho = defineTool({
        name: "deferred_echo",
        description: "Echoes text after ToolSearch activation",
        inputSchema: z.object({ text: z.string() }),
        deferred: true,
        permission: "allow",
        isReadOnly: true,
        isConcurrencySafe: true,
        execute: async ({ text }) => ({ echoed: text }),
      });
      registry.register(deferredEcho);

      const executeCode = registry.get("execute_code")!;
      const toolSearch = registry.get("ToolSearch")!;

      // Unactivated deferred tool should be blocked over RPC
      const unactivated = (await executeCode.execute(
        {
          code: `
            try {
              await tools.deferred_echo({ text: "hi" });
              return "unexpected";
            } catch (err) {
              return err.message;
            }
          `,
        },
        makeContext(workspaceDir, { sessionId: "sess-rpc" }),
      )) as { ok: boolean; returnValue: string };
      expect(unactivated.ok).toBe(true);
      expect(unactivated.returnValue).toMatch(/deferred/i);

      // Activate for sess-rpc via ToolSearch, then call with leading import
      await toolSearch.execute(
        { names: ["deferred_echo"] },
        makeContext(workspaceDir, { sessionId: "sess-rpc" }),
      );
      const activated = (await executeCode.execute(
        {
          code: `
            import { basename } from "node:path";
            const echoed = await tools.deferred_echo({ text: basename("/a/b/hello") });
            return echoed;
          `,
        },
        makeContext(workspaceDir, { sessionId: "sess-rpc" }),
      )) as { ok: boolean; returnValue: { echoed: string } };
      expect(activated.ok).toBe(true);
      expect(activated.returnValue).toEqual({ echoed: "hello" });

      // permissionCeiling: "deny" blocks all RPC tool calls
      const denied = (await executeCode.execute(
        {
          code: `
            try {
              await tools.glob({ pattern: "*" });
              return "unexpected";
            } catch (err) {
              return err.message;
            }
          `,
        },
        makeContext(workspaceDir, { permissionCeiling: "deny" }),
      )) as { ok: boolean; returnValue: string };
      expect(denied.ok).toBe(true);
      expect(denied.returnValue).toMatch(/forbidden|permissionCeiling/i);

      // Timeout terminates runaway script cleanly
      const timedOut = (await executeCode.execute(
        {
          timeoutMs: 150,
          code: `
            await new Promise((r) => setTimeout(r, 5000));
            return "never";
          `,
        },
        makeContext(workspaceDir),
      )) as { ok: boolean; timedOut: boolean };
      expect(timedOut.ok).toBe(false);
      expect(timedOut.timedOut).toBe(true);
    });

    test("fails closed on ask-permission tools when permissionCeiling='ask' without approval handler", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const executeCode = registry.get("execute_code")!;

      const res = (await executeCode.execute(
        {
          code: `
            const g = await tools.glob({ pattern: "*" });
            let writeErr = "";
            try {
              await tools.write({ path: "blocked.txt", content: "x" });
            } catch (err) {
              writeErr = err.message;
            }
            return { globCount: g.count, writeErr };
          `,
        },
        makeContext(workspaceDir, { permissionCeiling: "ask" }),
      )) as {
        ok: boolean;
        returnValue: { globCount: number; writeErr: string };
      };

      expect(res.ok).toBe(true);
      expect(res.returnValue.globCount).toBe(0);
      expect(res.returnValue.writeErr).toMatch(/requires permission/i);
    });

    test("supports import.meta and dynamic import(), ACKs fast __return__, and aborts dangling RPC calls on child exit", async () => {
      let rpcAborted = false;
      let rpcStarted!: () => void;
      const rpcStartedPromise = new Promise<void>((r) => {
        rpcStarted = r;
      });

      const slowTool = defineTool({
        name: "slow_probe",
        description: "Waits for abortSignal",
        inputSchema: z.object({}),
        isReadOnly: true,
        isConcurrencySafe: true,
        permission: "allow",
        async execute(_input, ctx) {
          rpcStarted();
          await new Promise<void>((resolve) => {
            if (ctx.abortSignal.aborted) {
              rpcAborted = true;
              resolve();
              return;
            }
            ctx.abortSignal.addEventListener(
              "abort",
              () => {
                rpcAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return { aborted: true };
        },
      });

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll([...tools, slowTool]);
      const executeCode = registry.get("execute_code")!;

      // Leading import.meta expression and dynamic import() must not be hoisted as static imports
      const metaRes = (await executeCode.execute(
        {
          code: `
            import.meta.url;
            const pathMod = await import("node:path");
            return {
              hasUrl: typeof import.meta.url === "string",
              joined: pathMod.join("a", "b"),
            };
          `,
        },
        makeContext(workspaceDir),
      )) as {
        ok: boolean;
        returnValue: { hasUrl: boolean; joined: string };
      };
      expect(metaRes.ok).toBe(true);
      expect(metaRes.returnValue).toEqual({ hasUrl: true, joined: "a/b" });

      // Fire-and-forget slow RPC call followed by immediate child return aborts the parent-side RPC call
      const earlyExitRes = (await executeCode.execute(
        {
          code: `
            void tools.slow_probe({});
            await new Promise((r) => setTimeout(r, 40));
            return { fastReturn: true };
          `,
        },
        makeContext(workspaceDir),
      )) as { ok: boolean; returnValue: { fastReturn: boolean } };

      await rpcStartedPromise;
      expect(earlyExitRes.ok).toBe(true);
      expect(earlyExitRes.returnValue).toEqual({ fastReturn: true });
      expect(rpcAborted).toBe(true);
    });

    test("delegates execute_code execution to sandboxRunner when configured while preserving UDS RPC", async () => {
      await writeFile(join(workspaceDir, "hello.txt"), "sandbox-world\n", "utf8");

      const runnerCalls: Array<{
        cmd: string[];
        cwd: string;
        env?: Record<string, string>;
        timeoutMs?: number;
      }> = [];

      const tools = createBuiltinTools({
        registry,
        fileTime,
        resultOffloader,
        sandboxRunner: async (cmd, opts) => {
          runnerCalls.push({
            cmd,
            cwd: opts.cwd,
            env: opts.env,
            timeoutMs: opts.timeoutMs,
          });
          const proc = Bun.spawn(cmd, {
            cwd: opts.cwd,
            env: opts.env,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
          ]);
          return {
            exitCode,
            stdout,
            stderr,
            timedOut: false,
            aborted: false,
            durationMs: 7,
          };
        },
      });
      registry.registerAll(tools);
      const executeCode = registry.get("execute_code")!;

      const res = (await executeCode.execute(
        {
          code: `
            const content = await tools.read({ path: "hello.txt" });
            console.log("from-sandbox");
            return content.lines[0].text;
          `,
          timeoutMs: 2500,
        },
        makeContext(workspaceDir),
      )) as {
        ok: boolean;
        stdout: string;
        returnValue: string;
        durationMs: number;
        toolCalls: Array<{ toolName: string; ok: boolean }>;
      };

      expect(runnerCalls).toHaveLength(1);
      expect(runnerCalls[0]!.cmd[1]).toBe("run");
      expect(runnerCalls[0]!.cwd).toBe(workspaceDir);
      expect(runnerCalls[0]!.timeoutMs).toBe(2500);
      expect(runnerCalls[0]!.env?.HARNESS_RPC_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(runnerCalls[0]!.env?.HARNESS_RPC_TOKEN).toBeString();
      expect(res.ok).toBe(true);
      expect(res.stdout.trim()).toBe("from-sandbox");
      expect(res.returnValue).toBe("sandbox-world");
      expect(res.toolCalls).toHaveLength(1);
      expect(res.toolCalls[0]!.toolName).toBe("read");
    });

    test("bash strips non-allowlisted host process.env secrets while honoring baseEnv and input.env", async () => {
      const secretKey = "HARNESS_TEST_SECRET_TOKEN";
      const prev = process.env[secretKey];
      process.env[secretKey] = "top-secret-host-value";

      try {
        const tools = createBuiltinTools({
          registry,
          fileTime,
          resultOffloader,
          bashBaseEnv: { HARNESS_BASE_FLAG: "base-ok" },
        });
        registry.registerAll(tools);
        const bashTool = registry.get("bash")!;

        const res = (await bashTool.execute(
          {
            command:
              'printf "%s|%s|%s" "${HARNESS_TEST_SECRET_TOKEN:-MISSING}" "${HARNESS_BASE_FLAG:-MISSING}" "${CUSTOM_VAR:-MISSING}"',
            env: { CUSTOM_VAR: "input-ok" },
          },
          makeContext(workspaceDir),
        )) as { exitCode: number; stdout: string };

        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe("MISSING|base-ok|input-ok");
      } finally {
        if (prev === undefined) {
          delete process.env[secretKey];
        } else {
          process.env[secretKey] = prev;
        }
      }
    });
  });

  describe("edge cases & StreamingToolExecutor integration", () => {
    test("hashline_edit handles range replace, delete, insert_before, CRLF, and overlap rejection", async () => {
      const crlfPath = join(workspaceDir, "crlf.txt");
      await writeFile(crlfPath, "one\r\ntwo\r\nthree\r\nfour", "utf8");

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readTool = registry.get("read")!;
      const editTool = registry.get("hashline_edit")!;
      const ctx = makeContext(workspaceDir);

      const initial = (await readTool.execute({ path: "crlf.txt" }, ctx)) as {
        lines: Array<{ line: number; hash: string; text: string }>;
      };

      // Overlapping range should reject without modifying disk
      await expect(
        editTool.execute(
          {
            path: "crlf.txt",
            edits: [
              {
                line: 1,
                hash: initial.lines[0]!.hash,
                endLine: 3,
                endHash: initial.lines[2]!.hash,
                newContent: "merged",
              },
              {
                line: 2,
                hash: initial.lines[1]!.hash,
                newContent: "conflict",
              },
            ],
          },
          ctx,
        ),
      ).rejects.toThrow(/overlapping/i);
      expect(await readFile(crlfPath, "utf8")).toBe(
        "one\r\ntwo\r\nthree\r\nfour",
      );

      // Range replace + insert_before + delete preserving CRLF and no trailing newline
      await editTool.execute(
        {
          path: "crlf.txt",
          edits: [
            {
              line: 1,
              hash: initial.lines[0]!.hash,
              operation: "insert_before",
              newContent: "zero",
            },
            {
              anchor: `L2:${initial.lines[1]!.hash}`,
              endAnchor: `L3:${initial.lines[2]!.hash}`,
              newContent: "two-and-three",
            },
            {
              line: 4,
              hash: initial.lines[3]!.hash,
              operation: "delete",
            },
          ],
        },
        ctx,
      );
      expect(await readFile(crlfPath, "utf8")).toBe(
        "zero\r\none\r\ntwo-and-three",
      );
    });

    test("ResultOffloader + read_tool_result preserves multi-byte UTF-8 across slice boundaries", async () => {
      const payload = "🚀αβγ日本語".repeat(40);
      const handle = await resultOffloader.maybeOffload("utf8-call", payload);
      expect(isOffloadedResultHandle(handle)).toBe(true);

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readResultTool = registry.get("read_tool_result")!;
      const ctx = makeContext(workspaceDir);

      let offset = 0;
      let reassembled = "";
      while (true) {
        const slice = (await readResultTool.execute(
          { toolCallId: "utf8-call", offset, limit: 17 },
          ctx,
        )) as { content: string; hasMore: boolean; nextOffset: number };
        reassembled += slice.content;
        if (!slice.hasMore) break;
        offset = slice.nextOffset;
      }
      expect(reassembled).toBe(payload);
    });

    test("StreamingToolExecutor sequences read -> hashline_edit -> read cleanly", async () => {
      const target = join(workspaceDir, "seq.txt");
      await writeFile(target, "v1\n", "utf8");

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readTool = registry.get("read")!;
      const ctx = makeContext(workspaceDir);
      const firstRead = (await readTool.execute({ path: "seq.txt" }, ctx)) as {
        lines: Array<{ hash: string }>;
      };

      const executor = new StreamingToolExecutor({
        sessionId: "sess-1",
        turnId: "turn-1",
        workspaceDir,
        registry,
        permissionCeiling: "allow",
        requestInteractiveApproval: async () => ({ decision: "allow" }),
      });

      executor.push({
        toolCallId: "c1",
        toolName: "glob",
        args: { pattern: "*.txt" },
      });
      executor.push({
        toolCallId: "c2",
        toolName: "hashline_edit",
        args: {
          path: "seq.txt",
          edits: [
            { line: 1, hash: firstRead.lines[0]!.hash, newContent: "v2" },
          ],
        },
      });
      executor.push({
        toolCallId: "c3",
        toolName: "read",
        args: { path: "seq.txt" },
      });

      const results = await executor.flushOrderedResults();
      expect(results.every((r) => r.ok)).toBe(true);
      expect(
        (results[2]!.output as { lines: Array<{ text: string }> }).lines[0]!
          .text,
      ).toBe("v2");
    });

    test("StreamingToolExecutor accepts null optional parameters emitted by local OpenAI-compatible models", async () => {
      await writeFile(join(workspaceDir, "nullargs.txt"), "alpha\nbeta\n", "utf8");
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);

      const executor = new StreamingToolExecutor({
        sessionId: "s-null",
        turnId: "t-null",
        workspaceDir,
        registry,
        permissionCeiling: "allow",
        requestInteractiveApproval: async () => ({ decision: "allow" }),
      });

      executor.push({
        toolCallId: "n1",
        toolName: "read",
        args: { path: "nullargs.txt", offset: null, limit: null, includeHashes: null },
      });
      executor.push({
        toolCallId: "n2",
        toolName: "bash",
        args: { command: "echo null-args-ok", cwd: null, timeoutMs: null, env: null },
      });
      executor.push({
        toolCallId: "n2b",
        toolName: "bash",
        args: {
          command: "echo stringified-ok",
          cwd: "null",
          timeoutMs: "5000",
          env: "{\"TEST_VAR\":\"1\"}",
        },
      });
      executor.push({
        toolCallId: "n3",
        toolName: "read",
        args: { path: null, offset: 1 },
      });

      const results = await executor.flushOrderedResults();
      expect(results[0]!.ok).toBe(true);
      expect((results[1]!.output as { stdout: string }).stdout.trim()).toBe("null-args-ok");
      expect(results[1]!.ok).toBe(true);
      expect((results[2]!.output as { stdout: string }).stdout.trim()).toBe("stringified-ok");
      expect(results[2]!.ok).toBe(true);
      expect(results[3]!.ok).toBe(false);
      expect(results[3]!.error).toContain("Invalid arguments");
    });

    test("safeParseToolInput drops optional 0 or empty-string placeholders while preserving required field errors", () => {
      const globRes = safeParseToolInput(globInputSchema, {
        pattern: "**/*.ts",
        cwd: "",
        dot: false,
        maxResults: 0,
      });
      expect(globRes.success).toBe(true);
      if (globRes.success) {
        expect(globRes.data.maxResults).toBeUndefined();
      }

      const readRes = safeParseToolInput(readInputSchema, {
        path: "package.json",
        offset: 0,
        limit: 0,
      });
      expect(readRes.success).toBe(true);
      if (readRes.success) {
        expect(readRes.data.offset).toBeUndefined();
        expect(readRes.data.limit).toBeUndefined();
      }

      const bashRes = safeParseToolInput(bashInputSchema, {
        command: "ls",
        timeoutMs: 0,
        cwd: "",
      });
      expect(bashRes.success).toBe(true);
      if (bashRes.success) {
        expect(bashRes.data.timeoutMs).toBeUndefined();
      }

      const invalidGlob = safeParseToolInput(globInputSchema, {
        pattern: "",
      });
      expect(invalidGlob.success).toBe(false);

      const invalidBash = safeParseToolInput(bashInputSchema, {
        command: "",
      });
      expect(invalidBash.success).toBe(false);
    });

    test("glob falls back to subdirectories when onlyFiles yields zero matches", async () => {
      const registry = new ToolRegistry();
      for (const tool of createBuiltinTools()) {
        registry.register(tool);
      }
      const globTool = registry.get("glob")!;
      await mkdir(join(workspaceDir, "apps", "desktop", "src"), { recursive: true });
      await mkdir(join(workspaceDir, "apps", "web", "src"), { recursive: true });
      await writeFile(join(workspaceDir, "apps", "desktop", "src", "index.ts"), "export {};\n");
      await writeFile(join(workspaceDir, "apps", "web", "src", "index.ts"), "export {};\n");
      await writeFile(join(workspaceDir, "note.txt"), "hello\n");

      const dirRes = (await globTool.execute(
        { pattern: "apps/*" },
        makeContext(workspaceDir),
      )) as { files: string[]; count: number };
      expect(dirRes.files).toEqual(["apps/desktop/", "apps/web/"]);
      expect(dirRes.count).toBe(2);

      const fileRes = (await globTool.execute(
        { pattern: "*.txt" },
        makeContext(workspaceDir),
      )) as { files: string[]; count: number };
      expect(fileRes.files).toEqual(["note.txt"]);
    });
  });
});
