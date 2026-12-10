import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  nativeTheme,
  shell,
  type MenuItemConstructorOptions,
} from "electron";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DaemonSupervisor,
  parseHarnessDeepLink,
  type InstallDeepLinkConfirmation,
} from "./daemon-supervisor";
import type { MenuCommandId } from "./preload";

let mainWindow: BrowserWindow | null = null;
let supervisor: DaemonSupervisor | null = null;
let pendingDeepLinks: InstallDeepLinkConfirmation[] = [];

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

function sendMenuCommand(command: MenuCommandId): void {
  mainWindow?.webContents.send("menu:command", command);
}

function forwardDeepLink(uri: string): void {
  const parsed = parseHarnessDeepLink(uri);
  if (!parsed) {
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("deep-link://install-request", parsed);
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  } else {
    pendingDeepLinks.push(parsed);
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
        ...(isMac ? [] : [{ type: "separator" as const }, { role: "quit" as const }]),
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
      submenu: [{ role: "minimize" }, { role: "zoom" }, ...(isMac ? [{ role: "front" as const }] : [])],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerIpcHandlers(): void {
  ipcMain.handle("daemon:connection", () => {
    return supervisor?.getConnectionInfo();
  });

  ipcMain.handle("daemon:logs", () => {
    return supervisor?.getLogs() ?? [];
  });

  ipcMain.handle("daemon:restart", async (_event, workspaceDir?: string) => {
    if (!supervisor) {
      throw new Error("Daemon supervisor is not initialized");
    }
    return supervisor.restart(workspaceDir);
  });

  ipcMain.handle("dialog:open-workspace", async () => {
    const dialogOptions: Electron.OpenDialogOptions = {
      title: "Select Workspace Folder",
      properties: ["openDirectory", "createDirectory"],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return result.filePaths[0] ?? null;
  });

  ipcMain.handle("shell:open-external", async (_event, rawUrl: string) => {
    if (
      typeof rawUrl === "string" &&
      (rawUrl.startsWith("https://") || rawUrl.startsWith("http://"))
    ) {
      await shell.openExternal(rawUrl);
      return true;
    }
    return false;
  });

  ipcMain.handle("window:info", () => ({
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron,
    isMaximized: mainWindow?.isMaximized() ?? false,
  }));

  ipcMain.handle(
    "window:control",
    (_event, action: "minimize" | "maximize" | "close") => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (action === "minimize") mainWindow.minimize();
      if (action === "maximize") {
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
      }
      if (action === "close") mainWindow.close();
    },
  );
}

async function createMainWindow(): Promise<void> {
  const appRoot = app.getAppPath();
  const iconPath = path.join(appRoot, "resources", "icons", "icon.png");
  const preloadPath = path.join(appRoot, "dist-electron", "preload.cjs");

  const win = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1024,
    minHeight: 680,
    backgroundColor: "#0b0e14",
    title: "Harness Workbench",
    show: false,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 14, y: 12 },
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
    },
  });

  mainWindow = win;

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const smokeScreenshotPath = process.env.HARNESS_ELECTRON_SMOKE_SCREENSHOT;
  const rendererErrors: string[] = [];

  win.webContents.on("console-message", (details) => {
    if (details.level === "error") {
      rendererErrors.push(
        `[console:error] ${details.message} (${details.sourceId}:${details.lineNumber})`,
      );
    }
  });

  win.webContents.on("did-finish-load", () => {
    win.show();
    if (pendingDeepLinks.length > 0) {
      for (const link of pendingDeepLinks) {
        win.webContents.send("deep-link://install-request", link);
      }
      pendingDeepLinks = [];
    }

    if (smokeScreenshotPath) {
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
              rendererErrors,
            }),
          );
          await supervisor?.stop();
          app.exit(rendererErrors.length === 0 ? 0 : 1);
        } catch (err) {
          console.error("Smoke capture failed:", err);
          await supervisor?.stop();
          app.exit(1);
        }
      }, 2800);
    }
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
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
}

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

  app.on("open-url", (event, url) => {
    event.preventDefault();
    forwardDeepLink(url);
  });

  app.on("second-instance", (_event, argv) => {
    const uri = argv.find((arg) => arg.startsWith("harness://"));
    if (uri) {
      forwardDeepLink(uri);
    }
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    nativeTheme.themeSource = "dark";
    const workspaceRoot = resolveRepoRoot();
    const repoRoot = path.resolve(app.getAppPath(), "..", "..");

    supervisor = new DaemonSupervisor({
      workspaceDir: workspaceRoot,
      repoRoot,
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      onLog: (entry) => {
        mainWindow?.webContents.send("daemon:log", entry);
      },
      onStatusChange: (info) => {
        mainWindow?.webContents.send("daemon:status", info);
      },
    });

    await supervisor.start(workspaceRoot);
    buildApplicationMenu();
    registerIpcHandlers();
    await createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createMainWindow();
      }
    });
  });

  app.on("before-quit", async () => {
    await supervisor?.stop();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
