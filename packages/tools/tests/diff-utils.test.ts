import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventBus,
  type DiffHunk,
  type HarnessEvent,
  type ToolContext,
} from "@harness/core";
import {
  FileTime,
  ResultOffloader,
  ToolRegistry,
  applyHunkResolutions,
  computeUnifiedDiff,
  createBuiltinTools,
} from "../src/index";

function makeContext(
  workspaceDir: string,
  eventBus: EventBus,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  return {
    sessionId: "sess-diff",
    turnId: "turn-diff",
    toolCallId: "tc-diff",
    workspaceDir,
    abortSignal: new AbortController().signal,
    permissionCeiling: "allow",
    emit: (event) => {
      if (event.type !== "output") {
        eventBus.emit(event);
      }
    },
    ...overrides,
  };
}

describe("diff-utils", () => {
  describe("computeUnifiedDiff", () => {
    test("returns empty unifiedDiff and hunks for identical files", () => {
      const content = "line 1\nline 2\nline 3\n";
      const result = computeUnifiedDiff("src/example.ts", content, content);
      expect(result.unifiedDiff).toBe("");
      expect(result.hunks).toEqual([]);
    });

    test("handles newly created files (before === '')", () => {
      const after = "const a = 1;\nconst b = 2;\n";
      const result = computeUnifiedDiff("src/new.ts", "", after);

      expect(result.unifiedDiff).toContain("--- a/src/new.ts");
      expect(result.unifiedDiff).toContain("+++ b/src/new.ts");
      expect(result.hunks).toHaveLength(1);

      const hunk = result.hunks[0]!;
      expect(hunk.id).toBe("hunk-1");
      expect(hunk.status).toBe("pending");
      expect(hunk.oldStart).toBe(0);
      expect(hunk.oldLines).toBe(0);
      expect(hunk.newStart).toBe(1);
      expect(hunk.newLines).toBe(2);
      expect(hunk.header).toBe("@@ -0,0 +1,2 @@");
      expect(hunk.lines).toEqual(["+const a = 1;", "+const b = 2;"]);
    });

    test("handles complete file deletions (after === '')", () => {
      const before = "alpha\nbeta\n";
      const result = computeUnifiedDiff("src/old.ts", before, "");

      expect(result.unifiedDiff).toContain("--- a/src/old.ts");
      expect(result.unifiedDiff).toContain("+++ b/src/old.ts");
      expect(result.hunks).toHaveLength(1);

      const hunk = result.hunks[0]!;
      expect(hunk.id).toBe("hunk-1");
      expect(hunk.status).toBe("pending");
      expect(hunk.oldStart).toBe(1);
      expect(hunk.oldLines).toBe(2);
      expect(hunk.newStart).toBe(0);
      expect(hunk.newLines).toBe(0);
      expect(hunk.header).toBe("@@ -1,2 +0,0 @@");
      expect(hunk.lines).toEqual(["-alpha", "-beta"]);
    });

    test("computes multi-hunk unified diff with context lines and unique hunk IDs", () => {
      const beforeLines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
      const afterLines = [...beforeLines];
      afterLines[1] = "line-2-edited"; // line 2
      afterLines.splice(2, 0, "inserted-after-2"); // insertion near line 2
      afterLines[18] = "line-18-edited"; // near bottom (was index 17 -> line 18, now shifted)
      // Wait: keep index clear by editing index 17 in afterLines after splice (was line-18 -> now at index 18)
      const before = beforeLines.join("\n") + "\n";
      const after = afterLines.join("\n") + "\n";

      const result = computeUnifiedDiff("multi.txt", before, after, 3);
      expect(result.unifiedDiff).toContain("--- a/multi.txt");
      expect(result.unifiedDiff).toContain("+++ b/multi.txt");
      expect(result.hunks).toHaveLength(2);
      expect(result.hunks[0]!.id).toBe("hunk-1");
      expect(result.hunks[1]!.id).toBe("hunk-2");
      expect(result.hunks[0]!.status).toBe("pending");
      expect(result.hunks[1]!.status).toBe("pending");
      expect(result.hunks[0]!.lines).toContain("-line-2");
      expect(result.hunks[0]!.lines).toContain("+line-2-edited");
      expect(result.hunks[0]!.lines).toContain("+inserted-after-2");
      expect(result.hunks[1]!.lines).toContain("-line-18");
      expect(result.hunks[1]!.lines).toContain("+line-18-edited");
    });

    test("handles trailing newline differences cleanly", () => {
      const noTrailing = "first\nsecond";
      const withTrailing = "first\nsecond\n";

      const addedNl = computeUnifiedDiff("nl.txt", noTrailing, withTrailing);
      expect(addedNl.hunks).toHaveLength(1);
      expect(addedNl.unifiedDiff).toContain("\\ No newline at end of file");
      expect(applyHunkResolutions(noTrailing, addedNl.hunks)).toBe(withTrailing);

      const removedNl = computeUnifiedDiff("nl.txt", withTrailing, noTrailing);
      expect(removedNl.hunks).toHaveLength(1);
      expect(removedNl.unifiedDiff).toContain("\\ No newline at end of file");
      expect(applyHunkResolutions(withTrailing, removedNl.hunks)).toBe(noTrailing);
    });
  });

  describe("applyHunkResolutions", () => {
    const beforeLines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
    const before = beforeLines.join("\n") + "\n";

    // Hunk 1 around line 2: replace L2 with L2-NEW and insert L2-EXTRA
    // Hunk 2 around line 18: delete L17, replace L18 with L18-NEW
    const afterLines = [
      "L1",
      "L2-NEW",
      "L2-EXTRA",
      ...beforeLines.slice(2, 16), // L3..L16
      // L17 deleted
      "L18-NEW",
      "L19",
      "L20",
    ];
    const after = afterLines.join("\n") + "\n";

    function buildHunks(
      statuses: ["pending" | "accepted" | "rejected", "pending" | "accepted" | "rejected"],
    ): DiffHunk[] {
      const { hunks } = computeUnifiedDiff("test.txt", before, after, 3);
      expect(hunks).toHaveLength(2);
      return [
        { ...hunks[0]!, status: statuses[0] },
        { ...hunks[1]!, status: statuses[1] },
      ];
    }

    test("applies all pending or accepted hunks to match after", () => {
      expect(applyHunkResolutions(before, buildHunks(["pending", "pending"]))).toBe(after);
      expect(applyHunkResolutions(before, buildHunks(["accepted", "accepted"]))).toBe(after);
    });

    test("reverts completely to before when all hunks are rejected", () => {
      expect(applyHunkResolutions(before, buildHunks(["rejected", "rejected"]))).toBe(before);
    });

    test("rejects hunk-1 while keeping hunk-2 accurately", () => {
      const result = applyHunkResolutions(before, buildHunks(["rejected", "accepted"]));
      const expected = [
        ...beforeLines.slice(0, 16), // L1..L16 preserved
        "L18-NEW",
        "L19",
        "L20",
      ].join("\n") + "\n";
      expect(result).toBe(expected);
    });

    test("rejects hunk-2 while keeping hunk-1 accurately", () => {
      const result = applyHunkResolutions(before, buildHunks(["accepted", "rejected"]));
      const expected = [
        "L1",
        "L2-NEW",
        "L2-EXTRA",
        ...beforeLines.slice(2), // L3..L20 preserved
      ].join("\n") + "\n";
      expect(result).toBe(expected);
    });

    test("supports new-file hunk acceptance and rejection", () => {
      const created = "hello\nworld\n";
      const { hunks } = computeUnifiedDiff("created.txt", "", created);
      expect(applyHunkResolutions("", [{ ...hunks[0]!, status: "accepted" }])).toBe(created);
      expect(applyHunkResolutions("", [{ ...hunks[0]!, status: "rejected" }])).toBe("");
    });

    test("supports zero-context insertions without drifting line offsets", () => {
      const base = "a\nb\nc\nd\ne\n";
      const next = "a\ninserted-1\nb\nc\nd\ninserted-2\ne\n";
      const { hunks } = computeUnifiedDiff("zero.txt", base, next, 0);
      expect(hunks).toHaveLength(2);

      const keepOnlySecond = applyHunkResolutions(base, [
        { ...hunks[0]!, status: "rejected" },
        { ...hunks[1]!, status: "accepted" },
      ]);
      expect(keepOnlySecond).toBe("a\nb\nc\nd\ninserted-2\ne\n");

      const keepOnlyFirst = applyHunkResolutions(base, [
        { ...hunks[0]!, status: "accepted" },
        { ...hunks[1]!, status: "rejected" },
      ]);
      expect(keepOnlyFirst).toBe("a\ninserted-1\nb\nc\nd\ne\n");
    });
  });

  describe("write and hashline_edit diff.proposed emission", () => {
    let workspaceDir: string;
    let offloadDir: string;
    let registry: ToolRegistry;
    let fileTime: FileTime;
    let resultOffloader: ResultOffloader;
    let eventBus: EventBus;
    let events: HarnessEvent[];

    beforeEach(async () => {
      workspaceDir = await mkdtemp(join(tmpdir(), "harness-diff-ws-"));
      offloadDir = await mkdtemp(join(tmpdir(), "harness-diff-offload-"));
      registry = new ToolRegistry();
      fileTime = new FileTime();
      resultOffloader = new ResultOffloader({ offloadDir });
      eventBus = new EventBus();
      events = [];
      eventBus.subscribe("*", (event) => {
        events.push(event);
      });
    });

    afterEach(async () => {
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(offloadDir, { recursive: true, force: true });
    });

    test("write emits diff.proposed on EventBus for both new and existing files and returns unifiedDiff + hunks", async () => {
      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const writeTool = registry.get("write")!;
      const readTool = registry.get("read")!;
      const ctx = makeContext(workspaceDir, eventBus);

      // 1. New file creation
      const createRes = (await writeTool.execute(
        { path: "notes.txt", content: "first line\nsecond line\n" },
        ctx,
      )) as {
        path: string;
        created: boolean;
        unifiedDiff: string;
        hunks: DiffHunk[];
      };

      expect(createRes.created).toBe(true);
      expect(createRes.hunks).toHaveLength(1);
      expect(createRes.unifiedDiff).toContain("+first line");

      const createEvents = events.filter((e) => e.type === "diff.proposed");
      expect(createEvents).toHaveLength(1);
      const ev1 = createEvents[0]!;
      if (ev1.type !== "diff.proposed") throw new Error("unexpected type");
      expect(ev1.sessionId).toBe("sess-diff");
      expect(ev1.turnId).toBe("turn-diff");
      expect(ev1.path).toBe(join(realpathSync(workspaceDir), "notes.txt"));
      expect(ev1.before).toBe("");
      expect(ev1.after).toBe("first line\nsecond line\n");
      expect(ev1.unifiedDiff).toBe(createRes.unifiedDiff);
      expect(ev1.hunks).toEqual(createRes.hunks);

      // 2. Overwriting existing file after read
      await readTool.execute({ path: "notes.txt" }, ctx);
      const updateRes = (await writeTool.execute(
        { path: "notes.txt", content: "first line\nupdated line\n" },
        ctx,
      )) as {
        path: string;
        created: boolean;
        unifiedDiff: string;
        hunks: DiffHunk[];
      };

      expect(updateRes.created).toBe(false);
      expect(updateRes.hunks).toHaveLength(1);
      expect(updateRes.unifiedDiff).toContain("-second line");
      expect(updateRes.unifiedDiff).toContain("+updated line");

      const allDiffEvents = events.filter((e) => e.type === "diff.proposed");
      expect(allDiffEvents).toHaveLength(2);
      const ev2 = allDiffEvents[1]!;
      if (ev2.type !== "diff.proposed") throw new Error("unexpected type");
      expect(ev2.before).toBe("first line\nsecond line\n");
      expect(ev2.after).toBe("first line\nupdated line\n");
      expect(ev2.unifiedDiff).toBe(updateRes.unifiedDiff);
      expect(ev2.hunks).toEqual(updateRes.hunks);
      expect(
        applyHunkResolutions(ev2.before, [{ ...ev2.hunks[0]!, status: "rejected" }]),
      ).toBe(ev2.before);
    });

    test("hashline_edit emits diff.proposed on EventBus and returns unifiedDiff + hunks", async () => {
      const filePath = join(workspaceDir, "code.ts");
      const initialLines = Array.from({ length: 16 }, (_, i) => `const v${i + 1} = ${i + 1};`);
      const before = initialLines.join("\n") + "\n";
      await writeFile(filePath, before, "utf8");

      const tools = createBuiltinTools({ registry, fileTime, resultOffloader });
      registry.registerAll(tools);
      const readTool = registry.get("read")!;
      const editTool = registry.get("hashline_edit")!;
      const ctx = makeContext(workspaceDir, eventBus);

      const readRes = (await readTool.execute({ path: "code.ts" }, ctx)) as {
        lines: Array<{ line: number; hash: string; text: string }>;
      };

      const editRes = (await editTool.execute(
        {
          path: "code.ts",
          edits: [
            {
              anchor: `L2:${readRes.lines[1]!.hash}`,
              newContent: "const v2 = 200;",
            },
            {
              anchor: `L15:${readRes.lines[14]!.hash}`,
              newContent: "const v15 = 1500;",
            },
          ],
        },
        ctx,
      )) as {
        path: string;
        editsApplied: number;
        unifiedDiff: string;
        hunks: DiffHunk[];
      };

      const after = await readFile(filePath, "utf8");
      expect(editRes.editsApplied).toBe(2);
      expect(editRes.hunks).toHaveLength(2);
      expect(editRes.unifiedDiff).toContain("-const v2 = 2;");
      expect(editRes.unifiedDiff).toContain("+const v2 = 200;");
      expect(editRes.unifiedDiff).toContain("-const v15 = 15;");
      expect(editRes.unifiedDiff).toContain("+const v15 = 1500;");

      const diffEvents = events.filter((e) => e.type === "diff.proposed");
      expect(diffEvents).toHaveLength(1);
      const ev = diffEvents[0]!;
      if (ev.type !== "diff.proposed") throw new Error("unexpected type");
      expect(ev.sessionId).toBe("sess-diff");
      expect(ev.turnId).toBe("turn-diff");
      expect(ev.path).toBe(realpathSync(filePath));
      expect(ev.before).toBe(before);
      expect(ev.after).toBe(after);
      expect(ev.unifiedDiff).toBe(editRes.unifiedDiff);
      expect(ev.hunks).toEqual(editRes.hunks);

      // Verify per-hunk undo works directly with the emitted event hunks
      const onlySecondKept = applyHunkResolutions(ev.before, [
        { ...ev.hunks[0]!, status: "rejected" },
        { ...ev.hunks[1]!, status: "accepted" },
      ]);
      expect(onlySecondKept).toContain("const v2 = 2;");
      expect(onlySecondKept).toContain("const v15 = 1500;");
    });
  });
});
