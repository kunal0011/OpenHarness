import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EventBus, ModelRegistry, type HarnessEvent } from "@harness/core";
import { AppBridgeHost, MarketplaceManager } from "@harness/extensibility";
import { GatewayServer } from "@harness/gateway";
import { CheckpointManager, JsonlTree, SqliteStore } from "@harness/storage";
import { DaemonClient } from "../src/lib/daemon-client";
import {
  fetchTauriDaemonConnection,
  listenTauriDeepLinks,
  type TauriDeepLinkPayload,
} from "../src/lib/tauri-bridge";
import { Sidebar, groupSessionsByEnvironment } from "../src/components/Sidebar";
import { DiffViewer, applyHunkResolutions } from "../src/components/DiffViewer";
import {
  CanvasHost,
  buildCanvasSandboxCsp,
  buildCanvasSrcdoc,
  computeDehydratedCanvasIds,
} from "../src/components/CanvasHost";
import { TerminalPane } from "../src/components/TerminalPane";
import { ApprovalModal } from "../src/components/ApprovalModal";
import { RewindDrawer } from "../src/components/RewindDrawer";
import { App } from "../src/App";

describe("Desktop UI Components & DaemonClient", () => {
  const servers: GatewayServer[] = [];
  const stores: SqliteStore[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()?.stop();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test("DaemonClient connects live to GatewayServer (SSE + WS + sessions + turn + mode/model + checkpoints + diff + marketplace + permission + canvas.rpc)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-desktop-client-"));
    tempDirs.push(dir);
    const stateDir = join(dir, "state");
    const workspace = join(dir, "ws");
    const mktDir = join(dir, "mkt");
    const pluginDir = join(mktDir, "plugins", "desktop-kit");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(join(pluginDir, ".harness-plugin"), { recursive: true });

    writeFileSync(
      join(mktDir, "marketplace.json"),
      JSON.stringify({
        name: "desktop-mkt",
        plugins: [
          {
            name: "desktop-kit",
            source: "./plugins/desktop-kit",
            description: "Desktop helper",
            version: "1.0.0",
          },
        ],
      }),
    );
    writeFileSync(
      join(pluginDir, ".harness-plugin", "plugin.json"),
      JSON.stringify({
        name: "desktop-kit",
        version: "1.0.0",
        description: "Desktop helper",
      }),
    );

    const store = new SqliteStore(join(stateDir, "state.db"));
    stores.push(store);
    const eventBus = new EventBus();
    const tree = new JsonlTree(join(stateDir, "sess-desk.jsonl"));
    const entry1 = tree.appendEntry(null, {
      type: "message",
      role: "user",
      message: { role: "user", content: "first" },
    });
    const entry2 = tree.appendEntry(entry1.id, {
      type: "message",
      role: "assistant",
      message: { role: "assistant", content: "done" },
    });

    store.createSession({
      id: "sess-desk",
      title: "Desktop Session",
      channel: "web",
      workspaceDir: workspace,
      headEntryId: entry2.id,
    });

    const checkpointManager = new CheckpointManager({
      store,
      tree,
      eventBus,
      workspaceDir: workspace,
    });
    const cp1 = await checkpointManager.createCheckpoint({
      sessionId: "sess-desk",
      entryId: entry1.id,
      promptPreview: "first turn",
    });

    const marketplaceManager = new MarketplaceManager({
      stateDir,
      workspaceDir: workspace,
    });
    await marketplaceManager.addMarketplace(
      "desktop-mkt",
      { source: "directory", path: mktDir },
      "user",
    );

    const appBridgeHost = new AppBridgeHost({
      invokeServerTool: async (_srv, toolName, args) => ({
        toolName,
        args,
        ok: true,
      }),
      evaluateApproval: () => ({ decision: "allow" }),
    });
    appBridgeHost.mountCanvas({
      canvasId: "desk-canvas-1",
      serverName: "viz",
      sessionId: "sess-desk",
      entrypoint: "aux_pane",
      resourceUri: "ui://viz/panel",
    });

    const gateway = new GatewayServer({
      port: 0,
      eventBus,
      store,
      checkpointManager,
      marketplaceManager,
      appBridgeHost,
      onTurn: async (req) => {
        eventBus.emit({
          type: "turn.started",
          sessionId: req.sessionId,
          turnId: "turn-desk-1",
          channel: "web",
          timestamp: Date.now(),
        });
        eventBus.emit({
          type: "text.delta",
          sessionId: req.sessionId,
          turnId: "turn-desk-1",
          delta: `Echo:${req.input}`,
          timestamp: Date.now(),
        });
        eventBus.emit({
          type: "turn.completed",
          sessionId: req.sessionId,
          turnId: "turn-desk-1",
          timestamp: Date.now(),
        });
        return { text: `Echo:${req.input}` };
      },
    });
    servers.push(gateway);
    const { url } = await gateway.start();

    const receivedEvents: HarnessEvent[] = [];
    const client = new DaemonClient({ baseUrl: url });
    client.onEvent((ev) => receivedEvents.push(ev));

    try {
      await client.connect("sess-desk");

      // Sessions list + create
      const sessions = await client.listSessions();
      expect(sessions.some((s) => s.id === "sess-desk")).toBe(true);
      const created = await client.createSession({
        title: "Worktree Run",
        workspaceDir: workspace,
        metadata: { environment: "worktree" },
      });
      expect(created.title).toBe("Worktree Run");

      // Turn submission + SSE streaming
      await client.submitTurn("sess-desk", "hello desktop");
      await Bun.sleep(50);
      expect(
        receivedEvents.some(
          (e) => e.type === "text.delta" && e.delta === "Echo:hello desktop",
        ),
      ).toBe(true);

      // Mode & Model set
      const modeRes = await client.setMode("sess-desk", "classifier_auto");
      expect(modeRes.mode).toBe("classifier_auto");
      const modelRes = await client.setModel("sess-desk", "claude-sonnet-4-6");
      expect(modelRes.modelId).toBe("claude-sonnet-4-6");

      // Checkpoints list & rewind
      const cpList = await client.listCheckpoints("sess-desk");
      expect(cpList.some((c) => c.id === cp1.id)).toBe(true);
      const rewindRes = await client.rewindCheckpoint(
        "sess-desk",
        cp1.id,
        "conversation",
      );
      expect(rewindRes.ok).toBe(true);

      // Diff hunk resolve over WS
      await client.resolveDiffHunk({
        sessionId: "sess-desk",
        path: "src/app.ts",
        hunkId: "hunk-0",
        resolution: "accepted",
        comment: "Looks clean",
      });
      await Bun.sleep(40);
      expect(
        receivedEvents.some(
          (e) =>
            e.type === "diff.hunk_resolved" &&
            e.path === "src/app.ts" &&
            e.hunkId === "hunk-0" &&
            e.comment === "Looks clean",
        ),
      ).toBe(true);

      // Marketplace install
      const installRes = await client.installPlugin({
        id: "desktop-kit@desktop-mkt",
        scope: "project",
        projectPath: workspace,
      });
      expect(installRes.ok).toBe(true);

      // Interactive permission response
      const permPromise = gateway.requestPermission({
        requestId: "perm-desk-1",
        sessionId: "sess-desk",
        turnId: "turn-desk-1",
        toolName: "bash",
        args: { command: "pwd" },
        timeoutMs: 2000,
      });
      await Bun.sleep(30);
      await client.respondPermission("perm-desk-1", "allow");
      expect(await permPromise).toBe("allow");

      // Canvas RPC forwarding
      const canvasResp = await client.sendCanvasRpc("desk-canvas-1", {
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: { name: "get_data", arguments: { limit: 5 } },
      });
      expect(canvasResp).toEqual({
        jsonrpc: "2.0",
        id: 77,
        result: { toolName: "get_data", args: { limit: 5 }, ok: true },
      });
    } finally {
      client.disconnect();
    }
  });

  test("Sidebar groups sessions into Local, Worktree, and Cloud Space and renders subagent inbox + New Session", () => {
    const sessions = [
      {
        id: "s-local",
        title: "Main Local",
        channel: "web",
        workspaceDir: "/repo",
        headEntryId: null,
        createdAt: 1,
        updatedAt: 3,
        metadata: { environment: "local" },
      },
      {
        id: "s-wt",
        title: "Feature Branch",
        channel: "cli",
        workspaceDir: "/repo/.worktrees/feat",
        headEntryId: null,
        createdAt: 2,
        updatedAt: 4,
        metadata: { worktree: true },
      },
      {
        id: "s-cloud",
        title: "Cloud Runner",
        channel: "web",
        workspaceDir: null,
        headEntryId: null,
        createdAt: 3,
        updatedAt: 5,
        metadata: { environment: "cloud", remoteUrl: "https://cloud.harness.dev" },
      },
    ];

    const groups = groupSessionsByEnvironment(sessions);
    expect(groups.local.map((s) => s.id)).toEqual(["s-local"]);
    expect(groups.worktree.map((s) => s.id)).toEqual(["s-wt"]);
    expect(groups.cloud.map((s) => s.id)).toEqual(["s-cloud"]);

    const html = renderToStaticMarkup(
      React.createElement(Sidebar, {
        sessions,
        activeSessionId: "s-local",
        subagentItems: [
          {
            childSessionId: "sub-1",
            role: "Code Reviewer",
            status: "completed",
            summary: "No blockers found",
          },
        ],
        onSelectSession: () => {},
        onNewSession: () => {},
      }),
    );

    expect(html).toContain("Local");
    expect(html).toContain("Worktree");
    expect(html).toContain("Cloud Space");
    expect(html).toContain("Main Local");
    expect(html).toContain("Feature Branch");
    expect(html).toContain("Cloud Runner");
    expect(html).toContain("Code Reviewer");
    expect(html).toContain("New Session");
  });

  test("DiffViewer renders @pierre/diffs, split/unified controls, per-hunk Accept/Reject/Comment, applyHunkResolutions preview, and Editor toggle", () => {
    const before = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
    const hunks = [
      {
        id: "hunk-0",
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        header: "@@ -1,1 +1,1 @@",
        lines: ["-const a = 1;", "+const a = 10;"],
        status: "accepted" as const,
      },
      {
        id: "hunk-1",
        oldStart: 3,
        oldLines: 1,
        newStart: 3,
        newLines: 1,
        header: "@@ -3,1 +3,1 @@",
        lines: ["-const c = 3;", "+const c = 30;"],
        status: "rejected" as const,
      },
    ];

    const preview = applyHunkResolutions(before, hunks);
    expect(preview).toBe("const a = 10;\nconst b = 2;\nconst c = 3;\n");

    const diffHtml = renderToStaticMarkup(
      React.createElement(DiffViewer, {
        diffs: [
          {
            path: "src/math.ts",
            before,
            after: "const a = 10;\nconst b = 2;\nconst c = 30;\n",
            unifiedDiff: "",
            hunks,
          },
        ],
        viewMode: "split",
        editorOpen: false,
        onResolveHunk: () => {},
      }),
    );

    expect(diffHtml).toContain("diffs-container");
    expect(diffHtml).toContain("src/math.ts");
    expect(diffHtml).toContain("Split");
    expect(diffHtml).toContain("Unified");
    expect(diffHtml).toContain("Accept");
    expect(diffHtml).toContain("Reject");
    expect(diffHtml).toContain("Comment");
    expect(diffHtml).toContain("accepted");
    expect(diffHtml).toContain("rejected");

    const editorHtml = renderToStaticMarkup(
      React.createElement(DiffViewer, {
        diffs: [
          {
            path: "src/math.ts",
            before,
            after: "const a = 10;\nconst b = 2;\nconst c = 30;\n",
            unifiedDiff: "",
            hunks,
          },
        ],
        viewMode: "unified",
        editorOpen: true,
        onResolveHunk: () => {},
      }),
    );
    expect(editorHtml).toContain("<textarea");
    expect(editorHtml).toContain("const a = 10;");
  });

  test("CanvasHost enforces SEP-1865 sandbox=\"allow-scripts\" (no allow-same-origin), default-src 'none' CSP, sidecar://, agent-embed, lazy mount & dehydration", () => {
    const csp = buildCanvasSandboxCsp({
      resourceDomains: ["https://cdn.example.com", "evil.com; script-src 'unsafe-eval'"],
    });
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src https://cdn.example.com");
    expect(csp).not.toContain("unsafe-eval");

    const srcdoc = buildCanvasSrcdoc({
      canvasId: "c1",
      title: "Chart",
      resourceUri: "ui://viz/chart",
      html: "<div>Chart</div>",
    });
    expect(srcdoc).toContain("Content-Security-Policy");
    expect(srcdoc).toContain("default-src &#39;none&#39;");

    // Dehydration helper marks off-screen / inactive canvases dehydrated while keeping active mounted
    const dehydrated = computeDehydratedCanvasIds(
      ["c-mcp", "c-old-1", "c-old-2"],
      "c-mcp",
      new Set(["c-old-1"]),
    );
    expect(dehydrated.has("c-mcp")).toBe(false);
    expect(dehydrated.has("c-old-1")).toBe(false);
    expect(dehydrated.has("c-old-2")).toBe(true);

    const html = renderToStaticMarkup(
      React.createElement(CanvasHost, {
        surfaces: [
          {
            canvasId: "c-mcp",
            sessionId: "s1",
            kind: "mcp_app",
            entrypoint: "aux_pane",
            title: "Viz App",
            resourceUri: "ui://viz/chart",
            serverName: "viz",
            html: "<div>Live Chart</div>",
          },
          {
            canvasId: "c-sidecar",
            sessionId: "s1",
            kind: "sidecar",
            entrypoint: "aux_pane",
            title: "Structure Viewer",
            resourceUri: "sidecar://mol-viewer/protein/1CRN",
          },
          {
            canvasId: "c-genui",
            sessionId: "s1",
            kind: "generative_ui",
            entrypoint: "inline",
            title: "Interactive Widget",
            resourceUri: "ui://gen/widget",
            html: "<section>Widget</section>",
          },
          {
            canvasId: "c-dormant",
            sessionId: "s1",
            kind: "mcp_app",
            entrypoint: "aux_pane",
            title: "Dormant App",
            resourceUri: "ui://viz/dormant",
            html: "<div>Dormant</div>",
          },
        ],
        activeCanvasId: "c-mcp",
        visibleCanvasIds: ["c-mcp", "c-sidecar", "c-genui"],
      }),
    );

    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("default-src &amp;#39;none&amp;#39;");
    expect(html).toContain("sidecar://mol-viewer/protein/1CRN");
    expect(html).toContain("<agent-embed");
    expect(html).toContain("Dehydrated");
  });

  test("ApprovalModal, RewindDrawer, TerminalPane, and App render complete Workbench UI", () => {
    const modalHtml = renderToStaticMarkup(
      React.createElement(ApprovalModal, {
        permissionRequest: {
          requestId: "req-1",
          sessionId: "s1",
          turnId: "t1",
          toolName: "bash",
          args: { command: "rm -rf build" },
          reason: "Clean build output",
        },
        installConfirmation: {
          type: "plugin",
          id: "ops@acme",
          scope: "project",
          rawUri: "harness://install?type=plugin&id=ops@acme&scope=project",
        },
        onResolvePermission: () => {},
        onConfirmInstall: () => {},
        onCancelInstall: () => {},
      }),
    );

    expect(modalHtml).toContain("Allow once");
    expect(modalHtml).toContain("Allow session");
    expect(modalHtml).toContain("Deny");
    expect(modalHtml).toContain("ops@acme");
    expect(modalHtml).toContain("harness://install");

    const rewindHtml = renderToStaticMarkup(
      React.createElement(RewindDrawer, {
        checkpoints: [
          {
            id: "cp-1",
            sessionId: "s1",
            entryId: "e-1",
            parentCheckpointId: null,
            preTurnCommitHash: "abc1234",
            postTurnCommitHash: "def5678",
            filesChanged: ["src/app.ts"],
            promptPreview: "Refactor router",
            createdAt: 1700000000000,
          },
        ],
        scope: "both",
        canRedo: true,
        onScopeChange: () => {},
        onRewind: () => {},
        onRedo: () => {},
        onFork: () => {},
      }),
    );

    expect(rewindHtml).toContain("both");
    expect(rewindHtml).toContain("conversation");
    expect(rewindHtml).toContain("workspace");
    expect(rewindHtml).toContain("Refactor router");
    expect(rewindHtml).toContain("Rewind");
    expect(rewindHtml).toContain("Redo");
    expect(rewindHtml).toContain("Fork");

    const termHtml = renderToStaticMarkup(
      React.createElement(TerminalPane, {
        entries: [
          {
            id: "log-1",
            toolName: "bash",
            status: "completed",
            output: "tests passed",
            timestamp: 1700000000000,
          },
        ],
      }),
    );
    expect(termHtml).toContain("bash");
    expect(termHtml).toContain("tests passed");

    const appHtml = renderToStaticMarkup(React.createElement(App, {}));
    expect(appHtml).toContain("Harness");
    expect(appHtml).toContain("Diffs");
    expect(appHtml).toContain("Canvas");
    expect(appHtml).toContain("Terminal");
    expect(appHtml).toContain("Checkpoints");
  });

  test("DaemonClient authenticates with daemonToken on HTTP + SSE + WS and tauri-bridge reads IPC + deep links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-desktop-auth-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "state.db"));
    stores.push(store);

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      store,
      daemonToken: "desktop-boot-token-xyz",
      corsAllowedOrigins: ["tauri://localhost"],
    });
    servers.push(gw);
    const info = await gw.start();

    const unauthClient = new DaemonClient({ baseUrl: info.url });
    await expect(unauthClient.connect("sess-auth")).rejects.toThrow();

    const authedClient = new DaemonClient({
      baseUrl: info.url,
      token: "desktop-boot-token-xyz",
    });
    await authedClient.connect("sess-auth");
    expect(authedClient.getConnectionState()).toBe("connected");
    const sessions = await authedClient.listSessions();
    expect(Array.isArray(sessions)).toBe(true);
    authedClient.disconnect();

    const tauriConn = await fetchTauriDaemonConnection({
      __TAURI_INTERNALS__: {
        invoke: async (cmd) => {
          expect(cmd).toBe("get_daemon_connection");
          return {
            url: info.url,
            ws_url: info.url.replace("http://", "ws://") + "/ws",
            token: "desktop-boot-token-xyz",
            managed: true,
          };
        },
      },
    });
    expect(tauriConn?.token).toBe("desktop-boot-token-xyz");
    expect(tauriConn?.managed).toBe(true);

    const missingConn = await fetchTauriDaemonConnection({});
    expect(missingConn).toBeNull();

    const received: TauriDeepLinkPayload[] = [];
    let emitMock: ((ev: { payload: TauriDeepLinkPayload }) => void) | undefined;
    const unlisten = listenTauriDeepLinks(
      (payload) => received.push(payload),
      {
        __TAURI__: {
          event: {
            listen: async (_event, handler) => {
              emitMock = handler as (ev: { payload: TauriDeepLinkPayload }) => void;
              return () => {};
            },
          },
        },
      },
    );
    await Bun.sleep(5);
    emitMock?.({
      payload: {
        intent: "install",
        kind: "plugin",
        id: "demo@acme",
        scope: "user",
      },
    });
    unlisten();
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      intent: "install",
      kind: "plugin",
      id: "demo@acme",
      scope: "user",
    });
  });

  test("DaemonClient.getModelState and getModeState hydrate discovered Ollama models and mode from GatewayServer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-desktop-ollama-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "state.db"));
    stores.push(store);
    const modelRegistry = new ModelRegistry();
    modelRegistry.registerModel({
      id: "ollama/gemma4:31b-cloud",
      provider: "openai-compatible",
      modelName: "gemma4:31b-cloud",
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsReasoning: false,
      supportsVision: false,
      supportsPromptCaching: false,
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    });

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      store,
      modelRegistry,
      agentEngine: {
        runTurn: async () => {
          throw new Error("unused");
        },
        getApprovalMode: () => "agent_auto",
        getModelId: () => "ollama/gemma4:31b-cloud",
      },
    });
    servers.push(gw);
    const info = await gw.start();

    const client = new DaemonClient({ baseUrl: info.url });
    const [modeState, modelState] = await Promise.all([
      client.getModeState(),
      client.getModelState(),
    ]);
    expect(modeState.mode).toBe("agent_auto");
    expect(modelState.modelId).toBe("ollama/gemma4:31b-cloud");
    expect(modelState.models.some((m) => m.id === "ollama/gemma4:31b-cloud")).toBe(
      true,
    );
  });
});
