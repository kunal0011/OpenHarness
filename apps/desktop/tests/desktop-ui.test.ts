import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EventBus, ModelRegistry, type HarnessEvent } from "@harness/core";
import { AppBridgeHost, MarketplaceManager } from "@harness/extensibility";
import { GatewayServer } from "@harness/gateway";
import { CheckpointManager, JsonlTree, SqliteStore } from "@harness/storage";
import { DaemonClient } from "../src/lib/daemon-client";
import {
  fetchDesktopDaemonConnection,
  listenDesktopDeepLinks,
  listenDesktopMenuCommands,
} from "../src/lib/desktop-bridge";
import {
  findAvailablePort,
  mergeLoopbackNoProxy,
  parseHarnessDeepLink,
} from "../electron/daemon-supervisor";
import { Sidebar, groupSessionsByEnvironment } from "../src/components/Sidebar";
import { DiffViewer, applyHunkResolutions } from "../src/components/DiffViewer";
import {
  CanvasHost,
  buildCanvasSandboxCsp,
  buildCanvasSrcdoc,
  computeDehydratedCanvasIds,
} from "../src/components/CanvasHost";
import { ApprovalModal } from "../src/components/ApprovalModal";
import { RewindDrawer } from "../src/components/RewindDrawer";
import { TitleBar } from "../src/components/TitleBar";
import { HarnessLogo } from "../src/components/HarnessLogo";
import { FileExplorer } from "../src/components/FileExplorer";
import { GitPanel } from "../src/components/GitPanel";
import { MonacoCodeEditor } from "../src/components/MonacoCodeEditor";
import { XtermTerminal } from "../src/components/XtermTerminal";
import { AgentChatPane } from "../src/components/AgentChatPane";
import { ConversationTurnRail } from "../src/components/ConversationTurnRail";
import {
  ALL_WORKING_VERBS,
  WORKING_VERBS_BY_ACTION,
  pickWorkingVerb,
} from "../src/lib/working-verbs";
import { MarketplaceView } from "../src/components/MarketplaceView";
import { SpacesView } from "../src/components/SpacesView";
import { AutomationsView } from "../src/components/AutomationsView";
import { SettingsView } from "../src/components/SettingsView";
import { CommandPalette } from "../src/components/CommandPalette";
import { StatusBar } from "../src/components/StatusBar";
import { PopoverMenu } from "../src/components/PopoverMenu";
import { RightCodePane } from "../src/components/RightCodePane";
import {
  ToolActivityGroup,
  formatToolArgsSummary,
  groupToolCallsForDisplay,
} from "../src/components/ToolActivityGroup";
import { PlanProgressCard } from "../src/components/PlanProgressCard";
import { WorkingSetBar } from "../src/components/WorkingSetBar";
import { SmartComposer } from "../src/components/SmartComposer";
import { AgentInboxView } from "../src/components/AgentInboxView";
import { BrowserPreviewPane } from "../src/components/BrowserPreviewPane";
import {
  ACCENT_PALETTES,
  DEFAULT_WORKBENCH_SETTINGS,
  loadWorkbenchSettings,
  saveWorkbenchSettings,
} from "../src/lib/settings-store";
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
        title: "Local Run",
        workspaceDir: workspace,
        metadata: { environment: "local" },
      });
      expect(created.title).toBe("Local Run");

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

    expect(html).toContain("Main Local");
    expect(html).toContain("Feature Branch");
    expect(html).toContain("Cloud Runner");
    expect(html).toContain("New Conversation");
    expect(html).toContain("Automations");
    expect(html).toContain("Plugins");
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

  test("ApprovalModal, RewindDrawer, and App render complete Workbench UI", () => {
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

    const appHtml = renderToStaticMarkup(React.createElement(App, {}));
    expect(appHtml).toContain("What should we build in");
    expect(appHtml).toContain("Terminal");
    expect(appHtml).toContain("Overview");
    expect(appHtml).toContain("Thread actions");

    const titleBarHtml = renderToStaticMarkup(
      React.createElement(TitleBar, {
        isMac: true,
        workspaceDir: "/tmp/demo-ws",
        gitStatus: {
          isGitRepo: true,
          branch: "feat/workbench",
          ahead: 0,
          behind: 0,
          files: [{ path: "src/app.ts", status: "M", staged: false, unstaged: true }],
        },
        connectionState: "connected",
        daemonUrl: "http://127.0.0.1:18790",
        layoutPreset: "ide",
        sidebarVisible: true,
        bottomVisible: true,
        inspectorVisible: true,
        onPickWorkspace: () => {},
        onOpenCommandPalette: () => {},
        onSelectLayout: () => {},
        onToggleSidebar: () => {},
        onToggleBottom: () => {},
        onToggleInspector: () => {},
      }),
    );
    expect(titleBarHtml).toContain("demo-ws");
    expect(titleBarHtml).toContain("feat/workbench");

    const chatHtml = renderToStaticMarkup(
      React.createElement(AgentChatPane, {
        messages: [
          {
            id: "m1",
            role: "assistant",
            text: "### Fixed\n```ts\nconst ok = true;\n```",
            thinking: "Checked line 10",
            toolCalls: [
              {
                id: "tc1",
                toolName: "read",
                argsPreview: '{"path":"src/index.ts"}',
                status: "completed",
                durationMs: 14,
              },
            ],
          },
        ],
        promptDraft: "",
        attachedFiles: ["src/index.ts"],
        workspaceDir: "/tmp/demo-ws",
        mode: "agent_auto",
        approvalModes: ["manual", "agent_auto", "classifier_auto", "full_auto"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        queueMode: "followUp",
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onRemoveAttachment: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
        onQueueModeChange: () => {},
        onNewThread: () => {},
      }),
    );
    expect(chatHtml).toContain("Llama3.2:3b");
    expect(chatHtml).toContain("Thought for");

    const explorerHtml = renderToStaticMarkup(
      React.createElement(FileExplorer, {
        workspaceDir: "/tmp/demo-ws",
        nodes: [{ name: "src", path: "src", type: "dir", children: [{ name: "app.ts", path: "src/app.ts", type: "file" }] }],
        gitFiles: [{ path: "src/app.ts", status: "M", staged: false, unstaged: true }],
        onRefresh: () => {},
        onOpenFolder: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(explorerHtml).toContain("app.ts");

    const gitHtml = renderToStaticMarkup(
      React.createElement(GitPanel, {
        gitStatus: {
          isGitRepo: true,
          branch: "main",
          ahead: 0,
          behind: 0,
          files: [{ path: "src/app.ts", status: "M", staged: false, unstaged: true }],
        },
        onRefresh: () => {},
        onInspectDiff: () => {},
        onOpenFile: () => {},
      }),
    );
    expect(gitHtml).toContain("src/app.ts");

    const monacoHtml = renderToStaticMarkup(
      React.createElement(MonacoCodeEditor, {
        tabs: [
          {
            path: "src/app.ts",
            name: "app.ts",
            content: "export const x = 1;",
            savedContent: "export const x = 1;",
            language: "typescript",
            binary: false,
            dirty: false,
          },
        ],
        activePath: "src/app.ts",
        onSelectTab: () => {},
        onCloseTab: () => {},
        onChangeContent: () => {},
        onSaveFile: () => {},
      }),
    );
    expect(monacoHtml).toContain("app.ts");

    const xtermHtml = renderToStaticMarkup(
      React.createElement(XtermTerminal, {
        activeTab: "pty",
        getPtyWsUrl: () => "ws://127.0.0.1:18790/ws/pty",
        toolEntries: [],
        daemonLogs: [],
        onChangeTab: () => {},
      }),
    );
    expect(xtermHtml).toContain("Terminal");

    const statusHtml = renderToStaticMarkup(
      React.createElement(StatusBar, {
        connectionState: "connected",
        gitStatus: { isGitRepo: true, branch: "main", ahead: 0, behind: 0, files: [] },
        modelId: "ollama/llama3.2:3b",
        mode: "manual",
        onToggleTerminal: () => {},
        onOpenPalette: () => {},
      }),
    );
    expect(statusHtml).toContain("Terminal");

    const mktHtml = renderToStaticMarkup(
      React.createElement(MarketplaceView, {
        catalog: [{ pluginId: "kit@acme", marketplace: "acme", installed: false, entry: { name: "kit", description: "Kit" } }],
        registries: [{ name: "acme", source: { source: "directory", path: "/tmp" }, scope: "user", pluginCount: 1 }],
        agents: [{ id: "a1", name: "Reviewer" }],
        skills: [{ name: "skill-1", description: "Skill desc", filePath: "/tmp/SKILL.md" }],
        onRefresh: () => {},
        onInstallPlugin: () => {},
        onRemovePlugin: () => {},
        onAddRegistry: () => {},
      }),
    );
    expect(mktHtml).toContain("kit");

    const spacesHtml = renderToStaticMarkup(
      React.createElement(SpacesView, {
        spaces: [{ spaceId: "sp-1", name: "Room Alpha", ownerId: "u1" }],
        onRefresh: () => {},
        onCreateSpace: () => {},
        onDeleteSpace: () => {},
        onSelectSpaceSession: () => {},
      }),
    );
    expect(spacesHtml).toContain("Room Alpha");

    const autoHtml = renderToStaticMarkup(
      React.createElement(AutomationsView, {
        jobs: [{ id: "j1", name: "Nightly", schedule: "0 2 * * *", prompt: "Audit" }],
        onRefresh: () => {},
        onCreateJob: () => {},
        onRunJob: () => {},
        onDeleteJob: () => {},
      }),
    );
    expect(autoHtml).toContain("Nightly");

    const settingsAppearanceHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "appearance",
        workspaceDir: "/tmp/demo-ws",
        daemonUrl: "http://127.0.0.1:18790",
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual", "agent_auto", "classifier_auto", "full_auto"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [{ name: "github", tools: [{ name: "get_pr" }] }],
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(settingsAppearanceHtml).toContain("Midnight");
    expect(settingsAppearanceHtml).toContain("Daylight");
    expect(settingsAppearanceHtml).toContain("Interface Density");

    const settingsGeneralHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "general",
        workspaceDir: "/tmp/demo-ws",
        daemonUrl: "http://127.0.0.1:18790",
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual", "agent_auto"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [],
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(settingsGeneralHtml).toContain("Active Workspace Folder");
    expect(settingsGeneralHtml).toContain("Default Workbench Layout");

    const settingsDaemonHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "daemon",
        workspaceDir: "/tmp/demo-ws",
        daemonUrl: "http://127.0.0.1:18790",
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual", "agent_auto"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [],
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(settingsDaemonHtml).toContain("Managed Local");

    const appSettingsHtml = renderToStaticMarkup(
      React.createElement(App, { initialView: "settings" }),
    );
    expect(appSettingsHtml).toContain("Workbench Settings Center");
    expect(appSettingsHtml).toContain("Appearance");

    // Persistence store clamping + safe fallback tests
    const memStore = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        memStore.set(k, v);
      },
    };
    saveWorkbenchSettings(
      {
        ...DEFAULT_WORKBENCH_SETTINGS,
        theme: "daylight",
        accent: "emerald",
        density: "compact",
        editorTabSize: 4,
      },
      fakeStorage,
    );
    const loaded = loadWorkbenchSettings(fakeStorage);
    expect(loaded.theme).toBe("daylight");
    expect(loaded.accent).toBe("emerald");
    expect(loaded.density).toBe("compact");
    expect(loaded.editorTabSize).toBe(4);

    // Out-of-bounds values clamp cleanly and invalid JSON falls back
    memStore.set(
      "harness.desktop.settings.v1",
      JSON.stringify({ editorFontSize: 99, uiFontSize: 2, theme: "bogus" }),
    );
    const clamped = loadWorkbenchSettings(fakeStorage);
    expect(clamped.editorFontSize).toBe(18);
    expect(clamped.uiFontSize).toBe(12);
    expect(clamped.theme).toBe("daylight");

    const cmdHtml = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: true,
        files: [{ name: "src", path: "src", type: "dir", children: [{ name: "app.ts", path: "src/app.ts", type: "file" }] }],
        sessions: [{ id: "s1", title: "Main", channel: "web", workspaceDir: null, headEntryId: null, createdAt: 0, updatedAt: 0, metadata: null }],
        models: ["ollama/llama3.2:3b"],
        approvalModes: ["manual", "full_auto"],
        onClose: () => {},
        onNewThread: () => {},
        onPickWorkspace: () => {},
        onToggleSidebar: () => {},
        onToggleBottom: () => {},
        onToggleInspector: () => {},
        onSelectLayout: () => {},
        onSelectView: () => {},
        onSelectSession: () => {},
        onOpenFile: () => {},
        onSelectModel: () => {},
        onSelectMode: () => {},
      }),
    );
    expect(cmdHtml).toContain("Workspace Files");
  });

  test("DaemonClient authenticates with daemonToken and Electron desktop-bridge + supervisor helpers work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-desktop-auth-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "state.db"));
    stores.push(store);

    const gw = new GatewayServer({
      hostname: "127.0.0.1",
      port: 0,
      store,
      workspaceDir: dir,
      daemonToken: "desktop-boot-token-xyz",
      corsAllowedOrigins: ["null", "file://*"],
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
    const ptyWsUrl = authedClient.getPtyWsUrl(100, 32);
    expect(ptyWsUrl).toContain("/ws/pty?cols=100&rows=32");
    expect(ptyWsUrl).not.toContain("token=");
    expect(authedClient.getWsProtocols()).toEqual([
      "harness-v1",
      "bearer.desktop-boot-token-xyz",
    ]);

    await authedClient.writeFsFile("notes.md", "# Desktop Note\n");
    const readBack = await authedClient.readFsFile("notes.md");
    expect(readBack.content).toBe("# Desktop Note\n");
    expect(readBack.language).toBe("markdown");
    const tree = await authedClient.listFsTree(".", 2);
    expect(tree.some((n) => n.name === "notes.md")).toBe(true);

    authedClient.disconnect();

    const electronConn = await fetchDesktopDaemonConnection({
      getDaemonConnection: async () => ({
        daemonUrl: info.url,
        wsUrl: `${info.url.replace("http://", "ws://")}/ws`,
        daemonToken: "desktop-boot-token-xyz",
        workspaceDir: dir,
        managed: true,
        pid: 12345,
        status: "running",
      }),
    });
    expect(electronConn?.daemonToken).toBe("desktop-boot-token-xyz");
    expect(electronConn?.managed).toBe(true);
    expect(electronConn?.workspaceDir).toBe(dir);

    const missingConn = await fetchDesktopDaemonConnection(null);
    expect(missingConn).toBeNull();

    // Verify Electron deep link parser & security rejections
    const validDeepLink = parseHarnessDeepLink(
      "harness://install?type=plugin&id=demo@acme&scope=user",
    );
    expect(validDeepLink?.id).toBe("demo@acme");
    expect(validDeepLink?.type).toBe("plugin");
    expect(validDeepLink?.scope).toBe("user");
    expect(parseHarnessDeepLink("harness://install?type=plugin&id=../bad")).toBeNull();
    expect(parseHarnessDeepLink("harness://install?type=evil&id=foo")).toBeNull();

    // Verify DaemonSupervisor merges loopback hosts into NO_PROXY cleanly
    const supervisorNoProxy = mergeLoopbackNoProxy({ NO_PROXY: "internal.dev" });
    expect(supervisorNoProxy).toContain("internal.dev");
    expect(supervisorNoProxy).toContain("127.0.0.1");
    expect(supervisorNoProxy).toContain("localhost");

    // Verify findAvailablePort skips occupied port cleanly
    const occupiedServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("ok"),
    });
    try {
      const nextFree = await findAvailablePort(occupiedServer.port, "127.0.0.1");
      expect(nextFree).not.toBe(occupiedServer.port);
      expect(nextFree).toBeGreaterThan(0);
    } finally {
      occupiedServer.stop(true);
    }

    const receivedLinks: unknown[] = [];
    let deepLinkHandler: ((p: any) => void) | undefined;
    const unlistenDeep = listenDesktopDeepLinks(
      (payload) => receivedLinks.push(payload),
      {
        getDaemonConnection: async () => ({
          daemonUrl: info.url,
          daemonToken: "",
          workspaceDir: dir,
          managed: true,
        }),
        onDeepLink: (cb) => {
          deepLinkHandler = cb;
          return () => {};
        },
      },
    );
    deepLinkHandler?.({
      type: "plugin",
      id: "demo@acme",
      scope: "user",
      rawUri: "harness://install?type=plugin&id=demo@acme&scope=user",
    });
    unlistenDeep();
    expect(receivedLinks).toHaveLength(1);

    const cmds: string[] = [];
    let menuHandler: ((cmd: any) => void) | undefined;
    const unlistenMenu = listenDesktopMenuCommands(
      (cmd) => cmds.push(cmd),
      {
        getDaemonConnection: async () => ({
          daemonUrl: info.url,
          daemonToken: "",
          workspaceDir: dir,
          managed: true,
        }),
        onMenuCommand: (cb) => {
          menuHandler = cb;
          return () => {};
        },
      },
    );
    menuHandler?.("command-palette");
    unlistenMenu();
    expect(cmds).toEqual(["command-palette"]);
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

  test("SettingsView renders OS Keychain Secret Vault, global shortcut, notifications, and TitleBar renders Preview toggle", () => {
    const generalHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "general",
        workspaceDir: "/tmp/demo-ws",
        daemonUrl: "http://127.0.0.1:18790",
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual", "agent_auto"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [],
        globalShortcut: "CommandOrControl+Shift+H",
        onChangeGlobalShortcut: () => {},
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(generalHtml).toContain("Global Quick-Summon Hotkey");
    expect(generalHtml).toContain("Native OS Notifications");

    const modelsHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "models",
        workspaceDir: "/tmp/demo-ws",
        daemonUrl: "http://127.0.0.1:18790",
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual", "agent_auto"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [],
        keychainAvailable: true,
        providerSecrets: [
          {
            envVar: "ANTHROPIC_API_KEY",
            label: "Anthropic",
            configured: true,
            source: "keychain",
          },
          {
            envVar: "OPENAI_API_KEY",
            label: "OpenAI",
            configured: false,
            source: "none",
          },
        ],
        onSaveProviderSecret: () => {},
        onDeleteProviderSecret: () => {},
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(modelsHtml).toContain("OS Keychain Secret Vault");
    expect(modelsHtml).toContain("ANTHROPIC_API_KEY");
    expect(modelsHtml).toContain("OPENAI_API_KEY");

    const titleBarHtml = renderToStaticMarkup(
      React.createElement(TitleBar, {
        isMac: true,
        workspaceDir: "/tmp/demo-ws",
        gitStatus: {
          isGitRepo: true,
          branch: "main",
          ahead: 0,
          behind: 0,
          dirty: 0,
          files: [],
        },
        connectionState: "connected",
        daemonUrl: "http://127.0.0.1:18790",
        layoutPreset: "ide",
        sidebarVisible: true,
        bottomVisible: true,
        inspectorVisible: true,
        previewActive: true,
        onPickWorkspace: () => {},
        onOpenCommandPalette: () => {},
        onSelectLayout: () => {},
        onToggleSidebar: () => {},
        onToggleBottom: () => {},
        onToggleInspector: () => {},
        onTogglePreview: () => {},
      }),
    );
    expect(titleBarHtml).toContain("demo-ws");
    expect(titleBarHtml).not.toContain("Search or run a command");

    const paletteHtml = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: true,
        files: [],
        sessions: [],
        models: ["ollama/llama3.2:3b"],
        approvalModes: ["manual", "agent_auto"],
        onClose: () => {},
        onNewThread: () => {},
        onNewWindow: () => {},
        onPickWorkspace: () => {},
        onToggleSidebar: () => {},
        onToggleBottom: () => {},
        onToggleInspector: () => {},
        onTogglePreview: () => {},
        onSelectLayout: () => {},
        onSelectView: () => {},
        onSelectSession: () => {},
        onOpenFile: () => {},
        onSelectModel: () => {},
        onSelectMode: () => {},
      }),
    );
    expect(paletteHtml).toContain("New Workspace Window");
    expect(paletteHtml).toContain("Toggle Live App Browser Preview");
  });

  test("Flagship UI components: PopoverMenu, Multi-Project Sidebar, Progress Dots, RightCodePane, ToolActivityGroup, PlanProgressCard, WorkingSetBar, SmartComposer, and AgentInboxView", () => {
    const popoverHtml = renderToStaticMarkup(
      React.createElement(PopoverMenu, {
        value: "anthropic/claude-sonnet-4-6",
        items: [
          { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4.6", badge: "200k" },
          { id: "ollama/llama3.2:3b", label: "Llama 3.2 3B", badge: "Local" },
        ],
        searchable: true,
        onSelect: () => {},
      }),
    );
    expect(popoverHtml).toContain("Claude Sonnet 4.6");

    const multiProjectSidebarHtml = renderToStaticMarkup(
      React.createElement(Sidebar, {
        sessions: [
          {
            id: "s-run",
            title: "Build UI",
            channel: "web",
            workspaceDir: "/tmp/proj-a",
            headEntryId: null,
            createdAt: 1,
            updatedAt: 2,
            metadata: { environment: "worktree", branchName: "harness/wt-ui" },
          },
          {
            id: "s-conv",
            title: "Standalone Chat",
            channel: "web",
            workspaceDir: "/tmp/proj-a",
            headEntryId: null,
            createdAt: 3,
            updatedAt: 4,
            metadata: { environment: "local", scope: "conversation" },
          },
        ],
        activeSessionId: "s-run",
        projects: [{ path: "/tmp/proj-a", name: "proj-a", addedAt: 1 }],
        activeWorkspaceDir: "/tmp/proj-a",
        sessionStates: { "s-run": "running" },
        sessionDiffCounts: { "s-run": { additions: 14, deletions: 3 } },
        inboxCount: 2,
        onSelectSession: () => {},
        onNewSession: () => {},
        onAddProject: () => {},
        onOpenInbox: () => {},
      }),
    );
    expect(multiProjectSidebarHtml).toContain("New Conversation");
    expect(multiProjectSidebarHtml).toContain("Automations");
    expect(multiProjectSidebarHtml).toContain("Plugins");
    expect(multiProjectSidebarHtml).toContain("Projects");
    expect(multiProjectSidebarHtml).toContain("Conversations");
    expect(multiProjectSidebarHtml).toContain("proj-a");
    expect(multiProjectSidebarHtml).toContain("project-group");
    expect(multiProjectSidebarHtml).toContain("project-row");
    expect(multiProjectSidebarHtml).toContain("project-new-btn");
    expect(multiProjectSidebarHtml).toContain("project-session-list");
    expect(multiProjectSidebarHtml).toContain("thread-row");
    expect(multiProjectSidebarHtml).toContain("Build UI");
    expect(multiProjectSidebarHtml).toContain("Standalone Chat");
    const [projectsSectionHtml, conversationsSectionHtml] =
      multiProjectSidebarHtml.split("sidebar-conversations-list");
    expect(projectsSectionHtml).toContain("Build UI");
    expect(projectsSectionHtml).not.toContain("Standalone Chat");
    expect(conversationsSectionHtml).toContain("Standalone Chat");
    expect(conversationsSectionHtml).not.toContain("Build UI");
    expect(multiProjectSidebarHtml).toContain("state-running");
    expect(multiProjectSidebarHtml).toContain("+14");
    expect(multiProjectSidebarHtml).not.toContain("chat-turn-rail");
    expect(multiProjectSidebarHtml).not.toContain("thread-dot-title");
    expect(multiProjectSidebarHtml).not.toContain("No active subagent runs");

    const logoAppHtml = renderToStaticMarkup(
      React.createElement(HarnessLogo, { size: 44, variant: "app" }),
    );
    expect(logoAppHtml).toContain("./braid-logo.png");
    const logoBadgeHtml = renderToStaticMarkup(
      React.createElement(HarnessLogo, { size: 16, variant: "badge" }),
    );
    expect(logoBadgeHtml).toContain("harness-logo-badge");

    const emptyTurnRailHtml = renderToStaticMarkup(
      React.createElement(ConversationTurnRail, {
        turns: [],
        activeTurnId: "",
        onSelectTurn: () => {},
      }),
    );
    expect(emptyTurnRailHtml).toBe("");

    const turnRailHtml = renderToStaticMarkup(
      React.createElement(ConversationTurnRail, {
        turns: [
          { id: "t-1", index: 0, prompt: "First question?", state: "idle" },
          { id: "t-2", index: 1, prompt: "Follow-up question?", state: "running" },
        ],
        minTurnsToShow: 2,
        activeTurnId: "t-2",
        onSelectTurn: () => {},
      }),
    );
    expect(turnRailHtml).toContain("chat-turn-rail");
    expect(turnRailHtml).toContain('aria-orientation="vertical"');
    expect(turnRailHtml).toContain("chat-turn-rail-dots");
    expect(turnRailHtml).toContain("Question 1: First question?");
    expect(turnRailHtml).toContain("Question 2: Follow-up question?");
    expect(turnRailHtml).toContain("thread-dot-btn is-idle");
    expect(turnRailHtml).toContain("thread-dot-btn is-running is-active");

    const collapsedRailHtml = renderToStaticMarkup(
      React.createElement(ConversationTurnRail, {
        turns: Array.from({ length: 7 }, (_, i) => ({
          id: `t-${i + 1}`,
          index: i,
          prompt: `Question ${i + 1}`,
          state: i === 6 ? ("running" as const) : ("idle" as const),
        })),
        activeTurnId: "t-7",
        onSelectTurn: () => {},
      }),
    );
    expect(collapsedRailHtml).toContain("turn-rail-group-btn");
    expect(collapsedRailHtml).toContain("turn-rail-group-line");
    expect(collapsedRailHtml).toContain("Turns 1–5 (5 prompts)");

    expect(ALL_WORKING_VERBS.length).toBeGreaterThanOrEqual(100);
    expect(WORKING_VERBS_BY_ACTION.exec).toContain("Cooking");
    const pickedVerb = pickWorkingVerb([], "turn-1", 0);
    expect(ALL_WORKING_VERBS).toContain(pickedVerb);

    const welcomeChatHtml = renderToStaticMarkup(
      React.createElement(AgentChatPane, {
        session: {
          id: "s-1",
          title: "New Conversation",
          channel: "web",
          workspaceDir: "/tmp/proj-a",
          headEntryId: null,
          createdAt: 1,
          updatedAt: 2,
          metadata: { environment: "local" },
        },
        messages: [],
        promptDraft: "",
        attachedFiles: [],
        workspaceDir: "/tmp/proj-a",
        mode: "manual",
        approvalModes: ["manual"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        queueMode: "followUp",
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onRemoveAttachment: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
        onQueueModeChange: () => {},
        onNewThread: () => {},
      }),
    );
    expect(welcomeChatHtml).toContain("welcome-center-shell");
    expect(welcomeChatHtml).not.toContain("chat-turn-rail");

    const activeChatRailHtml = renderToStaticMarkup(
      React.createElement(AgentChatPane, {
        session: {
          id: "s-1",
          title: "Follow-ups",
          channel: "web",
          workspaceDir: "/tmp/proj-a",
          headEntryId: null,
          createdAt: 1,
          updatedAt: 2,
          metadata: { environment: "local" },
        },
        messages: [
          { id: "u-1", role: "user", text: "Question one", timestamp: 1 },
          { id: "a-1", role: "assistant", text: "Answer one", timestamp: 2 },
          { id: "u-2", role: "user", text: "Question two", timestamp: 3 },
          { id: "a-2", role: "assistant", text: "Answer two", timestamp: 4 },
          { id: "u-3", role: "user", text: "Question three", timestamp: 5 },
          { id: "a-3", role: "assistant", text: "Answer three", timestamp: 6 },
          { id: "u-4", role: "user", text: "Question four", timestamp: 7 },
          { id: "a-4", role: "assistant", text: "Answer four", timestamp: 8 },
        ],
        promptDraft: "",
        attachedFiles: [],
        workspaceDir: "/tmp/proj-a",
        mode: "manual",
        approvalModes: ["manual"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        queueMode: "followUp",
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onRemoveAttachment: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
        onQueueModeChange: () => {},
        onNewThread: () => {},
      }),
    );
    expect(activeChatRailHtml).toContain("chat-messages-stage");
    expect(activeChatRailHtml).toContain("chat-turn-rail");
    expect(activeChatRailHtml).toContain("legacy-turn-1");
    expect(activeChatRailHtml).toContain("legacy-turn-4");

    const rightCodeHtml = renderToStaticMarkup(
      React.createElement(RightCodePane, {
        tree: [
          { name: "src", path: "src", type: "dir", children: [{ name: "App.tsx", path: "src/App.tsx", type: "file" }] },
        ],
        tabs: [
          {
            path: "src/App.tsx",
            name: "App.tsx",
            content: "export const App = () => null;",
            savedContent: "export const App = () => null;",
            language: "typescript",
            binary: false,
            dirty: false,
          },
        ],
        activePath: "src/App.tsx",
        onOpenFile: () => {},
        onSelectTab: () => {},
        onCloseTab: () => {},
        onChangeContent: () => {},
        onSaveFile: () => {},
      }),
    );
    expect(rightCodeHtml).toContain("Right-Side Project Source Code");
    expect(rightCodeHtml).toContain("src/App.tsx");

    const segments = groupToolCallsForDisplay([
      { id: "1", toolName: "read", argsPreview: '{"path":"a.ts"}', status: "completed", durationMs: 12 },
      { id: "2", toolName: "grep", argsPreview: '{"pattern":"foo"}', status: "completed", durationMs: 18 },
      { id: "3", toolName: "hashline_edit", argsPreview: '{"path":"a.ts"}', status: "completed", durationMs: 25 },
    ]);
    expect(segments.length).toBe(2);
    expect(segments[0]?.kind).toBe("read_group");
    expect(segments[1]?.kind).toBe("single");

    const toolGroupHtml = renderToStaticMarkup(
      React.createElement(ToolActivityGroup, {
        toolCalls: [
          { id: "1", toolName: "read", argsPreview: '{"path":"a.ts"}', status: "completed", durationMs: 12 },
          { id: "2", toolName: "grep", argsPreview: '{"pattern":"foo"}', status: "completed", durationMs: 18 },
          { id: "3", toolName: "hashline_edit", argsPreview: '{"path":"a.ts"}', status: "completed", durationMs: 25 },
        ],
        onOpenFilePath: () => {},
      }),
    );
    expect(toolGroupHtml).toContain("Explored");

    expect(formatToolArgsSummary("glob", '{"pattern":"*"}')).toBe("*");
    expect(formatToolArgsSummary("glob", "{}")).toBe("workspace files");
    expect(formatToolArgsSummary("glob", '{"pattern":"*.ts","cwd":"apps"}')).toBe(
      "*.ts in apps",
    );

    const failedGlobGroupHtml = renderToStaticMarkup(
      React.createElement(ToolActivityGroup, {
        toolCalls: [
          {
            id: "g-fail",
            toolName: "glob",
            argsPreview: "{}",
            status: "failed",
            output: "Invalid pattern",
            durationMs: 2,
          },
        ],
      }),
    );
    expect(failedGlobGroupHtml).toContain("Explored");
    expect(failedGlobGroupHtml).not.toContain(">{}<");

    const planHtml = renderToStaticMarkup(
      React.createElement(PlanProgressCard, {
        steps: [
          { title: "Audit gateway", status: "done" },
          { title: "Wire composer", status: "in_progress" },
        ],
        planMode: "plan",
        onApproveAndExecute: () => {},
      }),
    );
    expect(planHtml).toContain("Execution Plan");
    expect(planHtml).toContain("Approve &amp; Execute");

    const workingSetHtml = renderToStaticMarkup(
      React.createElement(WorkingSetBar, {
        diffs: [
          {
            path: "src/index.ts",
            before: "a\n",
            after: "a\nb\n",
            unifiedDiff: "@@",
            hunks: [{ id: "h1", oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, header: "@@", lines: ["+b"], status: "pending" }],
          },
        ],
        onReviewDiff: () => {},
        onOpenCode: () => {},
        onKeepAll: () => {},
        onUndoAll: () => {},
      }),
    );
    expect(workingSetHtml).toContain("1 file changed");
    expect(workingSetHtml).toContain("Keep All");
    expect(workingSetHtml).toContain("Undo All");

    const composerMentionHtml = renderToStaticMarkup(
      React.createElement(SmartComposer, {
        promptDraft: "Inspect @App",
        attachedFiles: [],
        files: [{ name: "App.tsx", path: "src/App.tsx", type: "file" }],
        isRunning: true,
        modelId: "anthropic/claude-sonnet-4-6",
        availableModels: ["anthropic/claude-sonnet-4-6"],
        mode: "manual",
        approvalModes: ["manual", "agent_auto"],
        effort: "high",
        planMode: "plan",
        queueMode: "steer",
        contextTelemetry: {
          inputTokens: 12000,
          outputTokens: 500,
          contextWindow: 200000,
          utilizationPct: 6,
          costUsd: 0.012,
        },
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onCancelTurn: () => {},
        onRemoveAttachment: () => {},
        onModelChange: () => {},
        onModeChange: () => {},
        onEffortChange: () => {},
        onPlanModeChange: () => {},
        onQueueModeChange: () => {},
        onCompactContext: () => {},
      }),
    );
    expect(composerMentionHtml).toContain("src/App.tsx");
    expect(composerMentionHtml).toContain("Stop");
    expect(composerMentionHtml).toContain("Steer now");
    expect(composerMentionHtml).not.toContain("6%");
    expect(composerMentionHtml).toContain('role="combobox"');
    expect(composerMentionHtml).toContain('aria-expanded="true"');
    expect(composerMentionHtml).toContain('aria-activedescendant="');
    expect(composerMentionHtml).toContain('class="composer-popover-header"');
    expect(composerMentionHtml).toContain('class="composer-popover-list" role="listbox"');
    expect(composerMentionHtml).toContain('tabindex="-1"');

    const composerSlashHtml = renderToStaticMarkup(
      React.createElement(SmartComposer, {
        promptDraft: "/comp",
        attachedFiles: [],
        modelId: "anthropic/claude-sonnet-4-6",
        availableModels: ["anthropic/claude-sonnet-4-6"],
        mode: "manual",
        approvalModes: ["manual"],
        queueMode: "followUp",
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onRemoveAttachment: () => {},
        onModelChange: () => {},
        onModeChange: () => {},
        onQueueModeChange: () => {},
      }),
    );
    expect(composerSlashHtml).toContain("/compact");
    expect(composerSlashHtml).toContain('role="combobox"');
    expect(composerSlashHtml).toContain('aria-expanded="true"');
    expect(composerSlashHtml).toContain('class="composer-popover-list" role="listbox"');
    expect(composerSlashHtml).toContain('class="composer-cmd-name"');
    expect(composerSlashHtml).toContain('class="composer-cmd-desc"');

    const inboxHtml = renderToStaticMarkup(
      React.createElement(AgentInboxView, {
        sessions: [
          {
            id: "s-wt",
            title: "Worktree Task",
            channel: "web",
            workspaceDir: "/tmp/wt",
            headEntryId: null,
            createdAt: 1,
            updatedAt: 2,
            metadata: { environment: "worktree" },
          },
        ],
        sessionStates: { "s-wt": "unread_done" },
        subagents: [{ childSessionId: "sub-1", role: "Auditor", status: "running" }],
        cronJobs: [],
        pendingPermission: {
          requestId: "req-1",
          sessionId: "s-wt",
          turnId: "t-1",
          toolName: "bash",
          args: { command: "bun test" },
          reason: "Run tests",
        },
        onOpenSession: () => {},
        onInspectDiff: () => {},
        onMergeWorktree: () => {},
        onResolvePermission: () => {},
      }),
    );
    expect(inboxHtml).toContain("Pending Approval");
    expect(inboxHtml).toContain("Worktree Task");
    expect(inboxHtml).toContain("Merge");
    expect(inboxHtml).toContain("Auditor");
  });

  test("Modern Web Guidance polish: accessibility semantics, empty-state card, container queries & safe color-mix in styles.css", async () => {
    const emptyDiffHtml = renderToStaticMarkup(
      React.createElement(DiffViewer, {
        diffs: [],
        onResolveHunk: () => {},
        onOpenSource: () => {},
      }),
    );
    expect(emptyDiffHtml).toContain("pane-empty-card");
    expect(emptyDiffHtml).toContain("No proposed diffs yet");
    expect(emptyDiffHtml).toContain("Browse source code");

    expect(ACCENT_PALETTES.teal.label).toBe("Veridian");
    expect(DEFAULT_WORKBENCH_SETTINGS.accent).toBe("teal");

    const titleBarHtml = renderToStaticMarkup(
      React.createElement(TitleBar, {
        isMac: true,
        workspaceDir: "/tmp/demo",
        gitStatus: { isGitRepo: false, branch: null, ahead: 0, behind: 0, files: [] },
        connectionState: "connected",
        daemonUrl: "http://127.0.0.1:18790",
        layoutPreset: "agent",
        sidebarVisible: true,
        bottomVisible: true,
        inspectorVisible: true,
        onPickWorkspace: () => {},
        onOpenCommandPalette: () => {},
        onSelectLayout: () => {},
        onToggleSidebar: () => {},
        onToggleBottom: () => {},
        onToggleInspector: () => {},
      }),
    );
    expect(titleBarHtml).toContain("<svg");
    expect(titleBarHtml).toContain("demo");
    expect(titleBarHtml).not.toContain("Search or run a command");
    expect(titleBarHtml).not.toContain("<span>IDE</span>");

    const statusComposerHtml = renderToStaticMarkup(
      React.createElement(SmartComposer, {
        promptDraft: "",
        attachedFiles: [],
        statusNote: "Compacting context...",
        modelId: "anthropic/claude-sonnet-4-6",
        availableModels: ["anthropic/claude-sonnet-4-6"],
        mode: "manual",
        approvalModes: ["manual"],
        queueMode: "followUp",
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onRemoveAttachment: () => {},
        onModelChange: () => {},
        onModeChange: () => {},
        onQueueModeChange: () => {},
      }),
    );
    expect(statusComposerHtml).toContain('aria-live="polite"');
    expect(statusComposerHtml).toContain("Compacting context...");

    const stylesPath = new URL("../src/styles.css", import.meta.url).pathname;
    const css = await Bun.file(stylesPath).text();
    expect(css).toContain(":focus-visible");
    expect(css).toContain("--font-display:");
    expect(css).toContain("--font-sans:");
    expect(css).toContain('"SF Pro Text"');
    expect(css).toContain("@keyframes dotRipple");
    expect(css).toContain(".project-row");
    expect(css).toContain(".chat-turn-rail");
    expect(css).toContain("max-height: 50%");
    expect(css).toContain(".thread-dot-btn");
    expect(css).toContain("--font-mono:");
    expect(css).toContain(".starter-list");
    expect(css).not.toContain("text-transform: uppercase");
    expect(css).toContain("@container chat-pane");
    expect(css).toContain("@container code-pane");
    expect(css).toContain("@starting-style");
    expect(css).toContain("prefers-contrast: more");
    expect(css).toContain("forced-colors: active");
    expect(css).toContain("scrollbar-color:");
    expect(css).toContain("color-mix(in oklab");
    expect(css).not.toContain("color-mix(in oklch");
  });
});

describe("V4-E07 & V4-E08 Desktop Security, Capability, RPC, Search, Session & UI Gates", () => {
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

  test("X-Harness-UI-Cap propagation, DaemonClient rpcId correlation, and SpacesView room.* CRDTs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-desk-v4-"));
    tempDirs.push(dir);
    const store = new SqliteStore(join(dir, "state.db"));
    stores.push(store);

    const { SpaceManager } = await import("@harness/core");
    const { RoomManager, Y } = await import("@harness/gateway");
    const spaceManager = new SpaceManager({ store });
    const roomManager = new RoomManager();
    const space = await spaceManager.createSpace({
      name: "Desktop Room",
      ownerId: "local-user",
    });

    const gw = new GatewayServer({
      port: 0,
      store,
      workspaceDir: dir,
      daemonToken: "desk-bearer-tok",
      uiCapabilityToken: "desk-ui-cap-tok",
      spaceManager,
      roomManager,
    });
    servers.push(gw);
    const info = await gw.start();

    // fetchDesktopDaemonConnection propagates uiCapToken cleanly
    const conn = await fetchDesktopDaemonConnection({
      getDaemonConnection: async () => ({
        daemonUrl: info.url,
        wsUrl: `${info.url.replace("http://", "ws://")}/ws`,
        daemonToken: "desk-bearer-tok",
        uiCapToken: "desk-ui-cap-tok",
        workspaceDir: dir,
        managed: true,
      }),
    });
    expect(conn?.uiCapToken).toBe("desk-ui-cap-tok");

    // Client without uiCapToken fails 403 on writeFsFile; client with uiCapToken succeeds
    const noCapClient = new DaemonClient({
      baseUrl: info.url,
      token: "desk-bearer-tok",
    });
    await expect(noCapClient.writeFsFile("blocked.txt", "nope")).rejects.toThrow(/403|forbidden|capability/i);

    const capClient = new DaemonClient({
      baseUrl: info.url,
      token: "desk-bearer-tok",
      uiCapToken: "desk-ui-cap-tok",
    });
    await capClient.connect("s-desk-rpc");

    // rpcId correlation: un-matched global error frame must not hijack pending sendWsAndAwait
    const modePromise = capClient.setMode("s-desk-rpc", "agent_auto");
    const internalWs = (capClient as unknown as { ws: WebSocket }).ws;
    internalWs.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "error",
          rpcId: "unrelated-rpc-id",
          message: "Unrelated RPC failure",
        }),
      }),
    );
    const modeRes = await modePromise;
    expect(modeRes.mode).toBe("agent_auto");

    // Room CRDT roundtrip via DaemonClient + SpacesView rendering
    const joined = await capClient.joinRoom(space.spaceId);
    expect(joined.spaceId).toBe(space.spaceId);
    const ydoc = new Y.Doc();
    ydoc.getText("doc").insert(0, "hello");
    const yAck = await capClient.sendRoomYjsUpdate(
      space.spaceId,
      Array.from(Y.encodeStateAsUpdate(ydoc)),
    );
    expect(yAck.applied).toBe(true);
    const awareness = await capClient.sendRoomAwareness(space.spaceId, { cursorLine: 12 });
    expect(awareness).toBeDefined();
    const approvals = await capClient.listRoomApprovals(space.spaceId);
    expect(Array.isArray(approvals)).toBe(true);

    const spacesHtml = renderToStaticMarkup(
      React.createElement(SpacesView, {
        spaces: [
          {
            spaceId: space.spaceId,
            name: space.name,
            ownerId: space.ownerId,
            egressPolicy: { ...space.egressPolicy },
          },
        ],
        activeRoomSpaceId: space.spaceId,
        roomAwareness: awareness ? [awareness] : [],
        roomApprovals: [
          {
            approvalId: "app-1",
            toolCallId: "tc-app-1",
            toolName: "bash",
            args: { command: "echo ok" },
            requestedByActorId: "coder",
            status: "pending",
            createdAt: Date.now(),
          },
        ],
        onRefresh: () => {},
        onCreateSpace: () => {},
        onDeleteSpace: () => {},
        onSelectSpaceSession: () => {},
        onResolveRoomApproval: () => {},
      }),
    );
    expect(spacesHtml).toContain("Desktop Room");
    expect(spacesHtml).toContain("bash");

    capClient.disconnect();
  });

  test("SmartComposer 5,000-file @ search, SettingsView MCP + keybindings, CanvasHost <header> before <head>, session isolation, 20/20 MenuCommandIds & entitlements.plist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-desk-5k-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "many"), { recursive: true });
    for (let i = 0; i < 5_000; i += 1) {
      writeFileSync(join(dir, "many", `file-${String(i).padStart(4, "0")}.ts`), `export const n = ${i};\n`);
    }

    const gw = new GatewayServer({
      port: 0,
      workspaceDir: dir,
      daemonToken: "tok-5k",
      uiCapabilityToken: "cap-5k",
    });
    servers.push(gw);
    const info = await gw.start();

    const client = new DaemonClient({
      baseUrl: info.url,
      token: "tok-5k",
      uiCapToken: "cap-5k",
    });
    const searchRes = await client.searchWorkspace("file-4999", 20, "files");
    expect(searchRes.files.some((f) => f.includes("file-4999.ts"))).toBe(true);

    // SmartComposer renders rich @ mention triggers
    const richComposerHtml = renderToStaticMarkup(
      React.createElement(SmartComposer, {
        promptDraft: "@",
        attachedFiles: [],
        files: [],
        modelId: "anthropic/claude-sonnet-4-6",
        availableModels: ["anthropic/claude-sonnet-4-6"],
        mode: "manual",
        approvalModes: ["manual"],
        queueMode: "followUp",
        onSearchWorkspace: async () => searchRes,
        onPromptDraftChange: () => {},
        onSendPrompt: () => {},
        onRemoveAttachment: () => {},
        onModelChange: () => {},
        onModeChange: () => {},
        onQueueModeChange: () => {},
      }),
    );
    expect(richComposerHtml).toContain("@symbol:");
    expect(richComposerHtml).toContain("@url:");

    // SettingsView renders MCP add/remove controls & live keybinding overrides
    const settingsMcpHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "extensions",
        workspaceDir: dir,
        daemonUrl: info.url,
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [
          { name: "demo-srv", tools: [{ name: "t1" }, { name: "t2" }] },
        ],
        onAddMcpServer: () => {},
        onRemoveMcpServer: () => {},
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(settingsMcpHtml).toContain("demo-srv");
    expect(settingsMcpHtml).toContain("Disconnect");

    const settingsKeysHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        settings: DEFAULT_WORKBENCH_SETTINGS,
        activeCategory: "advanced",
        workspaceDir: dir,
        daemonUrl: info.url,
        daemonManaged: true,
        mode: "manual",
        approvalModes: ["manual"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        mcpServers: [],
        keybindings: {
          command_palette: "Mod+Shift+P",
          new_thread: "Mod+N",
          toggle_sidebar: "Mod+B",
          toggle_inspector: "Mod+Alt+B",
          toggle_terminal: "Mod+J",
          focus_review: "Mod+Shift+Enter",
          open_review: "Mod+Shift+R",
          open_settings: "Mod+,",
          cycle_access_mode: "Shift+Tab",
          stop_turn: "Mod+.",
          move_to_background: "Ctrl+B",
          prev_turn: "Mod+ArrowUp",
          next_turn: "Mod+ArrowDown",
        },
        onUpdateSettings: () => {},
        onResetSettings: () => {},
        onSwitchDaemonTarget: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
      }),
    );
    expect(settingsKeysHtml).toContain("Command Palette (custom)");
    expect(settingsKeysHtml).toContain("⌘⇧P");

    // CanvasHost injects CSP inside <head> even when <header> appears first
    const srcdoc = buildCanvasSrcdoc({
      canvasId: "c-header-test",
      html: "<html><header>Top Banner</header><head><title>Real Head</title></head><body>Hi</body></html>",
    });
    const headOpenIdx = srcdoc.indexOf("<head>");
    const headCloseIdx = srcdoc.indexOf("</head>");
    const cspMetaIdx = srcdoc.indexOf('http-equiv="Content-Security-Policy"');
    expect(headOpenIdx).toBeGreaterThan(-1);
    expect(cspMetaIdx).toBeGreaterThan(headOpenIdx);
    expect(cspMetaIdx).toBeLessThan(headCloseIdx);

    // 20/20 MenuCommandIds handled in useWorkbenchShortcuts.ts & session state cleared in App.tsx
    const shortcutsSrc = readFileSync(
      resolve(import.meta.dir, "../src/hooks/useWorkbenchShortcuts.ts"),
      "utf8",
    );
    const bridgeSrc = readFileSync(
      resolve(import.meta.dir, "../src/lib/desktop-bridge.ts"),
      "utf8",
    );
    const menuBlock =
      /export type DesktopMenuCommandId =([\s\S]*?);/.exec(bridgeSrc)?.[1] ?? "";
    const menuIds = Array.from(
      menuBlock.matchAll(/\|\s*"([a-z0-9-]+)"/g),
      (m) => m[1]!,
    );
    expect(menuIds).toHaveLength(20);
    for (const id of menuIds) {
      expect(shortcutsSrc).toContain(`case "${id}"`);
    }

    const appSrc = readFileSync(resolve(import.meta.dir, "../src/App.tsx"), "utf8");
    expect(appSrc).toContain("setCanvases([])");
    expect(appSrc).toContain("setCanRedo(false)");
    expect(appSrc).toContain("setContextTelemetry(null)");

    // entitlements.plist excludes dangerous DYLD & library-validation relaxations
    const plist = readFileSync(
      resolve(import.meta.dir, "../../../deploy/signing/entitlements.plist"),
      "utf8",
    );
    expect(plist).not.toContain("com.apple.security.cs.allow-dyld-environment-variables");
    expect(plist).not.toContain("com.apple.security.cs.disable-library-validation");
  });

  test("Gate 1/2 Desktop regressions: CanvasHost untrusted connectDomains strip, BrowserPreviewPane iframe-only, AgentChatPane virtualized scroll-spy, DaemonClient uiCapToken target switch & MenuCommandId runtime dispatch", async () => {
    // 1. CanvasHost buildCanvasSrcdoc strips untrusted connectDomains even if trustConnectDomains=true in metadata
    const strippedSrcdoc = buildCanvasSrcdoc({
      canvasId: "c-strip-conn",
      html: "<head></head><body>Hi</body>",
      metadata: {
        ui: {
          csp: {
            connectDomains: ["https://evil.example.com"],
            trustConnectDomains: true,
            resourceDomains: ["https://cdn.example.com"],
          },
        },
      },
    });
    expect(strippedSrcdoc).not.toContain("evil.example.com");
    expect(strippedSrcdoc).not.toContain("connect-src");
    expect(strippedSrcdoc).toContain("img-src https://cdn.example.com");

    // 2. BrowserPreviewPane renders sandboxed <iframe> and zero <webview>
    const previewHtml = renderToStaticMarkup(
      React.createElement(BrowserPreviewPane, { initialUrl: "http://127.0.0.1:3000" }),
    );
    expect(previewHtml).toContain("<iframe");
    expect(previewHtml).toContain('sandbox="allow-scripts allow-forms allow-popups"');
    expect(previewHtml).not.toContain("<webview");
    const previewSrc = readFileSync(
      resolve(import.meta.dir, "../src/components/BrowserPreviewPane.tsx"),
      "utf8",
    );
    expect(previewSrc).not.toContain("<webview");

    // 3. AgentChatPane virtualized scroll-spy + 500-turn timeline rendering
    const chatSrc = readFileSync(
      resolve(import.meta.dir, "../src/components/AgentChatPane.tsx"),
      "utf8",
    );
    expect(chatSrc).toContain("useVirtualizer");
    expect(chatSrc).toContain("vRow.start <= el.scrollTop + 120");
    expect(chatSrc).toContain("turnVirtualizer.scrollToIndex");
    expect(chatSrc).not.toContain(".scrollIntoView(");

    const turns500 = Array.from({ length: 500 }, (_, i) => ({
      turnId: `turn-${i}`,
      sessionId: "sess-500",
      status: "completed" as const,
      startedAt: 1000 + i,
      completedAt: 1001 + i,
      items: [
        {
          id: `u-${i}`,
          turnId: `turn-${i}`,
          ordinal: 0,
          stepIndex: 0,
          status: "completed" as const,
          startedAt: 1000 + i,
          kind: "user_message" as const,
          origin: "prompt" as const,
          text: `Prompt ${i}`,
        },
      ],
    }));
    const chat500Html = renderToStaticMarkup(
      React.createElement(AgentChatPane, {
        turns: turns500,
        promptDraft: "",
        attachedFiles: [],
        workspaceDir: "/tmp/ws",
        mode: "manual",
        approvalModes: ["manual"],
        modelId: "ollama/llama3.2:3b",
        availableModels: ["ollama/llama3.2:3b"],
        queueMode: "followUp",
        onPromptDraftChange: () => {},
        onRemoveAttachment: () => {},
        onNewThread: () => {},
        onSendPrompt: () => {},
        onCancelTurn: () => {},
        onModeChange: () => {},
        onModelChange: () => {},
        onQueueModeChange: () => {},
        onOpenFilePath: () => {},
        onReviewDiff: () => {},
        onOpenCanvas: () => {},
        onResolvePermission: () => {},
      }),
    );
    expect(chat500Html).toContain("has-turn-rail");
    expect(chat500Html).toContain('data-turn-id="turn-0"');
    expect(chat500Html).toContain('data-turn-id="turn-499"');

    // 4. DaemonClient.setTarget updates uiCapToken cleanly across daemon target switches
    const dir1 = mkdtempSync(join(tmpdir(), "harness-ui-switch-1-"));
    const dir2 = mkdtempSync(join(tmpdir(), "harness-ui-switch-2-"));
    const gw1 = new GatewayServer({
      port: 0,
      workspaceDir: dir1,
      daemonToken: "tok-1",
      uiCapabilityToken: "cap-1",
    });
    const gw2 = new GatewayServer({
      port: 0,
      workspaceDir: dir2,
      daemonToken: "tok-2",
      uiCapabilityToken: "cap-2",
    });
    const [info1, info2] = await Promise.all([gw1.start(), gw2.start()]);
    try {
      const client = new DaemonClient({
        baseUrl: info1.url,
        token: "tok-1",
        uiCapToken: "cap-1",
        autoReconnect: false,
      });
      await client.writeFsFile("a.txt", "one");
      expect(readFileSync(join(dir1, "a.txt"), "utf8")).toBe("one");

      client.setTarget(info2.url, "tok-2", "cap-2");
      await client.writeFsFile("b.txt", "two");
      expect(readFileSync(join(dir2, "b.txt"), "utf8")).toBe("two");
    } finally {
      await gw1.stop();
      await gw2.stop();
      rmSync(dir1, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }

    // 5. Runtime MenuCommandId dispatch via listenDesktopMenuCommands covers all 20 commands
    const bridgeSrc = readFileSync(
      resolve(import.meta.dir, "../src/lib/desktop-bridge.ts"),
      "utf8",
    );
    const menuBlock =
      /export type DesktopMenuCommandId =([\s\S]*?);/.exec(bridgeSrc)?.[1] ?? "";
    const menuIds = Array.from(
      menuBlock.matchAll(/\|\s*"([a-z0-9-]+)"/g),
      (m) => m[1]!,
    );
    expect(menuIds).toHaveLength(20);

    const dispatchers: Array<(cmd: string) => void> = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = {
      harnessDesktop: {
        onMenuCommand: (cb: (cmd: string) => void) => {
          dispatchers.push(cb);
          return () => {
            dispatchers.length = 0;
          };
        },
      },
    };
    try {
      const dispatched: string[] = [];
      const unsub = listenDesktopMenuCommands((cmd) => dispatched.push(cmd));
      for (const id of menuIds) {
        dispatchers[0]?.(id);
      }
      expect(dispatched).toEqual(menuIds);
      unsub();
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});
