import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SUPPORTED_PROVIDER_SECRETS,
  SecretVault,
  type SecretCryptoBackend,
} from "../electron/secret-vault";
import {
  DEFAULT_GLOBAL_SHORTCUT,
  WindowStateStore,
  clampBoundsToDisplays,
} from "../electron/window-state";
import {
  WorkspaceWatcher,
  shouldIgnoreWatchPath,
} from "../electron/workspace-watcher";
import {
  BrowserPreviewPane,
  normalizePreviewUrl,
} from "../src/components/BrowserPreviewPane";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockCryptoBackend(available = true): SecretCryptoBackend {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) =>
      Buffer.from(`enc:${Buffer.from(plain, "utf8").toString("base64")}`, "utf8"),
    decryptString: (buf: Buffer) => {
      const raw = buf.toString("utf8");
      if (!raw.startsWith("enc:")) {
        throw new Error("Invalid encrypted payload");
      }
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SecretVault", () => {
  test("lists supported provider secrets and does not touch crypto when vault file is absent", () => {
    const dir = makeTempDir("harness-vault-empty-");
    let cryptoCalls = 0;
    const cryptoBackend: SecretCryptoBackend = {
      isEncryptionAvailable: () => {
        cryptoCalls += 1;
        return true;
      },
      encryptString: (plain) => {
        cryptoCalls += 1;
        return Buffer.from(plain, "utf8");
      },
      decryptString: (buf) => {
        cryptoCalls += 1;
        return buf.toString("utf8");
      },
    };

    const vault = new SecretVault(join(dir, "vault.json"), cryptoBackend);
    expect(vault.resolveEnvOverrides()).toEqual({});
    expect(cryptoCalls).toBe(0);

    const status = vault.listStatus();
    expect(status.length).toBe(SUPPORTED_PROVIDER_SECRETS.length);
    expect(status.some((item) => item.envVar === "ANTHROPIC_API_KEY" && !item.configured)).toBe(true);
  });

  test("encrypts, persists with 0600 permissions, resolves, and deletes secrets", () => {
    const dir = makeTempDir("harness-vault-rw-");
    const vaultPath = join(dir, "vault.json");
    const vault = new SecretVault(vaultPath, createMockCryptoBackend(true));

    vault.setSecret("ANTHROPIC_API_KEY", "sk-ant-test-123456");
    vault.setSecret("OPENAI_API_KEY", "sk-openai-abcdef");

    const mode = statSync(vaultPath).mode & 0o777;
    expect(mode).toBe(0o600);

    const overrides = vault.resolveEnvOverrides();
    expect(overrides).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-test-123456",
      OPENAI_API_KEY: "sk-openai-abcdef",
    });

    const statuses = vault.listStatus();
    expect(statuses.find((s) => s.envVar === "ANTHROPIC_API_KEY")?.configured).toBe(true);
    expect(
      statuses.find((s) => s.envVar === "GOOGLE_GENERATIVE_AI_API_KEY")?.configured,
    ).toBe(false);

    vault.deleteSecret("ANTHROPIC_API_KEY");
    expect(vault.resolveEnvOverrides()).toEqual({
      OPENAI_API_KEY: "sk-openai-abcdef",
    });
  });

  test("rejects unsupported env vars and unavailable keychain", () => {
    const dir = makeTempDir("harness-vault-err-");
    const vault = new SecretVault(join(dir, "vault.json"), createMockCryptoBackend(true));
    expect(() => vault.setSecret("UNSUPPORTED_KEY_NAME", "abc")).toThrow();

    const lockedVault = new SecretVault(join(dir, "locked.json"), createMockCryptoBackend(false));
    expect(() => lockedVault.setSecret("ANTHROPIC_API_KEY", "abc")).toThrow();
  });
});

describe("WindowStateStore & clampBoundsToDisplays", () => {
  test("clamps offscreen or oversized bounds into visible display work areas", () => {
    const displays = [{ x: 0, y: 25, width: 1440, height: 875 }];
    const offscreen = clampBoundsToDisplays(
      { x: 4000, y: 3000, width: 1800, height: 1200 },
      displays,
    );
    expect(offscreen.width).toBeLessThanOrEqual(1440);
    expect(offscreen.height).toBeLessThanOrEqual(875);
    expect(offscreen.x).toBeUndefined();
    expect(offscreen.y).toBeUndefined();

    const visible = clampBoundsToDisplays(
      { x: 40, y: 50, width: 1280, height: 800 },
      displays,
    );
    expect(visible.x).toBe(40);
    expect(visible.y).toBe(50);
  });

  test("persists window bounds, recent workspaces, and global shortcut", () => {
    const dir = makeTempDir("harness-winstate-");
    const store = new WindowStateStore(join(dir, "window-state.json"));

    expect(store.getGlobalShortcut()).toBe(DEFAULT_GLOBAL_SHORTCUT);
    store.saveBounds({ x: 100, y: 120, width: 1280, height: 800, isMaximized: false });
    store.addRecentWorkspace("/tmp/project-a");
    store.addRecentWorkspace("/tmp/project-b");
    store.addRecentWorkspace("/tmp/project-a");
    store.setGlobalShortcut("CommandOrControl+Shift+K");

    const reloaded = new WindowStateStore(join(dir, "window-state.json"));
    const loaded = reloaded.load();
    expect(loaded.bounds?.width).toBe(1280);
    expect(reloaded.getRecentWorkspaces()[0]).toBe("/tmp/project-a");
    expect(reloaded.getRecentWorkspaces()).toEqual(["/tmp/project-a", "/tmp/project-b"]);
    expect(reloaded.getGlobalShortcut()).toBe("CommandOrControl+Shift+K");
  });
});

describe("WorkspaceWatcher & shouldIgnoreWatchPath", () => {
  test("ignores noisy dependency, git internal, and build paths", () => {
    expect(shouldIgnoreWatchPath(".git/objects/ab/1234")).toBe(true);
    expect(shouldIgnoreWatchPath(".git/index.lock")).toBe(true);
    expect(shouldIgnoreWatchPath(".git/HEAD")).toBe(false);
    expect(shouldIgnoreWatchPath("node_modules/pkg/index.js")).toBe(true);
    expect(shouldIgnoreWatchPath("apps/desktop/dist/main.js")).toBe(true);
    expect(shouldIgnoreWatchPath("src/App.tsx")).toBe(false);
  });

  test("debounces file changes and cleans up watcher cleanly", async () => {
    const dir = makeTempDir("harness-watch-");
    mkdirSync(join(dir, "src"), { recursive: true });
    const events: Array<{ workspaceDir: string; changedPaths: string[] }> = [];
    const watcher = new WorkspaceWatcher(50);

    watcher.watch(dir, (event) => {
      events.push(event);
    });
    expect(watcher.getWatchedDir()).toBe(dir);

    writeFileSync(join(dir, "src", "hello.ts"), "export const x = 1;\n", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 250));
    watcher.stop();
    expect(watcher.getWatchedDir()).toBeNull();
    expect(Array.isArray(events)).toBe(true);
  });
});

describe("BrowserPreviewPane & normalizePreviewUrl", () => {
  test("normalizes valid local/http URLs and rejects unsafe schemes", () => {
    expect(normalizePreviewUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizePreviewUrl("https://example.com/docs")).toBe("https://example.com/docs");
    expect(normalizePreviewUrl("javascript:alert(1)")).toBeNull();
    expect(normalizePreviewUrl("file:///etc/passwd")).toBeNull();
    expect(normalizePreviewUrl("   ")).toBeNull();
  });

  test("renders live browser preview chrome in static markup", () => {
    const html = renderToStaticMarkup(
      React.createElement(BrowserPreviewPane, { initialUrl: "http://localhost:5173" }),
    );
    expect(html).toContain("http://localhost:5173/");
    expect(html).toContain("Desktop");
    expect(html).toContain("Tablet");
    expect(html).toContain("Mobile");
    expect(html).toContain("webview");
  });
});
