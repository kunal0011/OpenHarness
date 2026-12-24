import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  safeStorage,
  screen,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DaemonSupervisor,
  parseHarnessDeepLink,
  type InstallDeepLinkConfirmation,
} from "./daemon-supervisor";
import type {
  FileContextMenuPayload,
  MenuCommandId,
  NativeNotificationPayload,
} from "./preload";
import { SecretVault } from "./secret-vault";
import {
  DEFAULT_GLOBAL_SHORTCUT,
  WindowStateStore,
  clampBoundsToDisplays,
} from "./window-state";
import { WorkspaceWatcher } from "./workspace-watcher";

const windows = new Set<BrowserWindow>();
const windowWorkspaceOverrides = new Map<number, string>();
const windowWatchers = new Map<number, WorkspaceWatcher>();
const windowCloseGuards = new Map<
  number,
  { confirmBeforeExit: boolean; hasActiveTurn: boolean }
>();
let primaryWindow: BrowserWindow | null = null;
let supervisor: DaemonSupervisor | null = null;
let secretVault: SecretVault | null = null;
let windowState: WindowStateStore | null = null;
let workspaceWatcher: WorkspaceWatcher | null = null;
let tray: Tray | null = null;
let pendingDeepLinks: InstallDeepLinkConfirmation[] = [];
let registeredShortcut = "";
let unreadBadges = 0;

function stopAllWindowWatchers(): void {
  workspaceWatcher?.stop();
  for (const watcher of windowWatchers.values()) {
    watcher.stop();
  }
  windowWatchers.clear();
}

async function hotReloadDaemonSecrets(): Promise<void> {
  if (!supervisor || !secretVault) return;
  const conn = supervisor.getConnectionInfo();
  if (!conn.daemonUrl) return;
  const env = secretVault.resolveEnvOverrides();
  try {
    await fetch(`${conn.daemonUrl.replace(/\/+$/, "")}/api/secrets/reload`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(conn.daemonToken ? { authorization: `Bearer ${conn.daemonToken}` } : {}),
        ...(conn.uiCapToken ? { "x-harness-ui-cap": conn.uiCapToken } : {}),
      },
      body: JSON.stringify({ env }),
    });
  } catch {
    // Daemon may not yet expose /api/secrets/reload; vault persists for next restart
  }
}

function resolveRepoRoot(): string {
  const envRoot = process.env.HARNESS_WORKSPACE_DIR?.trim();
  if (envRoot && existsSync(envRoot)) {
    return envRoot;
  }
  const appRoot = app.getAppPath();
  const repoCandidate = path.resolve(appRoot, "..", "..");
  if (
    existsSync(path.join(repoCandidate, "packages", "cli", "src", "index.ts"))
  ) {
    return repoCandidate;
  }
  return process.cwd();
}

function getTargetWindow(): BrowserWindow | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  if (primaryWindow && !primaryWindow.isDestroyed()) return primaryWindow;
  for (const win of windows) {
    if (!win.isDestroyed()) return win;
  }
  return null;
}

function broadcastAll(channel: string, payload: unknown): void {
  for (const win of windows) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function sendMenuCommand(command: MenuCommandId): void {
  const win = getTargetWindow();
  win?.webContents.send("menu:command", command);
}

function focusOrSummonWindow(): void {
  const win = getTargetWindow();
  if (!win) {
    void createMainWindow();
    return;
  }
  if (win.isMinimized()) {
    win.restore();
  }
  if (!win.isVisible()) {
    win.show();
  }
  win.focus();
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
}

function forwardDeepLink(uri: string): void {
  const parsed = parseHarnessDeepLink(uri);
  if (!parsed) {
    return;
  }
  const win = getTargetWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send("deep-link://install-request", parsed);
    focusOrSummonWindow();
  } else {
    pendingDeepLinks.push(parsed);
  }
}

function refreshDockAndTrayMenus(): void {
  const recents = windowState?.getRecentWorkspaces() ?? [];
  const conn = supervisor?.getConnectionInfo();
  const daemonLabel = conn
    ? `Daemon: ${conn.status} (${conn.daemonUrl})`
    : "Daemon: stopped";

  const recentSubmenu: MenuItemConstructorOptions[] =
    recents.length === 0
      ? [{ label: "No recent workspaces", enabled: false }]
      : recents.map((dir) => ({
          label: `${path.basename(dir)} — ${dir}`,
          click: () => {
            void createMainWindow({ workspaceDir: dir });
          },
        }));

  if (process.platform === "darwin" && app.dock) {
    const dockMenu = Menu.buildFromTemplate([
      {
        label: "New Workspace Window",
        click: () => {
          void createMainWindow();
        },
      },
      {
        label: "Recent Workspaces",
        submenu: recentSubmenu,
      },
      { type: "separator" },
      {
        label: "Open Command Palette",
        click: () => {
          focusOrSummonWindow();
          sendMenuCommand("command-palette");
        },
      },
    ]);
    app.dock.setMenu(dockMenu);
  }

  if (tray && !tray.isDestroyed()) {
    const trayMenu = Menu.buildFromTemplate([
      { label: daemonLabel, enabled: false },
      { type: "separator" },
      {
        label: "Show OpenHarness",
        click: () => focusOrSummonWindow(),
      },
      {
        label: "Command Palette…",
        click: () => {
          focusOrSummonWindow();
          sendMenuCommand("command-palette");
        },
      },
      {
        label: "New Workspace Window",
        click: () => {
          void createMainWindow();
        },
      },
      {
        label: "Recent Workspaces",
        submenu: recentSubmenu,
      },
      { type: "separator" },
      {
        label: "Restart Local Daemon",
        click: () => {
          void supervisor?.restart();
        },
      },
      {
        label: "Settings…",
        click: () => {
          focusOrSummonWindow();
          sendMenuCommand("view-settings");
        },
      },
      { type: "separator" },
      { role: "quit" },
    ]);
    tray.setContextMenu(trayMenu);
    tray.setToolTip(`OpenHarness — ${daemonLabel}`);
  }
}

function setupTray(): void {
  const appRoot = app.getAppPath();
  const iconCandidates = [
    path.join(appRoot, "resources", "icons", "32x32.png"),
    path.join(appRoot, "resources", "icons", "icon.png"),
  ];
  const iconPath = iconCandidates.find((p) => existsSync(p));
  if (!iconPath) return;

  try {
    const baseImg = nativeImage.createFromPath(iconPath);
    const resized = baseImg.resize({ width: 18, height: 18 });
    if (process.platform === "darwin") {
      resized.setTemplateImage(true);
    }
    tray = new Tray(resized);
    tray.on("click", () => {
      focusOrSummonWindow();
    });
    refreshDockAndTrayMenus();
  } catch {
    tray = null;
  }
}

function applyGlobalShortcut(accelerator: string): {
  ok: boolean;
  accelerator: string;
  error?: string;
} {
  if (registeredShortcut) {
    try {
      globalShortcut.unregister(registeredShortcut);
    } catch {
      // Ignore unregister errors
    }
    registeredShortcut = "";
  }

  const trimmed = accelerator.trim();
  if (!trimmed || trimmed.toLowerCase() === "disabled") {
    windowState?.setGlobalShortcut("");
    return { ok: true, accelerator: "" };
  }

  try {
    const success = globalShortcut.register(trimmed, () => {
      const win = getTargetWindow();
      if (win && win.isFocused()) {
        win.webContents.send("menu:command", "command-palette");
      } else {
        focusOrSummonWindow();
      }
    });
    if (!success) {
      return {
        ok: false,
        accelerator: trimmed,
        error: `Shortcut ${trimmed} is already claimed by another app.`,
      };
    }
    registeredShortcut = trimmed;
    windowState?.setGlobalShortcut(trimmed);
    return { ok: true, accelerator: trimmed };
  } catch (err) {
    return {
      ok: false,
      accelerator: trimmed,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildApplicationMenu(): void {
  const isMac = process.platform === "darwin";

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              {
                label: "Settings…",
                accelerator: "CmdOrCtrl+,",
                click: () => sendMenuCommand("view-settings"),
              },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "New Agent Thread",
          accelerator: "CmdOrCtrl+N",
          click: () => sendMenuCommand("new-thread"),
        },
        {
          label: "New Workspace Window",
          accelerator: "CmdOrCtrl+Shift+N",
          click: () => {
            void createMainWindow();
          },
        },
        {
          label: "Open Workspace Folder…",
          accelerator: "CmdOrCtrl+O",
          click: () => sendMenuCommand("open-workspace"),
        },
        { type: "separator" },
        {
          label: "Save Active File",
          accelerator: "CmdOrCtrl+S",
          click: () => sendMenuCommand("save-file"),
        },
        {
          label: "Close Editor Tab",
          accelerator: "CmdOrCtrl+W",
          click: () => sendMenuCommand("close-tab"),
        },
        ...(isMac
          ? []
          : [{ type: "separator" as const }, { role: "quit" as const }]),
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        {
          label: "Command Palette…",
          accelerator: "CmdOrCtrl+K",
          click: () => sendMenuCommand("command-palette"),
        },
        { type: "separator" },
        {
          label: "Toggle Sidebar",
          accelerator: "CmdOrCtrl+B",
          click: () => sendMenuCommand("toggle-sidebar"),
        },
        {
          label: "Toggle Terminal",
          accelerator: "CmdOrCtrl+J",
          click: () => sendMenuCommand("toggle-terminal"),
        },
        {
          label: "Toggle Inspector",
          accelerator: "CmdOrCtrl+Shift+I",
          click: () => sendMenuCommand("toggle-inspector"),
        },
        {
          label: "Toggle Live Browser Preview",
          accelerator: "CmdOrCtrl+Shift+P",
          click: () => sendMenuCommand("toggle-preview"),
        },
        { type: "separator" },
        {
          label: "Layout: Agent HQ",
          accelerator: "CmdOrCtrl+1",
          click: () => sendMenuCommand("layout-agent"),
        },
        {
          label: "Layout: IDE Split",
          accelerator: "CmdOrCtrl+2",
          click: () => sendMenuCommand("layout-ide"),
        },
        {
          label: "Layout: Diff & Review",
          accelerator: "CmdOrCtrl+3",
          click: () => sendMenuCommand("layout-review"),
        },
        { type: "separator" },
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Workbench",
      submenu: [
        { label: "Agent HQ", click: () => sendMenuCommand("view-agent") },
        { label: "File Explorer", click: () => sendMenuCommand("view-explorer") },
        { label: "Source Control & Diffs", click: () => sendMenuCommand("view-git") },
        {
          label: "Marketplace & Skills",
          click: () => sendMenuCommand("view-marketplace"),
        },
        { label: "Remote Spaces", click: () => sendMenuCommand("view-spaces") },
        { label: "Automations", click: () => sendMenuCommand("view-automations") },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac ? [{ role: "front" as const }] : []),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function isTrustedSenderUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== "string") {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const devRendererUrl = process.env.HARNESS_RENDERER_URL?.trim();
  if (devRendererUrl) {
    try {
      const devOrigin = new URL(devRendererUrl).origin;
      if (parsed.origin === devOrigin) {
        return true;
      }
    } catch {
      // Ignore malformed HARNESS_RENDERER_URL
    }
  }
  if (parsed.protocol === "file:") {
    try {
      const appDistDir = path.resolve(app.getAppPath(), "dist");
      const filePath = path.resolve(decodeURIComponent(parsed.pathname));
      return (
        filePath === appDistDir ||
        filePath.startsWith(`${appDistDir}${path.sep}`)
      );
    } catch {
      return false;
    }
  }
  return false;
}

function handleTrustedIpc<Args extends unknown[], Ret>(
  channel: string,
  handler: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Ret | Promise<Ret>,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    const senderUrl = event.senderFrame?.url;
    if (!isTrustedSenderUrl(senderUrl)) {
      throw new Error(`Untrusted IPC sender origin for "${channel}"`);
    }
    return handler(event, ...(args as Args));
  });
}

function registerIpcHandlers(): void {
  handleTrustedIpc("daemon:connection", (event) => {
    const base = supervisor?.getConnectionInfo();
    if (!base) return undefined;
    const win = BrowserWindow.fromWebContents(event.sender);
    const overrideDir = win ? windowWorkspaceOverrides.get(win.id) : undefined;
    return overrideDir ? { ...base, workspaceDir: overrideDir } : base;
  });

  handleTrustedIpc("daemon:logs", () => supervisor?.getLogs() ?? []);

  handleTrustedIpc("daemon:restart", async (_event, workspaceDir?: string) => {
    if (!supervisor) {
      throw new Error("Daemon supervisor is not initialized");
    }
    const next = await supervisor.restart(workspaceDir);
    refreshDockAndTrayMenus();
    return next;
  });

  handleTrustedIpc("dialog:open-workspace", async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const dialogOptions: Electron.OpenDialogOptions = {
      title: "Select Workspace Folder",
      properties: ["openDirectory", "createDirectory"],
    };
    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    const chosen = result.filePaths[0] ?? null;
    if (chosen) {
      windowState?.addRecentWorkspace(chosen);
      refreshDockAndTrayMenus();
    }
    return chosen;
  });

  handleTrustedIpc("shell:open-external", async (_event, rawUrl: string) => {
    if (
      typeof rawUrl === "string" &&
      (rawUrl.startsWith("https://") || rawUrl.startsWith("http://"))
    ) {
      await shell.openExternal(rawUrl);
      return true;
    }
    return false;
  });

  handleTrustedIpc("window:info", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return {
      platform: process.platform,
      arch: process.arch,
      electronVersion: process.versions.electron,
      isMaximized: win?.isMaximized() ?? false,
    };
  });

  handleTrustedIpc(
    "window:control",
    (event, action: "minimize" | "maximize" | "close") => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return;
      if (action === "minimize") win.minimize();
      if (action === "maximize") {
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
      }
      if (action === "close") win.close();
    },
  );

  handleTrustedIpc("window:new", async (_event, workspaceDir?: string) => {
    await createMainWindow({
      ...(workspaceDir ? { workspaceDir } : {}),
    });
  });

  handleTrustedIpc("workspace:recent", () => {
    return windowState?.getRecentWorkspaces() ?? [];
  });

  handleTrustedIpc("workspace:add-recent", (_event, dir: string) => {
    const updated = windowState?.addRecentWorkspace(dir) ?? [];
    refreshDockAndTrayMenus();
    return updated;
  });

  handleTrustedIpc("workspace:watch", (event, workspaceDir: string) => {
    if (!workspaceDir || !existsSync(workspaceDir)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) {
      const existing = windowWatchers.get(win.id);
      const watcher = existing ?? new WorkspaceWatcher(350);
      windowWatchers.set(win.id, watcher);
      watcher.watch(workspaceDir, (change) => {
        if (!win.isDestroyed()) {
          win.webContents.send("workspace:fs-changed", change);
        }
      });
      return;
    }
    workspaceWatcher?.watch(workspaceDir, (change) => {
      broadcastAll("workspace:fs-changed", change);
    });
  });

  handleTrustedIpc(
    "window:set-close-guard",
    (
      event,
      payload: { confirmBeforeExit?: boolean; hasActiveTurn?: boolean },
    ) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return;
      windowCloseGuards.set(win.id, {
        confirmBeforeExit: Boolean(payload?.confirmBeforeExit),
        hasActiveTurn: Boolean(payload?.hasActiveTurn),
      });
    },
  );

  handleTrustedIpc("settings:updateOllamaHost", async (_event, host: string) => {
    const trimmed = String(host ?? "").trim();
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "Ollama host must use http:// or https://" };
      }
    } catch {
      return { ok: false, error: "Invalid Ollama host URL" };
    }
    const conn = supervisor?.getConnectionInfo();
    if (!conn?.daemonUrl) {
      return { ok: true };
    }
    try {
      const res = await fetch(
        `${conn.daemonUrl.replace(/\/+$/, "")}/api/models/ollama-host`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(conn.daemonToken
              ? { authorization: `Bearer ${conn.daemonToken}` }
              : {}),
            ...(conn.uiCapToken
              ? { "x-harness-ui-cap": conn.uiCapToken }
              : {}),
          },
          body: JSON.stringify({ host: trimmed }),
        },
      );
      return { ok: res.ok };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  handleTrustedIpc("keybindings:read", () => {
    try {
      const kbPath = path.join(os.homedir(), ".harness", "keybindings.json");
      if (!existsSync(kbPath)) return null;
      const raw = readFileSync(kbPath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  });

  handleTrustedIpc("workspace:inspect-path", (_event, targetPath: string) => {
    if (!targetPath || !existsSync(targetPath)) return null;
    try {
      const st = statSync(targetPath);
      return {
        exists: true,
        isDir: st.isDirectory(),
        path: targetPath,
      };
    } catch {
      return null;
    }
  });

  handleTrustedIpc("secrets:list", () => ({
    available: secretVault?.isEncryptionAvailable() ?? false,
    secrets: secretVault?.listStatus() ?? [],
  }));

  handleTrustedIpc("secrets:set", async (_event, envVar: string, value: string) => {
    if (!secretVault) {
      throw new Error("SecretVault unavailable");
    }
    const status = secretVault.setSecret(envVar, value);
    // Hot-reload credentials into live daemon without killing active turns (E10-S03)
    await hotReloadDaemonSecrets();
    refreshDockAndTrayMenus();
    return status;
  });

  handleTrustedIpc("secrets:delete", async (_event, envVar: string) => {
    if (!secretVault) return false;
    const removed = secretVault.deleteSecret(envVar);
    if (removed) {
      await hotReloadDaemonSecrets();
      refreshDockAndTrayMenus();
    }
    return removed;
  });

  handleTrustedIpc("shortcut:get", () => {
    return windowState?.getGlobalShortcut() ?? DEFAULT_GLOBAL_SHORTCUT;
  });

  handleTrustedIpc("shortcut:set", (_event, accelerator: string) => {
    return applyGlobalShortcut(accelerator);
  });

  handleTrustedIpc("theme:set", (_event, source: "dark" | "light" | "system") => {
    nativeTheme.themeSource = source;
    const bg = source === "light" ? "#f8fafc" : "#0a0a0d";
    for (const win of windows) {
      if (!win.isDestroyed()) {
        win.setBackgroundColor(bg);
      }
    }
  });

  handleTrustedIpc("native:notify", (event, payload: NativeNotificationPayload) => {
    if (!Notification.isSupported()) return;
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const notif = new Notification({
      title: payload.title,
      body: payload.body,
      urgency: payload.urgent ? "critical" : "normal",
    });
    if (senderWin && !senderWin.isFocused() && process.platform === "darwin" && app.dock) {
      unreadBadges += 1;
      app.dock.setBadge(String(unreadBadges));
      if (payload.urgent) {
        app.dock.bounce("informational");
      }
    }
    notif.on("click", () => {
      focusOrSummonWindow();
      senderWin?.webContents.send("native:notification-clicked", {
        sessionId: payload.sessionId,
      });
    });
    notif.show();
  });

  handleTrustedIpc("native:progress", (event, progress: number) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (progress < 0) {
      win.setProgressBar(-1);
    } else if (progress > 1) {
      // Electron treats > 1 (or mode: 'indeterminate') as indeterminate progress bar
      win.setProgressBar(2);
    } else {
      win.setProgressBar(progress);
    }
  });

  handleTrustedIpc(
    "native:reveal-in-finder",
    (_event, targetPath: string, workspaceDir?: string) => {
      const fullPath =
        workspaceDir && !path.isAbsolute(targetPath)
          ? path.resolve(workspaceDir, targetPath)
          : path.resolve(targetPath);
      if (!existsSync(fullPath)) return false;
      shell.showItemInFolder(fullPath);
      return true;
    },
  );

  handleTrustedIpc("native:copy-clipboard", (_event, text: string) => {
    clipboard.writeText(text);
  });

  handleTrustedIpc(
    "native:file-context-menu",
    (event, payload: FileContextMenuPayload) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win || win.isDestroyed()) return;
      const fullPath = path.resolve(payload.workspaceDir, payload.relativePath);
      const sendAction = (
        action: "open" | "attach" | "diff" | "new-window",
      ) => {
        win.webContents.send("native:file-context-action", {
          action,
          relativePath: payload.relativePath,
        });
      };

      const menuTemplate: MenuItemConstructorOptions[] = [
        ...(payload.isDir
          ? [
              {
                label: "Open Folder in New Window",
                click: () => sendAction("new-window"),
              },
            ]
          : [
              {
                label: "Open in Monaco Editor",
                click: () => sendAction("open"),
              },
              {
                label: "Attach to Agent Prompt",
                click: () => sendAction("attach"),
              },
              {
                label: "Inspect Git Diff",
                click: () => sendAction("diff"),
              },
            ]),
        { type: "separator" },
        {
          label: process.platform === "darwin" ? "Reveal in Finder" : "Show in Folder",
          click: () => {
            if (existsSync(fullPath)) {
              shell.showItemInFolder(fullPath);
            }
          },
        },
        {
          label: "Copy Relative Path",
          click: () => clipboard.writeText(payload.relativePath),
        },
        {
          label: "Copy Absolute Path",
          click: () => clipboard.writeText(fullPath),
        },
      ];

      const menu = Menu.buildFromTemplate(menuTemplate);
      menu.popup({ window: win });
    },
  );
}

async function createMainWindow(
  options: { workspaceDir?: string; offsetIndex?: number } = {},
): Promise<BrowserWindow> {
  const appRoot = app.getAppPath();
  const iconPath = path.join(appRoot, "resources", "icons", "icon.png");
  const preloadPath = path.join(appRoot, "dist-electron", "preload.cjs");

  const windowKey = options.workspaceDir
    ? `ws:${path.resolve(options.workspaceDir)}`
    : options.offsetIndex === 0 || windows.size === 0
      ? "primary"
      : `win:${options.offsetIndex ?? windows.size}`;

  const displays = screen.getAllDisplays().map((d) => d.workArea);
  const saved = windowState?.getWindowBounds(windowKey) ?? {
    width: 1500,
    height: 940,
  };
  const clamped = clampBoundsToDisplays(saved, displays);
  const cascade = (options.offsetIndex ?? windows.size) * 28;

  const win = new BrowserWindow({
    width: clamped.width,
    height: clamped.height,
    ...(clamped.x !== undefined ? { x: clamped.x + cascade } : {}),
    ...(clamped.y !== undefined ? { y: clamped.y + cascade } : {}),
    minWidth: 560,
    minHeight: 480,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#0a0a0d" : "#f8fafc",
    title: "OpenHarness",
    show: false,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 14, y: 12 },
          vibrancy: "under-window" as const,
          visualEffectState: "active" as const,
        }
      : {
          titleBarStyle: "default" as const,
        }),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      webviewTag: false,
    },
  });

  windows.add(win);
  if (!primaryWindow || primaryWindow.isDestroyed()) {
    primaryWindow = win;
  }
  if (options.workspaceDir) {
    windowWorkspaceOverrides.set(win.id, options.workspaceDir);
    windowState?.addRecentWorkspace(options.workspaceDir);
    refreshDockAndTrayMenus();
  }

  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleBoundsSave = () => {
    if (boundsTimer !== null) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (win.isDestroyed()) return;
      const b = win.getBounds();
      windowState?.saveWindowBounds(windowKey, {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        isMaximized: win.isMaximized(),
      });
    }, 300);
  };

  win.on("close", (closeEvent) => {
    const guard = windowCloseGuards.get(win.id);
    if (guard?.confirmBeforeExit && guard.hasActiveTurn) {
      const choice = dialog.showMessageBoxSync(win, {
        type: "warning",
        buttons: ["Keep Running", "Close Window"],
        defaultId: 0,
        cancelId: 0,
        title: "Agent turn in progress",
        message: "An agent turn is currently running in this window.",
        detail: "Closing now will interrupt live updates in this view.",
      });
      if (choice === 0) {
        closeEvent.preventDefault();
        return;
      }
    }
    windowWatchers.get(win.id)?.stop();
    windowWatchers.delete(win.id);
    windowCloseGuards.delete(win.id);
  });

  win.on("resize", scheduleBoundsSave);
  win.on("move", scheduleBoundsSave);
  win.on("focus", () => {
    unreadBadges = 0;
    if (process.platform === "darwin" && app.dock) {
      app.dock.setBadge("");
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const smokeScreenshotPath = process.env.HARNESS_ELECTRON_SMOKE_SCREENSHOT;
  const smokeConvDir = process.env.HARNESS_ELECTRON_SMOKE_CONVERSATIONS_DIR;
  const rendererErrors: string[] = [];

  win.webContents.on("console-message", (details) => {
    if (details.level === "error") {
      rendererErrors.push(
        `[console:error] ${details.message} (${details.sourceId}:${details.lineNumber})`,
      );
    }
  });

  win.webContents.on("did-finish-load", () => {
    if (clamped.isMaximized) {
      win.maximize();
    }
    win.show();
    if (pendingDeepLinks.length > 0) {
      for (const link of pendingDeepLinks) {
        win.webContents.send("deep-link://install-request", link);
      }
      pendingDeepLinks = [];
    }

    if (smokeScreenshotPath && win === primaryWindow) {
      setTimeout(async () => {
        try {
          const image = await win.webContents.capturePage();
          mkdirSync(path.dirname(smokeScreenshotPath), { recursive: true });
          writeFileSync(smokeScreenshotPath, image.toPNG());
          const conn = supervisor?.getConnectionInfo();
          console.log(
            JSON.stringify({
              ok: rendererErrors.length === 0 && conn?.status === "running",
              screenshot: smokeScreenshotPath,
              daemon: conn
                ? {
                    daemonUrl: conn.daemonUrl,
                    status: conn.status,
                    workspaceDir: conn.workspaceDir,
                    pid: conn.pid,
                  }
                : null,
              trayActive: Boolean(tray),
              globalShortcutRegistered: Boolean(registeredShortcut),
              rendererErrors,
            }),
          );
          workspaceWatcher?.stop();
          globalShortcut.unregisterAll();
          tray?.destroy();
          await supervisor?.stop();
          app.exit(rendererErrors.length === 0 ? 0 : 1);
        } catch (err) {
          console.error("Smoke capture failed:", err);
          workspaceWatcher?.stop();
          globalShortcut.unregisterAll();
          tray?.destroy();
          await supervisor?.stop();
          app.exit(1);
        }
      }, 2800);
    }

    if (smokeConvDir && win === primaryWindow) {
      void (async () => {
        const sleep = (ms: number) =>
          new Promise<void>((r) => setTimeout(r, ms));
        const prompts = [
          "List the workspaces in package.json",
          "What packages exist in this repository",
          "Read package.json and tell me the repository name",
          "What is 2 + 2? Answer with just the number.",
          "What apps exist in the apps directory?",
        ];
        const results: Array<Record<string, unknown>> = [];
        try {
          mkdirSync(smokeConvDir, { recursive: true });
          const readyDeadline = Date.now() + 25_000;
          let ready = false;
          while (Date.now() < readyDeadline) {
            ready = (await win.webContents.executeJavaScript(
              `(() => {
                const ta = document.querySelector('textarea.composer-textarea');
                const txt = document.body ? document.body.innerText : '';
                return Boolean(ta) && txt.includes('ollama/');
              })()`,
            )) as boolean;
            if (ready) break;
            await sleep(250);
          }
          if (!ready) {
            throw new Error("Renderer did not connect with Ollama model within 25s");
          }

          for (let idx = 0; idx < prompts.length; idx += 1) {
            const prompt = prompts[idx]!;
            const existingCards = (await win.webContents.executeJavaScript(
              `document.querySelectorAll('article.turn-block').length`,
            )) as number;
            if (idx > 0 || existingCards > 0) {
              win.webContents.send("menu:command", "new-thread");
              const emptyDeadline = Date.now() + 8_000;
              while (Date.now() < emptyDeadline) {
                const count = (await win.webContents.executeJavaScript(
                  `document.querySelectorAll('article.turn-block').length`,
                )) as number;
                if (count === 0) break;
                await sleep(150);
              }
              await sleep(250);
            }

            await win.webContents.executeJavaScript(
              `(() => {
                const ta = document.querySelector('textarea.composer-textarea');
                if (!ta) return false;
                const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                setter.call(ta, ${JSON.stringify(prompt)});
                ta.dispatchEvent(new Event('input', { bubbles: true }));
                return true;
              })()`,
            );
            await sleep(100);
            const clicked = (await win.webContents.executeJavaScript(
              `(() => {
                const btn = document.querySelector('button.composer-send-icon-btn');
                if (!btn || btn.disabled) return false;
                btn.click();
                return true;
              })()`,
            )) as boolean;
            if (!clicked) {
              throw new Error(`Send button disabled for prompt ${idx + 1}`);
            }

            const turnDeadline = Date.now() + 45_000;
            let settled = false;
            while (Date.now() < turnDeadline) {
              settled = (await win.webContents.executeJavaScript(
                `(() => {
                  const cards = Array.from(document.querySelectorAll('article.turn-block .turn-block.is-assistant'));
                  const spinners = document.querySelectorAll('.turn-live-header').length;
                  const stopBtn = document.querySelectorAll('button.composer-stop-btn').length;
                  const sysErr = document.querySelectorAll('.turn-error-banner').length;
                  if (sysErr > 0 && spinners === 0 && stopBtn === 0) return true;
                  if (cards.length === 0) return false;
                  const allHaveText = cards.every((c) => {
                    const md = c.querySelector('.turn-block-body');
                    return md && md.textContent && md.textContent.trim().length > 0;
                  });
                  return allHaveText && spinners === 0 && stopBtn === 0;
                })()`,
              )) as boolean;
              if (settled) break;
              await sleep(250);
            }

            await sleep(600);
            const metrics = (await win.webContents.executeJavaScript(
              `(() => {
                const cards = Array.from(document.querySelectorAll('article.turn-block .turn-block.is-assistant'));
                const workingSpinnerCount = document.querySelectorAll('.turn-live-header').length;
                const systemErrorCount = document.querySelectorAll('.turn-error-banner').length;
                const failedToolCount = document.querySelectorAll('.command-card.is-failed, .status-glyph.is-error').length;
                const assistantText = cards
                  .map((c) => (c.querySelector('.turn-block-body')?.textContent ?? '').trim())
                  .join('\\n---\\n');
                return {
                  assistantCardCount: cards.length,
                  workingSpinnerCount,
                  systemErrorCount,
                  failedToolCount,
                  assistantText,
                };
              })()`,
            )) as {
              assistantCardCount: number;
              workingSpinnerCount: number;
              systemErrorCount: number;
              failedToolCount: number;
              assistantText: string;
            };

            const shotPath = path.join(smokeConvDir, `desktop_conv_${idx + 1}.png`);
            const image = await win.webContents.capturePage();
            writeFileSync(shotPath, image.toPNG());
            results.push({
              index: idx + 1,
              prompt,
              ...metrics,
              settled,
              screenshot: shotPath,
            });
          }

          let dotSwitchVerified = true;
          let layoutMetrics: Record<string, unknown> | undefined;
          if (process.env.HARNESS_ELECTRON_VERIFY_DOT_SWITCH === "1") {
            dotSwitchVerified = false;
            const initialSidebarCount = (await win.webContents.executeJavaScript(
              `document.querySelectorAll('.sidebar .project-session-list .thread-row').length`,
            )) as number;

            const clickedPlus = (await win.webContents.executeJavaScript(
              `(() => {
                const plus = document.querySelector('.sidebar .project-new-btn');
                if (!plus) return false;
                plus.click();
                return true;
              })()`,
            )) as boolean;

            if (clickedPlus) {
              let plusCreatedOk = false;
              const waitPlusDeadline = Date.now() + 5_000;
              while (Date.now() < waitPlusDeadline) {
                const state = (await win.webContents.executeJavaScript(
                  `(() => ({
                    sidebarCount: document.querySelectorAll('.sidebar .project-session-list .thread-row').length,
                    msgCount: document.querySelectorAll('article.turn-block').length,
                  }))()`,
                )) as { sidebarCount: number; msgCount: number };
                if (state.sidebarCount === initialSidebarCount + 1 && state.msgCount === 0) {
                  plusCreatedOk = true;
                  break;
                }
                await sleep(150);
              }

              if (plusCreatedOk) {
                const followUpPrompts = [
                  "What is 2 + 2? Answer with just the number.",
                  "What apps exist in the apps directory?",
                  "Read package.json and tell me the repository name",
                ];
                let followUpsOk = true;
                for (let fIdx = 0; fIdx < followUpPrompts.length; fIdx += 1) {
                  const fPrompt = followUpPrompts[fIdx]!;
                  await win.webContents.executeJavaScript(
                    `(() => {
                      const ta = document.querySelector('textarea.composer-textarea');
                      if (!ta) return false;
                      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
                      setter.call(ta, ${JSON.stringify(fPrompt)});
                      ta.dispatchEvent(new Event('input', { bubbles: true }));
                      return true;
                    })()`,
                  );
                  await sleep(100);
                  const sent = (await win.webContents.executeJavaScript(
                    `(() => {
                      const btn = document.querySelector('button.composer-send-icon-btn');
                      if (!btn || btn.disabled) return false;
                      btn.click();
                      return true;
                    })()`,
                  )) as boolean;
                  if (!sent) {
                    followUpsOk = false;
                    break;
                  }
                  const expectedCount = fIdx + 1;
                  const fDeadline = Date.now() + 45_000;
                  let fSettled = false;
                  while (Date.now() < fDeadline) {
                    fSettled = (await win.webContents.executeJavaScript(
                      `(() => {
                        const cards = Array.from(document.querySelectorAll('article.turn-block .turn-block.is-assistant'));
                        const spinners = document.querySelectorAll('.turn-live-header').length;
                        const stopBtn = document.querySelectorAll('button.composer-stop-btn').length;
                        const sysErr = document.querySelectorAll('.turn-error-banner').length;
                        if (cards.length < ${expectedCount}) return false;
                        const allHaveText = cards.every((c) => {
                          const md = c.querySelector('.turn-block-body');
                          return md && md.textContent && md.textContent.trim().length > 0;
                        });
                        return (allHaveText || sysErr > 0) && spinners === 0 && stopBtn === 0;
                      })()`,
                    )) as boolean;
                    if (fSettled) break;
                    await sleep(250);
                  }
                  if (!fSettled) {
                    followUpsOk = false;
                    break;
                  }
                }

                if (followUpsOk) {
                  const clickedDot1 = (await win.webContents.executeJavaScript(
                    `(() => {
                      const dots = Array.from(document.querySelectorAll('.chat-pane .chat-turn-rail .thread-dot-btn'));
                      if (dots.length !== 3) return false;
                      dots[0].click();
                      return true;
                    })()`,
                  )) as boolean;

                  if (clickedDot1) {
                    await sleep(500);
                    const layoutCheck = (await win.webContents.executeJavaScript(
                      `(() => {
                        const sidebarTurnRailCount = document.querySelectorAll('.sidebar .chat-turn-rail').length;
                        const dots = Array.from(document.querySelectorAll('.chat-pane .chat-turn-rail .thread-dot-btn'));
                        const topbar = document.querySelector('.titlebar');
                        const chatPane = document.querySelector('.chat-pane');
                        const splitView = chatPane ? chatPane.closest('[class*="splitViewView"]') : null;
                        const bottomPanel = document.querySelector('.workbench-terminal-slot.is-open .bottom-dock, .workbench-terminal-slot.is-open');
                        const stage = document.querySelector('.chat-messages-stage');
                        const rail = document.querySelector('.chat-pane .chat-turn-rail');
                        const activeDot = document.querySelector('.chat-pane .chat-turn-rail .thread-dot-btn.is-active');
                        const dot0Rect = dots[0] ? dots[0].getBoundingClientRect() : null;
                        const dot1Rect = dots[1] ? dots[1].getBoundingClientRect() : null;
                        const dot2Rect = dots[2] ? dots[2].getBoundingClientRect() : null;
                        const topbarRect = topbar ? topbar.getBoundingClientRect() : null;
                        const chatPaneRect = chatPane ? chatPane.getBoundingClientRect() : null;
                        const bottomRect = bottomPanel ? bottomPanel.getBoundingClientRect() : null;
                        const stageRect = stage ? stage.getBoundingClientRect() : null;
                        const railRect = rail ? rail.getBoundingClientRect() : null;
                        const dotRect = activeDot ? activeDot.getBoundingClientRect() : null;

                        const sidebarClean = sidebarTurnRailCount === 0;
                        const threeDots = dots.length === 3 && Boolean(dots[0] && dots[0].classList.contains('is-active'));
                        const verticalOk = Boolean(
                          dot0Rect &&
                            dot1Rect &&
                            dot2Rect &&
                            dot1Rect.top > dot0Rect.top &&
                            dot2Rect.top > dot1Rect.top &&
                            Math.abs(dot1Rect.left - dot0Rect.left) < 4 &&
                            Math.abs(dot2Rect.left - dot1Rect.left) < 4,
                        );
                        const gap01 = dot0Rect && dot1Rect ? dot1Rect.top - dot0Rect.top : 0;
                        const gap12 = dot1Rect && dot2Rect ? dot2Rect.top - dot1Rect.top : 0;
                        const evenSpacingOk = verticalOk && Math.abs(gap12 - gap01) <= 2;
                        const halfWindowOk = Boolean(stageRect && railRect && railRect.height <= stageRect.height * 0.52);
                        const topbarOk = Boolean(topbarRect && topbarRect.top >= 0 && topbarRect.top <= 90 && topbarRect.height >= 36);
                        const paneScrollOk = Boolean(chatPane && chatPane.scrollTop === 0 && (!splitView || splitView.scrollTop === 0));
                        const bottomOk = !bottomRect || Boolean(chatPaneRect && Math.abs(chatPaneRect.bottom - bottomRect.top) <= 10);
                        const dotOk = Boolean(dotRect && railRect && dotRect.top >= railRect.top - 2 && dotRect.bottom <= railRect.bottom + 2);

                        return {
                          layoutVerified:
                            sidebarClean &&
                            threeDots &&
                            evenSpacingOk &&
                            halfWindowOk &&
                            topbarOk &&
                            paneScrollOk &&
                            bottomOk &&
                            dotOk,
                          sidebarClean,
                          threeDots,
                          verticalOk,
                          evenSpacingOk,
                          halfWindowOk,
                          topbarOk,
                          paneScrollOk,
                          bottomOk,
                          dotOk,
                          dotCount: dots.length,
                          gap01,
                          gap12,
                          railHeight: railRect ? railRect.height : null,
                          stageHeight: stageRect ? stageRect.height : null,
                          topbarRect: topbarRect ? { top: topbarRect.top, height: topbarRect.height } : null,
                          chatPaneScrollTop: chatPane ? chatPane.scrollTop : null,
                          splitViewScrollTop: splitView ? splitView.scrollTop : null,
                        };
                      })()`,
                    )) as { layoutVerified: boolean } & Record<string, unknown>;
                    dotSwitchVerified = Boolean(layoutCheck.layoutVerified);
                    if (!layoutCheck.layoutVerified) {
                      layoutMetrics = layoutCheck;
                    }
                    const switchImg = await win.webContents.capturePage();
                    writeFileSync(
                      path.join(smokeConvDir, "desktop_turn_dots_active.png"),
                      switchImg.toPNG(),
                    );
                  }
                }
              }
            }
          }

          const allOk =
            dotSwitchVerified &&
            rendererErrors.length === 0 &&
            results.length === prompts.length &&
            results.every(
              (r) =>
                r.settled === true &&
                r.assistantCardCount === 1 &&
                r.workingSpinnerCount === 0 &&
                r.systemErrorCount === 0,
            );
          console.log(
            JSON.stringify(
              {
                ok: allOk,
                dotSwitchVerified,
                ...(layoutMetrics ? { layoutMetrics } : {}),
                rendererErrors,
                conversations: results,
              },
              null,
              2,
            ),
          );
          workspaceWatcher?.stop();
          globalShortcut.unregisterAll();
          tray?.destroy();
          await supervisor?.stop();
          app.exit(allOk ? 0 : 1);
        } catch (err) {
          console.error("Multi-conversation smoke failed:", err);
          console.log(
            JSON.stringify({ ok: false, error: String(err), rendererErrors, conversations: results }, null, 2),
          );
          workspaceWatcher?.stop();
          globalShortcut.unregisterAll();
          tray?.destroy();
          await supervisor?.stop();
          app.exit(1);
        }
      })();
    }
  });

  win.on("closed", () => {
    if (boundsTimer !== null) clearTimeout(boundsTimer);
    windows.delete(win);
    windowWorkspaceOverrides.delete(win.id);
    if (primaryWindow === win) {
      primaryWindow = windows.values().next().value ?? null;
    }
  });

  const devRendererUrl = process.env.HARNESS_RENDERER_URL;
  const smokeView = process.env.HARNESS_ELECTRON_SMOKE_VIEW;
  if (devRendererUrl) {
    const target = smokeView ? `${devRendererUrl}#${smokeView}` : devRendererUrl;
    await win.loadURL(target);
  } else {
    const htmlPath = path.join(app.getAppPath(), "dist", "index.html");
    await win.loadFile(htmlPath, smokeView ? { hash: smokeView } : undefined);
  }

  return win;
}

// Bypass host HTTP_PROXY for loopback Electron renderer <-> daemon requests.
app.commandLine.appendSwitch(
  "proxy-bypass-list",
  "<-loopback>,localhost,127.0.0.1,[::1]",
);

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  if (process.defaultApp && process.argv.length >= 2 && process.argv[1]) {
    app.setAsDefaultProtocolClient("harness", process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  } else {
    app.setAsDefaultProtocolClient("harness");
  }

  app.on("web-contents-created", (_event, contents) => {
    contents.on("will-attach-webview", (attachEvent) => {
      attachEvent.preventDefault();
    });
  });

  app.on("open-url", (event, url) => {
    event.preventDefault();
    forwardDeepLink(url);
  });

  app.on("second-instance", (_event, argv) => {
    const uri = argv.find((arg) => arg.startsWith("harness://"));
    if (uri) {
      forwardDeepLink(uri);
    } else {
      focusOrSummonWindow();
    }
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = "light";
    const userDataDir = app.getPath("userData");
    windowState = new WindowStateStore(
      path.join(userDataDir, "window-state.json"),
    );
    secretVault = new SecretVault(
      path.join(userDataDir, "secrets.vault.json"),
      safeStorage,
    );
    workspaceWatcher = new WorkspaceWatcher(350);

    const workspaceRoot = resolveRepoRoot();
    windowState.addRecentWorkspace(workspaceRoot);
    const repoRoot = path.resolve(app.getAppPath(), "..", "..");

    supervisor = new DaemonSupervisor({
      workspaceDir: workspaceRoot,
      repoRoot,
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      getExtraEnv: () => secretVault?.resolveEnvOverrides() ?? {},
      onLog: (entry) => {
        broadcastAll("daemon:log", entry);
      },
      onStatusChange: (info) => {
        broadcastAll("daemon:status", info);
        refreshDockAndTrayMenus();
      },
    });

    await supervisor.start(workspaceRoot);
    workspaceWatcher.watch(workspaceRoot, (change) => {
      broadcastAll("workspace:fs-changed", change);
    });

    buildApplicationMenu();
    registerIpcHandlers();
    setupTray();

    if (process.platform === "darwin" && app.dock) {
      const dockIconPath = path.join(
        app.getAppPath(),
        "resources",
        "icons",
        "icon.png",
      );
      if (existsSync(dockIconPath)) {
        try {
          app.dock.setIcon(nativeImage.createFromPath(dockIconPath));
        } catch {
          // Ignore invalid dock icon image
        }
      }
    }

    const savedShortcut = windowState.getGlobalShortcut();
    if (savedShortcut) {
      applyGlobalShortcut(savedShortcut);
    }

    await createMainWindow({ workspaceDir: workspaceRoot, offsetIndex: 0 });

    app.on("activate", () => {
      if (windows.size === 0) {
        void createMainWindow();
      } else {
        focusOrSummonWindow();
      }
    });
  });

  app.on("will-quit", () => {
    stopAllWindowWatchers();
    globalShortcut.unregisterAll();
    tray?.destroy();
  });

  app.on("before-quit", async () => {
    await supervisor?.stop();
  });

  app.on("window-all-closed", () => {
    // Keep app running in macOS Menu Bar Tray unless user quits explicitly
    if (process.platform !== "darwin" && !tray) {
      app.quit();
    }
  });
}
