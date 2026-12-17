import { useEffect, useRef } from "react";
import {
  getElectronDesktopBridge,
  listenDesktopDeepLinks,
  listenDesktopMenuCommands,
} from "../lib/desktop-bridge";
import { matchesKeybinding, type KeybindingCommandId } from "../lib/keybindings";
import type { SettingsCategoryId } from "../lib/settings-store";
import type {
  ApprovalMode,
  InspectorTab,
  InstallDeepLinkConfirmation,
  PlanMode,
} from "../lib/types";

export interface UseWorkbenchShortcutsOptions {
  keybindings: Record<KeybindingCommandId, string>;
  isMac: boolean;
  isRunning: boolean;
  hasAnyActiveTurn: boolean;
  confirmBeforeExit: boolean;
  planMode: PlanMode;
  mode: ApprovalMode;
  activeEditorPath?: string;
  activeInspectorTabId: string | null;
  onTogglePalette: () => void;
  onNewThread: () => void;
  onPickWorkspace: () => void;
  onSaveActiveFile: () => void;
  onCloseActiveTab: () => void;
  onToggleSidebar: () => void;
  onToggleTerminal: () => void;
  onSetBottomVisible: (visible: boolean) => void;
  onToggleInspector: () => void;
  onOpenInspector: (tab?: InspectorTab) => void;
  onCloseInspector: () => void;
  onEnablePreview: () => void;
  onToggleFocusReview: () => void;
  onResetFocusReview: () => void;
  onOpenSettings: (category?: SettingsCategoryId) => void;
  onCloseSettings: () => void;
  onToggleSettings: () => void;
  onCancelTurn: () => void;
  onCycleAccessMode: () => void;
  onSelectSession: (sessionId: string) => void;
  onOpenFile: (path: string) => void;
  onAttachFile: (path: string) => void;
  onInstallRequest: (payload: InstallDeepLinkConfirmation) => void;
  onRefreshWorkspace: () => void;
}

export function useWorkbenchShortcuts(opts: UseWorkbenchShortcutsOptions): void {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  // Sync Electron close guard & native OS progress bar
  useEffect(() => {
    const bridge = getElectronDesktopBridge();
    void bridge?.setCloseGuard?.({
      confirmBeforeExit: opts.confirmBeforeExit,
      hasActiveTurn: opts.hasAnyActiveTurn,
    });
  }, [opts.confirmBeforeExit, opts.hasAnyActiveTurn]);

  useEffect(() => {
    const bridge = getElectronDesktopBridge();
    void bridge?.setProgressBar?.(opts.isRunning ? 2 : -1);
  }, [opts.isRunning]);

  // Electron deep links, filesystem watch, notification clicks, file context actions, and ALL 20 MenuCommandIds
  useEffect(() => {
    const bridge = getElectronDesktopBridge();
    const unsubFs = bridge?.onWorkspaceFsChanged?.(() => {
      optsRef.current.onRefreshWorkspace();
    });
    const unsubDeepLink = listenDesktopDeepLinks((payload) => {
      optsRef.current.onInstallRequest(payload);
    });
    const unsubNotifClick = bridge?.onNotificationClicked?.((payload) => {
      if (payload?.sessionId) {
        optsRef.current.onSelectSession(payload.sessionId);
      }
    });
    const unsubFileAction = bridge?.onFileContextAction?.((payload) => {
      if (!payload?.relativePath) return;
      if (payload.action === "open") {
        optsRef.current.onOpenFile(payload.relativePath);
      } else if (payload.action === "attach") {
        optsRef.current.onAttachFile(payload.relativePath);
      } else if (payload.action === "diff") {
        optsRef.current.onOpenInspector("diffs");
      } else if (payload.action === "new-window") {
        void bridge?.openNewWindow?.(payload.relativePath);
      }
    });

    const unsubMenu = listenDesktopMenuCommands((cmd) => {
      const current = optsRef.current;
      switch (cmd) {
        case "command-palette":
          current.onTogglePalette();
          break;
        case "new-thread":
          current.onNewThread();
          break;
        case "new-window":
          void bridge?.openNewWindow?.();
          break;
        case "open-workspace":
          current.onPickWorkspace();
          break;
        case "save-file":
          current.onSaveActiveFile();
          break;
        case "close-tab":
          current.onCloseActiveTab();
          break;
        case "toggle-sidebar":
          current.onToggleSidebar();
          break;
        case "toggle-terminal":
          current.onToggleTerminal();
          break;
        case "toggle-inspector":
          current.onToggleInspector();
          break;
        case "toggle-preview":
          current.onCloseSettings();
          current.onEnablePreview();
          current.onOpenInspector("preview");
          break;
        case "layout-agent":
          current.onCloseSettings();
          current.onResetFocusReview();
          current.onCloseInspector();
          current.onSetBottomVisible(false);
          break;
        case "layout-ide":
          current.onCloseSettings();
          current.onResetFocusReview();
          current.onOpenInspector("code");
          current.onSetBottomVisible(true);
          break;
        case "layout-review":
          current.onCloseSettings();
          current.onOpenInspector("diffs");
          break;
        case "view-agent":
          current.onCloseSettings();
          break;
        case "view-explorer":
          current.onCloseSettings();
          current.onOpenInspector("code");
          break;
        case "view-git":
          current.onCloseSettings();
          current.onOpenInspector("diffs");
          break;
        case "view-marketplace":
          current.onOpenSettings("extensions");
          break;
        case "view-spaces":
          current.onOpenSettings("environments");
          break;
        case "view-automations":
          current.onOpenSettings("automations");
          break;
        case "view-settings":
          current.onOpenSettings("general");
          break;
      }
    });

    return () => {
      unsubFs?.();
      unsubDeepLink();
      unsubNotifClick?.();
      unsubFileAction?.();
      unsubMenu();
    };
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const current = optsRef.current;
      if (matchesKeybinding(e, current.keybindings.command_palette, current.isMac)) {
        e.preventDefault();
        current.onTogglePalette();
      } else if (matchesKeybinding(e, current.keybindings.new_thread, current.isMac)) {
        e.preventDefault();
        current.onNewThread();
      } else if (matchesKeybinding(e, current.keybindings.toggle_sidebar, current.isMac)) {
        e.preventDefault();
        current.onToggleSidebar();
      } else if (matchesKeybinding(e, current.keybindings.toggle_inspector, current.isMac)) {
        e.preventDefault();
        current.onToggleInspector();
      } else if (matchesKeybinding(e, current.keybindings.toggle_terminal, current.isMac)) {
        e.preventDefault();
        current.onToggleTerminal();
      } else if (matchesKeybinding(e, current.keybindings.open_review, current.isMac)) {
        e.preventDefault();
        current.onOpenInspector("diffs");
      } else if (matchesKeybinding(e, current.keybindings.focus_review, current.isMac)) {
        e.preventDefault();
        current.onToggleFocusReview();
      } else if (matchesKeybinding(e, current.keybindings.open_settings, current.isMac)) {
        e.preventDefault();
        current.onToggleSettings();
      } else if (matchesKeybinding(e, current.keybindings.stop_turn, current.isMac)) {
        if (current.isRunning) {
          e.preventDefault();
          current.onCancelTurn();
        }
      } else if (matchesKeybinding(e, current.keybindings.cycle_access_mode, current.isMac)) {
        e.preventDefault();
        current.onCycleAccessMode();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
