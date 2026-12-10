import { contextBridge, ipcRenderer } from "electron";
import type {
  DaemonConnectionInfo,
  DaemonLogEntry,
  InstallDeepLinkConfirmation,
} from "./daemon-supervisor";

export type MenuCommandId =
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

export interface WindowInfoPayload {
  platform: string;
  arch: string;
  electronVersion: string;
  isMaximized: boolean;
}

export interface HarnessDesktopApi {
  getDaemonConnection: () => Promise<DaemonConnectionInfo>;
  getDaemonLogs: () => Promise<DaemonLogEntry[]>;
  restartDaemon: (workspaceDir?: string) => Promise<DaemonConnectionInfo>;
  openWorkspaceDialog: () => Promise<string | null>;
  openExternal: (url: string) => Promise<boolean>;
  getWindowInfo: () => Promise<WindowInfoPayload>;
  controlWindow: (action: "minimize" | "maximize" | "close") => Promise<void>;
  onDeepLink: (cb: (payload: InstallDeepLinkConfirmation) => void) => () => void;
  onMenuCommand: (cb: (command: MenuCommandId) => void) => () => void;
  onDaemonLog: (cb: (entry: DaemonLogEntry) => void) => () => void;
  onDaemonStatus: (cb: (info: DaemonConnectionInfo) => void) => () => void;
}

function subscribeIpc<T>(
  channel: string,
  cb: (payload: T) => void,
): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: HarnessDesktopApi = {
  getDaemonConnection: () => ipcRenderer.invoke("daemon:connection"),
  getDaemonLogs: () => ipcRenderer.invoke("daemon:logs"),
  restartDaemon: (workspaceDir?: string) =>
    ipcRenderer.invoke("daemon:restart", workspaceDir),
  openWorkspaceDialog: () => ipcRenderer.invoke("dialog:open-workspace"),
  openExternal: (url: string) => ipcRenderer.invoke("shell:open-external", url),
  getWindowInfo: () => ipcRenderer.invoke("window:info"),
  controlWindow: (action) => ipcRenderer.invoke("window:control", action),
  onDeepLink: (cb) => subscribeIpc("deep-link://install-request", cb),
  onMenuCommand: (cb) => subscribeIpc("menu:command", cb),
  onDaemonLog: (cb) => subscribeIpc("daemon:log", cb),
  onDaemonStatus: (cb) => subscribeIpc("daemon:status", cb),
};

contextBridge.exposeInMainWorld("harnessDesktop", api);
