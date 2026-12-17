import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  DaemonConnectionInfo,
  DaemonLogEntry,
  InstallDeepLinkConfirmation,
} from "./daemon-supervisor";
import type { ProviderSecretStatus } from "./secret-vault";

export type MenuCommandId =
  | "command-palette"
  | "new-thread"
  | "new-window"
  | "open-workspace"
  | "save-file"
  | "close-tab"
  | "toggle-sidebar"
  | "toggle-terminal"
  | "toggle-inspector"
  | "toggle-preview"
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

export interface FileContextMenuPayload {
  relativePath: string;
  isDir: boolean;
  workspaceDir: string;
}

export interface FileContextActionPayload {
  action: "open" | "attach" | "diff" | "new-window";
  relativePath: string;
}

export interface NativeNotificationPayload {
  title: string;
  body: string;
  sessionId?: string;
  urgent?: boolean;
}

export interface WorkspaceChangePayload {
  workspaceDir: string;
  paths: string[];
}

export interface HarnessDesktopApi {
  getDaemonConnection: () => Promise<DaemonConnectionInfo>;
  getDaemonLogs: () => Promise<DaemonLogEntry[]>;
  restartDaemon: (workspaceDir?: string) => Promise<DaemonConnectionInfo>;
  openWorkspaceDialog: () => Promise<string | null>;
  openExternal: (url: string) => Promise<boolean>;
  getWindowInfo: () => Promise<WindowInfoPayload>;
  controlWindow: (action: "minimize" | "maximize" | "close") => Promise<void>;
  openNewWindow: (workspaceDir?: string) => Promise<void>;
  getRecentWorkspaces: () => Promise<string[]>;
  registerRecentWorkspace: (dir: string) => Promise<string[]>;
  watchWorkspace: (workspaceDir: string) => Promise<void>;
  inspectLocalPath: (
    targetPath: string,
  ) => Promise<{ exists: boolean; isDir: boolean; path: string } | null>;
  getPathForFile: (file: File) => string;

  listProviderSecrets: () => Promise<{
    available: boolean;
    secrets: ProviderSecretStatus[];
  }>;
  setProviderSecret: (
    envVar: string,
    value: string,
  ) => Promise<ProviderSecretStatus>;
  deleteProviderSecret: (envVar: string) => Promise<boolean>;

  getGlobalShortcut: () => Promise<string>;
  setGlobalShortcut: (
    accelerator: string,
  ) => Promise<{ ok: boolean; accelerator: string; error?: string }>;
  setNativeTheme: (source: "dark" | "light" | "system") => Promise<void>;
  setCloseGuard: (payload: { confirmBeforeExit: boolean; hasActiveTurn: boolean }) => Promise<void>;
  updateOllamaHost: (host: string) => Promise<{ ok: boolean; error?: string }>;
  readKeybindings: () => Promise<Record<string, unknown> | null>;

  showNotification: (payload: NativeNotificationPayload) => Promise<void>;
  setProgressBar: (progress: number) => Promise<void>;
  showFileContextMenu: (payload: FileContextMenuPayload) => Promise<void>;
  revealInFinder: (
    targetPath: string,
    workspaceDir?: string,
  ) => Promise<boolean>;
  copyToClipboard: (text: string) => Promise<void>;

  onDeepLink: (cb: (payload: InstallDeepLinkConfirmation) => void) => () => void;
  onMenuCommand: (cb: (command: MenuCommandId) => void) => () => void;
  onDaemonLog: (cb: (entry: DaemonLogEntry) => void) => () => void;
  onDaemonStatus: (cb: (info: DaemonConnectionInfo) => void) => () => void;
  onWorkspaceFsChanged: (
    cb: (payload: WorkspaceChangePayload) => void,
  ) => () => void;
  onFileContextAction: (
    cb: (payload: FileContextActionPayload) => void,
  ) => () => void;
  onNotificationClicked: (
    cb: (payload: { sessionId?: string }) => void,
  ) => () => void;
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
  openNewWindow: (workspaceDir?: string) =>
    ipcRenderer.invoke("window:new", workspaceDir),
  getRecentWorkspaces: () => ipcRenderer.invoke("workspace:recent"),
  registerRecentWorkspace: (dir: string) =>
    ipcRenderer.invoke("workspace:add-recent", dir),
  watchWorkspace: (workspaceDir: string) =>
    ipcRenderer.invoke("workspace:watch", workspaceDir),
  inspectLocalPath: (targetPath: string) =>
    ipcRenderer.invoke("workspace:inspect-path", targetPath),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },

  listProviderSecrets: () => ipcRenderer.invoke("secrets:list"),
  setProviderSecret: (envVar: string, value: string) =>
    ipcRenderer.invoke("secrets:set", envVar, value),
  deleteProviderSecret: (envVar: string) =>
    ipcRenderer.invoke("secrets:delete", envVar),

  getGlobalShortcut: () => ipcRenderer.invoke("shortcut:get"),
  setGlobalShortcut: (accelerator: string) =>
    ipcRenderer.invoke("shortcut:set", accelerator),
  setNativeTheme: (source: "dark" | "light" | "system") =>
    ipcRenderer.invoke("theme:set", source),
  setCloseGuard: (payload) =>
    ipcRenderer.invoke("window:set-close-guard", payload),
  updateOllamaHost: (host: string) =>
    ipcRenderer.invoke("settings:updateOllamaHost", host),
  readKeybindings: () => ipcRenderer.invoke("keybindings:read"),

  showNotification: (payload) => ipcRenderer.invoke("native:notify", payload),
  setProgressBar: (progress) => ipcRenderer.invoke("native:progress", progress),
  showFileContextMenu: (payload) =>
    ipcRenderer.invoke("native:file-context-menu", payload),
  revealInFinder: (targetPath, workspaceDir) =>
    ipcRenderer.invoke("native:reveal-in-finder", targetPath, workspaceDir),
  copyToClipboard: (text) =>
    ipcRenderer.invoke("native:copy-clipboard", text),

  onDeepLink: (cb) => subscribeIpc("deep-link://install-request", cb),
  onMenuCommand: (cb) => subscribeIpc("menu:command", cb),
  onDaemonLog: (cb) => subscribeIpc("daemon:log", cb),
  onDaemonStatus: (cb) => subscribeIpc("daemon:status", cb),
  onWorkspaceFsChanged: (cb) => subscribeIpc("workspace:fs-changed", cb),
  onFileContextAction: (cb) => subscribeIpc("native:file-context-action", cb),
  onNotificationClicked: (cb) =>
    subscribeIpc("native:notification-clicked", cb),
};

contextBridge.exposeInMainWorld("harnessDesktop", api);
