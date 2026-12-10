import type { DaemonLogRecord, InstallDeepLinkConfirmation } from "./types";

export interface DesktopDaemonConnection {
  daemonUrl: string;
  wsUrl?: string;
  daemonToken?: string;
  workspaceDir?: string;
  managed: boolean;
  pid?: number | null;
  status?: "starting" | "running" | "stopped" | "error";
}

export type DesktopMenuCommandId =
  | "command-palette"
  | "new-thread"
  | "open-workspace"
  | "save-file"
  | "close-tab"
  | "toggle-sidebar"
  | "toggle-terminal"
  | "toggle-inspector"
  | "layout-agent"
  | "layout-ide"
  | "layout-review"
  | "view-agent"
  | "view-explorer"
  | "view-git"
  | "view-marketplace"
  | "view-spaces"
  | "view-automations"
  | "view-settings";

export interface DesktopWindowInfo {
  platform: string;
  arch: string;
  electronVersion?: string;
  isMaximized?: boolean;
}

export interface HarnessDesktopPreloadBridge {
  getDaemonConnection: () => Promise<DesktopDaemonConnection>;
  getDaemonLogs?: () => Promise<DaemonLogRecord[]>;
  restartDaemon?: (workspaceDir?: string) => Promise<DesktopDaemonConnection>;
  openWorkspaceDialog?: () => Promise<string | null>;
  openExternal?: (url: string) => Promise<boolean>;
  getWindowInfo?: () => Promise<DesktopWindowInfo>;
  controlWindow?: (action: "minimize" | "maximize" | "close") => Promise<void>;
  onDeepLink?: (cb: (payload: InstallDeepLinkConfirmation) => void) => () => void;
  onMenuCommand?: (cb: (command: DesktopMenuCommandId) => void) => () => void;
  onDaemonLog?: (cb: (entry: DaemonLogRecord) => void) => () => void;
  onDaemonStatus?: (cb: (info: DesktopDaemonConnection) => void) => () => void;
}

export function getElectronDesktopBridge(): HarnessDesktopPreloadBridge | null {
  const g = globalThis as unknown as {
    harnessDesktop?: HarnessDesktopPreloadBridge;
    window?: { harnessDesktop?: HarnessDesktopPreloadBridge };
  };
  return g.harnessDesktop ?? g.window?.harnessDesktop ?? null;
}

export function isElectronDesktop(): boolean {
  return getElectronDesktopBridge() !== null;
}

export async function fetchDesktopDaemonConnection(
  bridgeOverride?: HarnessDesktopPreloadBridge | null,
): Promise<DesktopDaemonConnection | null> {
  const bridge = bridgeOverride ?? getElectronDesktopBridge();
  if (!bridge) {
    return null;
  }
  try {
    const conn = await bridge.getDaemonConnection();
    if (conn && typeof conn.daemonUrl === "string" && conn.daemonUrl.trim()) {
      return {
        daemonUrl: conn.daemonUrl.trim(),
        wsUrl: conn.wsUrl,
        daemonToken: conn.daemonToken,
        workspaceDir: conn.workspaceDir,
        managed: Boolean(conn.managed),
        pid: conn.pid,
        status: conn.status,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function pickWorkspaceDirectory(
  bridgeOverride?: HarnessDesktopPreloadBridge | null,
): Promise<string | null> {
  const bridge = bridgeOverride ?? getElectronDesktopBridge();
  if (!bridge?.openWorkspaceDialog) {
    return null;
  }
  try {
    return await bridge.openWorkspaceDialog();
  } catch {
    return null;
  }
}

export async function fetchDesktopWindowInfo(
  bridgeOverride?: HarnessDesktopPreloadBridge | null,
): Promise<DesktopWindowInfo> {
  const bridge = bridgeOverride ?? getElectronDesktopBridge();
  if (!bridge?.getWindowInfo) {
    return {
      platform:
        typeof navigator !== "undefined" &&
        navigator.userAgent.toLowerCase().includes("mac")
          ? "darwin"
          : "linux",
      arch: "arm64",
    };
  }
  try {
    return await bridge.getWindowInfo();
  } catch {
    return { platform: "darwin", arch: "arm64" };
  }
}

export function listenDesktopDeepLinks(
  onInstallRequest: (confirmation: InstallDeepLinkConfirmation) => void,
  bridgeOverride?: HarnessDesktopPreloadBridge | null,
): () => void {
  const bridge = bridgeOverride ?? getElectronDesktopBridge();
  if (!bridge?.onDeepLink) {
    return () => {};
  }
  return bridge.onDeepLink((payload) => {
    if (payload && typeof payload.id === "string" && payload.id.trim()) {
      onInstallRequest(payload);
    }
  });
}

export function listenDesktopMenuCommands(
  onCommand: (cmd: DesktopMenuCommandId) => void,
  bridgeOverride?: HarnessDesktopPreloadBridge | null,
): () => void {
  const bridge = bridgeOverride ?? getElectronDesktopBridge();
  if (!bridge?.onMenuCommand) {
    return () => {};
  }
  return bridge.onMenuCommand(onCommand);
}
