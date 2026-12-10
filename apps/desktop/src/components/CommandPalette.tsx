import React, { useMemo } from "react";
import { Command } from "cmdk";
import {
  Bot,
  Columns2,
  FileCode2,
  FolderOpen,
  GitCompare,
  Globe,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Plus,
  Shield,
  Sliders,
  Sparkles,
  AppWindow,
} from "lucide-react";
import type {
  ActivityView,
  ApprovalMode,
  DesktopSessionRecord,
  LayoutPreset,
  WorkspaceTreeNode,
} from "../lib/types";

export interface CommandPaletteProps {
  open: boolean;
  files: readonly WorkspaceTreeNode[];
  sessions: readonly DesktopSessionRecord[];
  models: readonly string[];
  approvalModes: readonly ApprovalMode[];
  onClose: () => void;
  onNewThread: () => void;
  onNewWindow?: () => void;
  onPickWorkspace: () => void;
  onToggleSidebar: () => void;
  onToggleBottom: () => void;
  onToggleInspector: () => void;
  onTogglePreview?: () => void;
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
  onClose,
  onNewThread,
  onNewWindow,
  onPickWorkspace,
  onToggleSidebar,
  onToggleBottom,
  onToggleInspector,
  onTogglePreview,
  onSelectLayout,
  onSelectView,
  onSelectSession,
  onOpenFile,
  onSelectModel,
  onSelectMode,
}: CommandPaletteProps): React.JSX.Element | null {
  const flatFiles = useMemo(() => flattenFiles(files), [files]);

  if (!open) return null;

  const run = (fn: () => void) => {
    fn();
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
    >
      <div className="cmdk-surface">
        <Command label="Harness Command Palette">
          <Command.Input
            autoFocus
            className="cmdk-input"
            placeholder="Type a command, file name, model, or thread…"
          />
          <Command.List className="cmdk-list">
            <Command.Empty className="cmdk-empty">
              No matching commands or files.
            </Command.Empty>

            <Command.Group heading="Actions">
              <Command.Item onSelect={() => run(onNewThread)}>
                <Plus size={14} />
                <span>New Agent Thread</span>
                <kbd className="kbd-chip">⌘N</kbd>
              </Command.Item>
              {onNewWindow && (
                <Command.Item onSelect={() => run(onNewWindow)}>
                  <AppWindow size={14} />
                  <span>New Workspace Window</span>
                  <kbd className="kbd-chip">⌘⇧N</kbd>
                </Command.Item>
              )}
              <Command.Item onSelect={() => run(onPickWorkspace)}>
                <FolderOpen size={14} />
                <span>Open Workspace Folder…</span>
                <kbd className="kbd-chip">⌘O</kbd>
              </Command.Item>
              <Command.Item onSelect={() => run(onToggleSidebar)}>
                <PanelLeft size={14} />
                <span>Toggle Sidebar</span>
                <kbd className="kbd-chip">⌘B</kbd>
              </Command.Item>
              <Command.Item onSelect={() => run(onToggleBottom)}>
                <PanelBottom size={14} />
                <span>Toggle Integrated PTY Terminal</span>
                <kbd className="kbd-chip">⌘J</kbd>
              </Command.Item>
              <Command.Item onSelect={() => run(onToggleInspector)}>
                <PanelRight size={14} />
                <span>Toggle Right Inspector (Diffs / Canvas / Checkpoints)</span>
                <kbd className="kbd-chip">⌘⇧I</kbd>
              </Command.Item>
              {onTogglePreview && (
                <Command.Item onSelect={() => run(onTogglePreview)}>
                  <Globe size={14} />
                  <span>Toggle Live App Browser Preview</span>
                  <kbd className="kbd-chip">⌘⇧P</kbd>
                </Command.Item>
              )}
            </Command.Group>

            <Command.Group heading="Layouts & Views">
              <Command.Item onSelect={() => run(() => onSelectLayout("agent"))}>
                <Bot size={14} />
                <span>Layout: Agent HQ</span>
                <kbd className="kbd-chip">⌘1</kbd>
              </Command.Item>
              <Command.Item onSelect={() => run(() => onSelectLayout("ide"))}>
                <Columns2 size={14} />
                <span>Layout: IDE Split (Editor + Agent)</span>
                <kbd className="kbd-chip">⌘2</kbd>
              </Command.Item>
              <Command.Item onSelect={() => run(() => onSelectLayout("review"))}>
                <GitCompare size={14} />
                <span>Layout: Diff &amp; Review</span>
                <kbd className="kbd-chip">⌘3</kbd>
              </Command.Item>
              <Command.Item onSelect={() => run(() => onSelectView("marketplace"))}>
                <Sparkles size={14} />
                <span>View: Marketplace &amp; Skills</span>
              </Command.Item>
              <Command.Item onSelect={() => run(() => onSelectView("spaces"))}>
                <Sparkles size={14} />
                <span>View: Remote Cloud Spaces</span>
              </Command.Item>
              <Command.Item onSelect={() => run(() => onSelectView("automations"))}>
                <Sparkles size={14} />
                <span>View: Cron Automations</span>
              </Command.Item>
              <Command.Item onSelect={() => run(() => onSelectView("settings"))}>
                <Sliders size={14} />
                <span>View: Settings &amp; Providers</span>
              </Command.Item>
            </Command.Group>

            {flatFiles.length > 0 && (
              <Command.Group heading="Workspace Files">
                {flatFiles.map((filePath) => (
                  <Command.Item
                    key={filePath}
                    value={`file:${filePath}`}
                    onSelect={() => run(() => onOpenFile(filePath))}
                  >
                    <FileCode2 size={14} />
                    <span>{filePath}</span>
                  </Command.Item>
                ))}
              </Command.Group>
            )}

            <Command.Group heading="Models">
              {models.map((id) => (
                <Command.Item
                  key={id}
                  value={`model:${id}`}
                  onSelect={() => run(() => onSelectModel(id))}
                >
                  <Sparkles size={14} />
                  <span>Switch Model → {id}</span>
                </Command.Item>
              ))}
            </Command.Group>

            <Command.Group heading="Approval Modes">
              {approvalModes.map((m) => (
                <Command.Item
                  key={m}
                  value={`mode:${m}`}
                  onSelect={() => run(() => onSelectMode(m))}
                >
                  <Shield size={14} />
                  <span>Approval Mode → {m}</span>
                </Command.Item>
              ))}
            </Command.Group>

            {sessions.length > 0 && (
              <Command.Group heading="Threads">
                {sessions.map((s) => (
                  <Command.Item
                    key={s.id}
                    value={`session:${s.title ?? s.id}`}
                    onSelect={() => run(() => onSelectSession(s.id))}
                  >
                    <Bot size={14} />
                    <span>{s.title ?? s.id}</span>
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
