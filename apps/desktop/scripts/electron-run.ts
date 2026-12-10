import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const desktopRoot = resolve(import.meta.dir, "..");
const isDev = process.argv.includes("--dev");

function findElectronExecutable(): string {
  const electronDir = resolve(desktopRoot, "node_modules", "electron");
  const pathTxt = join(electronDir, "path.txt");
  if (existsSync(pathTxt)) {
    const rel = readFileSync(pathTxt, "utf8").trim();
    const bin = join(electronDir, "dist", rel);
    if (existsSync(bin)) {
      return bin;
    }
  }
  const fallback = join(
    electronDir,
    "dist",
    "Electron.app",
    "Contents",
    "MacOS",
    "Electron",
  );
  if (existsSync(fallback)) {
    return fallback;
  }
  throw new Error(
    "Electron binary missing. Run `bun apps/desktop/scripts/ensure-electron.ts` first.",
  );
}

// Always compile electron main + preload before launch
const buildMain = Bun.spawnSync(["bun", "scripts/build-electron.ts"], {
  cwd: desktopRoot,
  stdout: "inherit",
  stderr: "inherit",
});
if (buildMain.exitCode !== 0) {
  process.exit(buildMain.exitCode);
}

let viteProc: ReturnType<typeof Bun.spawn> | null = null;
const env: Record<string, string | undefined> = { ...process.env };

if (isDev) {
  const devPort = Number.parseInt(process.env.HARNESS_VITE_PORT ?? "1420", 10);
  viteProc = Bun.spawn(["bunx", "--bun", "vite", "--port", String(devPort)], {
    cwd: desktopRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  const devUrl = `http://127.0.0.1:${devPort}`;
  env.HARNESS_RENDERER_URL = devUrl;
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(devUrl);
      if (res.ok) break;
    } catch {
      // Wait for Vite to listen
    }
    await Bun.sleep(200);
  }
} else if (!existsSync(join(desktopRoot, "dist", "index.html"))) {
  const buildRenderer = Bun.spawnSync(["bunx", "--bun", "vite", "build"], {
    cwd: desktopRoot,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (buildRenderer.exitCode !== 0) {
    process.exit(buildRenderer.exitCode);
  }
}

const electronBin = findElectronExecutable();
const electronProc = Bun.spawn([electronBin, desktopRoot], {
  cwd: desktopRoot,
  env: {
    ...env,
    HARNESS_BUN_BIN: process.execPath,
  },
  stdout: "inherit",
  stderr: "inherit",
});

const exitCode = await electronProc.exited;
if (viteProc) {
  try {
    viteProc.kill();
  } catch {
    // Ignore
  }
}
process.exit(exitCode);
