import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CommandPalette,
  PALETTE_REGISTERED_ACTIONS,
} from "../components/CommandPalette";

describe("CommandPalette (⌘K) 100% Chrome Action Coverage (E09-S04)", () => {
  test("every registered workbench & removed TitleBar/ActivityBar action exists in CommandPalette", () => {
    const html = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: true,
        files: [
          {
            name: "src",
            path: "src",
            type: "dir",
            children: [{ name: "App.tsx", path: "src/App.tsx", type: "file" }],
          },
        ],
        sessions: [
          {
            id: "s1",
            title: "Main Thread",
            channel: "web",
            workspaceDir: "/tmp/demo",
            headEntryId: null,
            createdAt: 1,
            updatedAt: 2,
            metadata: null,
          },
        ],
        models: ["anthropic/claude-sonnet-4-6"],
        approvalModes: ["manual", "agent_auto", "full_auto"],
        keybindings: {
          toggle_terminal: "Mod+Shift+T",
        },
        isMac: true,
        onClose: () => {},
        onNewThread: () => {},
        onNewWindow: () => {},
        onPickWorkspace: () => {},
        onToggleSidebar: () => {},
        onToggleBottom: () => {},
        onToggleInspector: () => {},
        onTogglePreview: () => {},
        onOpenCode: () => {},
        onOpenReview: () => {},
        onFocusReview: () => {},
        onResetLayout: () => {},
        onOpenTasks: () => {},
        onShowDaemonLogs: () => {},
        onSelectLayout: () => {},
        onSelectView: () => {},
        onSelectSession: () => {},
        onOpenFile: () => {},
        onSelectModel: () => {},
        onSelectMode: () => {},
      }),
    );

    expect(PALETTE_REGISTERED_ACTIONS.length).toBeGreaterThanOrEqual(18);
    for (const actionId of PALETTE_REGISTERED_ACTIONS) {
      expect(
        html,
        `Missing CommandPalette item for action "${actionId}"`,
      ).toContain(`data-action-id="${actionId}"`);
    }

    // Verify custom keybinding reflection in ⌘K badge
    expect(html).toContain("⌘⇧T");
    // Verify grouped sections
    expect(html).toContain("Commands");
    expect(html).toContain("Views");
    expect(html).toContain("Settings");
    expect(html).toContain("Threads");
    expect(html).toContain("Workspace Files");
  });
});
