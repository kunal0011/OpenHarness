import React, { useMemo } from "react";
import { Command } from "cmdk";
import {
  Activity,
  AppWindow,
  Bot,
  Clock,
  Code2,
  FileCode2,
  FileText,
  FolderOpen,
  GitCompare,
  Globe,
  Keyboard,
  LayoutGrid,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Plus,
  RotateCcw,
  Settings,
  Shield,
  Sparkles,
  Store,
} from "lucide-react";
import type {
  ActivityView,
  ApprovalMode,
  DesktopSessionRecord,
  LayoutPreset,
  WorkspaceTreeNode,
} from "../lib/types";
import {
  DEFAULT_KEYBINDINGS,
  formatShortcutHint,
  type KeybindingCommandId,
} from "../lib/keybindings";
import { Icon } from "./Icon";

/**
 * Canonical registry of every removed TitleBar / ActivityBar chrome action
 * guaranteed to live in `CommandPalette` (⌘K) — verified by `command-palette-coverage.test.ts`.
 */
export const PALETTE_REGISTERED_ACTIONS = [
  "new_thread",
  "new_window",
  "open_workspace",
  "toggle_sidebar",
  "toggle_inspector",
  "toggle_terminal",
  "open_code",
  "open_preview",
  "open_review",
  "focus_review",
  "reset_layout",
  "open_extensions",
  "open_environments",
  "open_automations",
  "open_tasks",
  "show_daemon_logs",
  "open_settings",
  "shortcuts_help",
] as const;

export type PaletteActionId = (typeof PALETTE_REGISTERED_ACTIONS)[number];

export interface CommandPaletteProps {
  open: boolean;
  files: readonly WorkspaceTreeNode[];
  sessions: readonly DesktopSessionRecord[];
  models: readonly string[];
  approvalModes: readonly ApprovalMode[];
  keybindings?: Partial<Record<KeybindingCommandId, string>>;
  isMac?: boolean;
  onClose: () => void;
  onNewThread: () => void;
  onNewWindow?: () => void;
  onPickWorkspace: () => void;
  onToggleSidebar: () => void;
  onToggleBottom: () => void;
  onToggleInspector: () => void;
  onTogglePreview?: () => void;
  onOpenCode?: () => void;
  onOpenReview?: () => void;
  onFocusReview?: () => void;
  onResetLayout?: () => void;
  onOpenTasks?: () => void;
  onShowDaemonLogs?: () => void;
  onSelectLayout: (preset: LayoutPreset) => void;
  onSelectView: (view: ActivityView) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenFile: (path: string) => void;
  onSelectModel: (modelId: string) => void;
  onSelectMode: (mode: ApprovalMode) => void;
}

function flattenFiles(
  nodes: readonly WorkspaceTreeNode[],
  acc: string[] = [],
): string[] {
  for (const node of nodes) {
    if (node.type === "file") {
      acc.push(node.path);
    } else if (node.children) {
      flattenFiles(node.children, acc);
    }
    if (acc.length >= 120) break;
  }
  return acc;
}

export function CommandPalette({
  open,
  files,
  sessions,
  models,
  approvalModes,
  keybindings,
  isMac = true,
  onClose,
  onNewThread,
  onNewWindow,
  onPickWorkspace,
  onToggleSidebar,
  onToggleBottom,
  onToggleInspector,
  onTogglePreview,
  onOpenCode,
  onOpenReview,
  onFocusReview,
  onResetLayout,
  onOpenTasks,
  onShowDaemonLogs,
  onSelectLayout,
  onSelectView,
  onSelectSession,
  onOpenFile,
  onSelectModel,
  onSelectMode,
}: CommandPaletteProps): React.JSX.Element | null {
  const flatFiles = useMemo(() => flattenFiles(files), [files]);

  if (!open) return null;

  const hint = (id: KeybindingCommandId) =>
    formatShortcutHint(
      keybindings?.[id] ?? DEFAULT_KEYBINDINGS[id].chord,
      isMac,
    );

  const run = (fn?: () => void) => {
    fn?.();
    onClose();
  };

  return (
    <div
      className="cmdk-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="cmdk-surface">
        <Command label="OpenHarness Command Palette">
          <Command.Input
            autoFocus
            className="cmdk-input"
            placeholder="Search threads, files, commands, views, or settings…"
          />
          <Command.List className="cmdk-list">
            <Command.Empty className="cmdk-empty">
              No matching commands, threads, or files.
            </Command.Empty>

            <Command.Group heading="Commands">
              <Command.Item data-action-id="new_thread" onSelect={() => run(onNewThread)}>
                <Icon icon={Plus} size="meta" />
                <span>New Agent Thread</span>
                <kbd className="kbd-chip">{hint("new_thread")}</kbd>
              </Command.Item>
              <Command.Item data-action-id="new_window" onSelect={() => run(onNewWindow)}>
                <Icon icon={AppWindow} size="meta" />
                <span>New Workspace Window</span>
              </Command.Item>
              <Command.Item data-action-id="open_workspace" onSelect={() => run(onPickWorkspace)}>
                <Icon icon={FolderOpen} size="meta" />
                <span>Open Workspace Folder…</span>
              </Command.Item>
              <Command.Item data-action-id="open_tasks" onSelect={() => run(onOpenTasks)}>
                <Icon icon={Activity} size="meta" />
                <span>Background Tasks</span>
              </Command.Item>
              <Command.Item
                data-action-id="reset_layout"
                onSelect={() => run(onResetLayout ?? (() => onSelectLayout("agent")))}
              >
                <Icon icon={RotateCcw} size="meta" />
                <span>Reset Layout</span>
              </Command.Item>
              <Command.Item
                data-action-id="show_daemon_logs"
                onSelect={() => run(onShowDaemonLogs ?? (() => onSelectView("settings")))}
              >
                <Icon icon={FileText} size="meta" />
                <span>Show Daemon Logs</span>
              </Command.Item>
              <Command.Item
                data-action-id="shortcuts_help"
                onSelect={() => run(() => onSelectView("settings"))}
              >
                <Icon icon={Keyboard} size="meta" />
                <span>Keyboard Shortcuts Help</span>
              </Command.Item>
            </Command.Group>

            <Command.Group heading="Views">
              <Command.Item data-action-id="toggle_sidebar" onSelect={() => run(onToggleSidebar)}>
                <Icon icon={PanelLeft} size="meta" />
                <span>Toggle Sidebar</span>
                <kbd className="kbd-chip">{hint("toggle_sidebar")}</kbd>
              </Command.Item>
              <Command.Item data-action-id="toggle_inspector" onSelect={() => run(onToggleInspector)}>
                <Icon icon={PanelRight} size="meta" />
                <span>Toggle Inspector</span>
                <kbd className="kbd-chip">{hint("toggle_inspector")}</kbd>
              </Command.Item>
              <Command.Item data-action-id="toggle_terminal" onSelect={() => run(onToggleBottom)}>
                <Icon icon={PanelBottom} size="meta" />
                <span>Toggle Terminal</span>
                <kbd className="kbd-chip">{hint("toggle_terminal")}</kbd>
              </Command.Item>
              <Command.Item
                data-action-id="open_code"
                onSelect={() => run(onOpenCode ?? onToggleInspector)}
              >
                <Icon icon={Code2} size="meta" />
                <span>Open Code</span>
              </Command.Item>
              <Command.Item
                data-action-id="open_preview"
                onSelect={() => run(onTogglePreview ?? onToggleInspector)}
              >
                <Icon icon={Globe} size="meta" />
                <span>Toggle Live App Browser Preview</span>
              </Command.Item>
              <Command.Item
                data-action-id="open_review"
                onSelect={() => run(onOpenReview ?? (() => onSelectLayout("review")))}
              >
                <Icon icon={GitCompare} size="meta" />
                <span>Review Changes</span>
                <kbd className="kbd-chip">{hint("open_review")}</kbd>
              </Command.Item>
              <Command.Item
                data-action-id="focus_review"
                onSelect={() => run(onFocusReview ?? (() => onSelectLayout("review")))}
              >
                <Icon icon={LayoutGrid} size="meta" />
                <span>Focus Review</span>
                <kbd className="kbd-chip">{hint("focus_review")}</kbd>
              </Command.Item>
            </Command.Group>

            <Command.Group heading="Settings">
              <Command.Item
                data-action-id="open_settings"
                onSelect={() => run(() => onSelectView("settings"))}
              >
                <Icon icon={Settings} size="meta" />
                <span>Open Settings</span>
                <kbd className="kbd-chip">{hint("open_settings")}</kbd>
              </Command.Item>
              <Command.Item
                data-action-id="open_extensions"
                onSelect={() => run(() => onSelectView("marketplace"))}
              >
                <Icon icon={Store} size="meta" />
                <span>Extensions &amp; Marketplace</span>
              </Command.Item>
              <Command.Item
                data-action-id="open_environments"
                onSelect={() => run(() => onSelectView("spaces"))}
              >
                <Icon icon={Globe} size="meta" />
                <span>Environments &amp; Spaces</span>
              </Command.Item>
              <Command.Item
                data-action-id="open_automations"
                onSelect={() => run(() => onSelectView("automations"))}
              >
                <Icon icon={Clock} size="meta" />
                <span>Automations &amp; Schedules</span>
              </Command.Item>
            </Command.Group>

            {sessions.length > 0 && (
              <Command.Group heading="Threads">
                {sessions.slice(0, 20).map((s) => (
                  <Command.Item
                    key={s.id}
                    onSelect={() => run(() => onSelectSession(s.id))}
                  >
                    <Icon icon={Sparkles} size="meta" />
                    <span>{s.title || "Untitled thread"}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {flatFiles.length > 0 && (
              <Command.Group heading="Workspace Files">
                {flatFiles.slice(0, 40).map((path) => (
                  <Command.Item
                    key={path}
                    onSelect={() => run(() => onOpenFile(path))}
                  >
                    <Icon icon={FileCode2} size="meta" />
                    <span>{path}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {models.length > 0 && (
              <Command.Group heading="Models">
                {models.map((m) => (
                  <Command.Item
                    key={m}
                    onSelect={() => run(() => onSelectModel(m))}
                  >
                    <Icon icon={Bot} size="meta" />
                    <span>Switch Model: {m}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            {approvalModes.length > 0 && (
              <Command.Group heading="Approval Modes">
                {approvalModes.map((am) => (
                  <Command.Item
                    key={am}
                    onSelect={() => run(() => onSelectMode(am))}
                  >
                    <Icon icon={Shield} size="meta" />
                    <span>Approval Mode: {am}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
          </Command.List>
        </Command>
      </div>
    </div>
  );
}
