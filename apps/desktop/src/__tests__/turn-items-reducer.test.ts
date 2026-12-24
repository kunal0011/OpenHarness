import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createEmptyTimelineStore,
  hydrateSessionTurns,
  reduceTimelineEvent,
} from "../lib/turn-items-reducer";
import {
  formatShortcutHint,
  matchesKeybinding,
  resolveKeybindings,
} from "../lib/keybindings";
import { tokenizeCode } from "../lib/syntax-highlight";
import { TurnBlock, segmentTurnItemsForDisplay } from "../components/TurnBlock";
import { parseSafeAnsi } from "../components/CommandCard";
import { TasksDrawer } from "../components/TasksDrawer";
import { OnboardingModal } from "../components/OnboardingModal";
import type { HarnessEvent, TurnItem, TurnView } from "../lib/types";

describe("Turn Items v2 Per-Session Reducer & Replay Parity (E05-S01/S03)", () => {
  test("live v2 stream produces deeply identical TurnView[] to /turns snapshot and deduplicates seq replay", () => {
    const events: HarnessEvent[] = [
      {
        type: "turn.started",
        v: 2,
        seq: 1,
        sessionId: "sess-a",
        turnId: "turn-1",
        channel: "web",
        timestamp: 1000,
      },
      {
        type: "item.started",
        v: 2,
        seq: 2,
        sessionId: "sess-a",
        turnId: "turn-1",
        itemId: "item-r1",
        item: {
          id: "item-r1",
          turnId: "turn-1",
          ordinal: 0,
          stepIndex: 0,
          status: "in_progress",
          startedAt: 1010,
          kind: "reasoning",
          summary: ["Inspecting files"],
          raw: "Checking types",
        },
        timestamp: 1010,
      },
      {
        type: "item.delta",
        v: 2,
        seq: 3,
        sessionId: "sess-a",
        turnId: "turn-1",
        itemId: "item-r1",
        field: "raw",
        delta: " in core",
        timestamp: 1020,
      },
      {
        type: "item.completed",
        v: 2,
        seq: 4,
        sessionId: "sess-a",
        turnId: "turn-1",
        itemId: "item-r1",
        item: {
          id: "item-r1",
          turnId: "turn-1",
          ordinal: 0,
          stepIndex: 0,
          status: "completed",
          startedAt: 1010,
          endedAt: 1100,
          durationMs: 90,
          kind: "reasoning",
          summary: ["Inspecting files"],
          raw: "Checking types in core",
        },
        timestamp: 1100,
      },
      {
        type: "item.started",
        v: 2,
        seq: 5,
        sessionId: "sess-a",
        turnId: "turn-1",
        itemId: "item-m1",
        item: {
          id: "item-m1",
          turnId: "turn-1",
          ordinal: 1,
          stepIndex: 0,
          status: "in_progress",
          startedAt: 1110,
          kind: "agent_message",
          text: "Hello ",
        },
        timestamp: 1110,
      },
      {
        type: "item.delta",
        v: 2,
        seq: 6,
        sessionId: "sess-a",
        turnId: "turn-1",
        itemId: "item-m1",
        field: "text",
        delta: "world!",
        timestamp: 1120,
      },
      {
        type: "item.completed",
        v: 2,
        seq: 7,
        sessionId: "sess-a",
        turnId: "turn-1",
        itemId: "item-m1",
        item: {
          id: "item-m1",
          turnId: "turn-1",
          ordinal: 1,
          stepIndex: 0,
          status: "completed",
          startedAt: 1110,
          endedAt: 1200,
          kind: "agent_message",
          text: "Hello world!",
        },
        timestamp: 1200,
      },
      {
        type: "turn.completed",
        v: 2,
        seq: 8,
        sessionId: "sess-a",
        turnId: "turn-1",
        status: "completed",
        durationMs: 200,
        stepCount: 1,
        retryCount: 0,
        timestamp: 1200,
      },
    ];

    let liveStore = createEmptyTimelineStore();
    for (const ev of events) {
      liveStore = reduceTimelineEvent(liveStore, ev);
    }

    // Replaying older seqs (reconnect duplicate window) must be a no-op
    for (const ev of events.slice(2, 7)) {
      liveStore = reduceTimelineEvent(liveStore, ev);
    }

    const liveSession = liveStore.get("sess-a")!;
    expect(liveSession.lastSeq).toBe(8);
    expect(liveSession.turns).toHaveLength(1);
    expect(liveSession.turns[0]!.items).toHaveLength(2);
    expect(liveSession.turns[0]!.items.map((i) => i.id)).toEqual([
      "item-r1",
      "item-m1",
    ]);

    // Compare deeply with hydrated /turns snapshot
    const snapshot: TurnView[] = [
      {
        turnId: "turn-1",
        sessionId: "sess-a",
        status: "completed",
        startedAt: 1000,
        endedAt: 1200,
        durationMs: 200,
        stepCount: 1,
        retryCount: 0,
        items: liveSession.turns[0]!.items,
      },
    ];
    const replayedStore = hydrateSessionTurns(
      createEmptyTimelineStore(),
      "sess-a",
      snapshot,
      8,
    );
    expect(replayedStore.get("sess-a")!.turns).toEqual(liveSession.turns);
  });

  test("background session B accumulates TurnItems cleanly while session A is active", () => {
    let store = createEmptyTimelineStore();
    store = reduceTimelineEvent(store, {
      type: "turn.started",
      v: 2,
      seq: 1,
      sessionId: "sess-a",
      turnId: "t-a",
      channel: "web",
      timestamp: 10,
    });
    store = reduceTimelineEvent(store, {
      type: "turn.started",
      v: 2,
      seq: 1,
      sessionId: "sess-b",
      turnId: "t-b",
      channel: "web",
      timestamp: 20,
    });
    store = reduceTimelineEvent(store, {
      type: "item.started",
      v: 2,
      seq: 2,
      sessionId: "sess-b",
      turnId: "t-b",
      itemId: "b-msg",
      item: {
        id: "b-msg",
        turnId: "t-b",
        ordinal: 0,
        stepIndex: 0,
        status: "in_progress",
        startedAt: 25,
        kind: "agent_message",
        text: "Background progress",
      },
      timestamp: 25,
    });

    expect(store.get("sess-a")!.turns).toHaveLength(1);
    expect(store.get("sess-b")!.turns).toHaveLength(1);
    expect(store.get("sess-b")!.turns[0]!.items[0]!.kind).toBe("agent_message");
    expect(store.get("sess-b")!.status).toBe("running");
  });

  test("adjacency grouper splits [read, grep, agent_message, read] into two read groups around prose", () => {
    const items: TurnItem[] = [
      {
        id: "t1",
        turnId: "turn-1",
        ordinal: 0,
        stepIndex: 0,
        status: "completed",
        startedAt: 1,
        kind: "tool_call",
        toolCallId: "t1",
        toolName: "read",
        toolKind: "read",
        args: { path: "a.ts" },
      },
      {
        id: "t2",
        turnId: "turn-1",
        ordinal: 1,
        stepIndex: 0,
        status: "completed",
        startedAt: 2,
        kind: "tool_call",
        toolCallId: "t2",
        toolName: "grep",
        toolKind: "search",
        args: { pattern: "TurnItem" },
      },
      {
        id: "m1",
        turnId: "turn-1",
        ordinal: 2,
        stepIndex: 0,
        status: "completed",
        startedAt: 3,
        kind: "agent_message",
        text: "Found it.",
      },
      {
        id: "t3",
        turnId: "turn-1",
        ordinal: 3,
        stepIndex: 0,
        status: "completed",
        startedAt: 4,
        kind: "tool_call",
        toolCallId: "t3",
        toolName: "read",
        toolKind: "read",
        args: { path: "b.ts" },
      },
    ];

    const segs = segmentTurnItemsForDisplay(items);
    expect(segs.map((s) => s.kind)).toEqual(["read_group", "item", "read_group"]);
    if (segs[0]?.kind === "read_group" && segs[2]?.kind === "read_group") {
      expect(segs[0].items.map((i) => i.id)).toEqual(["t1", "t2"]);
      expect(segs[2].items.map((i) => i.id)).toEqual(["t3"]);
    }
  });
});

describe("Interleaved TurnBlock, CommandCard ANSI, TasksDrawer, Onboarding & Keybindings", () => {
  test("TurnBlock renders ThinkingBlock, syntax-highlighted code, CommandCard, EditDiffCard, ApprovalCard, and SteerBubble in order", () => {
    const turn: TurnView = {
      turnId: "turn-full",
      sessionId: "sess-1",
      status: "running",
      startedAt: 1000,
      stepCount: 2,
      retryCount: 1,
      items: [
        {
          id: "u0",
          turnId: "turn-full",
          ordinal: 0,
          stepIndex: 0,
          status: "completed",
          startedAt: 1000,
          kind: "user_message",
          origin: "prompt",
          text: "Run tests and fix bug",
        },
        {
          id: "r1",
          turnId: "turn-full",
          ordinal: 1,
          stepIndex: 0,
          status: "completed",
          startedAt: 1010,
          endedAt: 4010,
          durationMs: 3000,
          kind: "reasoning",
          summary: ["Check bash test output"],
        },
        {
          id: "e1",
          turnId: "turn-full",
          ordinal: 2,
          stepIndex: 0,
          status: "completed",
          startedAt: 4020,
          kind: "tool_call",
          toolCallId: "e1",
          toolName: "edit",
          toolKind: "edit",
          args: { path: "src/App.tsx" },
          diff: {
            path: "src/App.tsx",
            unifiedDiff: "+const ok = true;\n-const ok = false;",
            hunks: [],
            additions: 1,
            deletions: 1,
          },
        },
        {
          id: "cmd1",
          turnId: "turn-full",
          ordinal: 3,
          stepIndex: 1,
          status: "awaiting_approval",
          startedAt: 4100,
          kind: "tool_call",
          toolCallId: "cmd1",
          toolName: "bash",
          toolKind: "exec",
          args: { command: "bun test", description: "Run unit tests" },
          output: "\x1b[32mPASS\x1b[0m all tests",
          approval: { requestId: "req-inline-1", reason: "Execute test suite" },
        },
        {
          id: "st1",
          turnId: "turn-full",
          ordinal: 4,
          stepIndex: 1,
          status: "completed",
          startedAt: 4200,
          kind: "user_message",
          origin: "steer",
          text: "Also check contrast",
        },
        {
          id: "a1",
          turnId: "turn-full",
          ordinal: 5,
          stepIndex: 1,
          status: "completed",
          startedAt: 4300,
          kind: "agent_message",
          text: "Done:\n```ts\nconst answer = 42;\n```",
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(TurnBlock, {
        turn,
        onResolvePermission: () => {},
      }),
    );

    expect(html).toContain("Thought for 3s");
    expect(html).toContain("Edited");
    expect(html).toContain("src/App.tsx");
    expect(html).toContain("Run unit tests");
    expect(html).toContain("approval-card");
    expect(html).toContain("Always allow");
    expect(html).toContain("sent while running");
    expect(html).toContain("tok-keyword");
    expect(html.indexOf("Thought for 3s")).toBeLessThan(html.indexOf("src/App.tsx"));
    expect(html.indexOf("src/App.tsx")).toBeLessThan(html.indexOf("Run unit tests"));
  });

  test("parseSafeAnsi maps colors safely and tokenizeCode highlights TypeScript", () => {
    const spans = parseSafeAnsi("\x1b[32mOK\x1b[0m plain");
    expect(spans).toEqual([
      { text: "OK", className: "ansi-green" },
      { text: " plain", className: undefined },
    ]);

    const tokens = tokenizeCode('export const x = "hi"; // note', "ts");
    expect(tokens.some((t) => t.type === "keyword" && t.value === "export")).toBe(true);
    expect(tokens.some((t) => t.type === "string" && t.value === '"hi"')).toBe(true);
    expect(tokens.some((t) => t.type === "comment")).toBe(true);
  });

  test("TasksDrawer & OnboardingModal render cleanly and keybindings detects overrides/conflicts", () => {
    const tasksHtml = renderToStaticMarkup(
      React.createElement(TasksDrawer, {
        open: true,
        tasks: [
          {
            id: "task-1",
            kind: "bash",
            sessionId: "s1",
            title: "bun run dev",
            status: "running",
            tty: false,
            outputPath: ".harness/tasks/s1/task-1.log",
            bytesWritten: 120,
            startedAt: Date.now() - 5000,
          },
        ],
        onToggleOpen: () => {},
        onStopTask: () => {},
        onInspectTask: () => {},
      }),
    );
    expect(tasksHtml).toContain("1 running");
    expect(tasksHtml).toContain("bun run dev");

    const onboardHtml = renderToStaticMarkup(
      React.createElement(OnboardingModal, {
        open: true,
        workspaceDir: "/tmp/demo",
        ollamaHost: "http://127.0.0.1:11434",
        onPickWorkspace: () => {},
        onSaveProviderKey: () => {},
        onTestConnection: async () => ({ ok: true }),
        onDismiss: () => {},
      }),
    );
    expect(onboardHtml).toContain("Set up OpenHarness Desktop");
    expect(onboardHtml).toContain("Test Connection");

    const resolved = resolveKeybindings({
      toggle_terminal: "Mod+Shift+T",
      toggle_sidebar: "Mod+Shift+T",
      bogus_cmd: "Mod+X",
    });
    expect(resolved.bindings.toggle_terminal).toBe("Mod+Shift+T");
    expect(resolved.conflicts).toHaveLength(1);
    expect(resolved.invalidEntries).toHaveLength(1);
    expect(formatShortcutHint("Mod+Shift+T", true)).toBe("⌘⇧T");
    expect(
      matchesKeybinding(
        { key: "t", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "Mod+Shift+T",
        true,
      ),
    ).toBe(true);
  });
});
