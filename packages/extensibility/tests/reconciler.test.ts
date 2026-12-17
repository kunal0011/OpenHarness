import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  DefaultMarketplaceFetcher,
  InstalledPluginsFileSchemaV2,
  MarketplaceManager,
  MarketplaceReconciler,
  SubprocessMutationBlockedError,
  TokenVault,
  computeDirectorySha256,
  findCanonicalGitRoot,
  parseInstallDeepLink,
  resolveDependencyClosure,
  verifyAndDemote,
  type MarketplaceFetcher,
  type MarketplaceSource,
  type PluginManifest,
  type PluginMarketplace,
  type PluginMarketplaceEntry,
} from "../src/index";

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runGit(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`,
    );
  }
}

function writePluginFixture(
  rootDir: string,
  relDir: string,
  manifest: PluginManifest,
  extraFiles: Record<string, string> = {},
): string {
  const pluginDir = join(rootDir, relDir);
  mkdirSync(join(pluginDir, ".harness-plugin"), { recursive: true });
  writeFileSync(
    join(pluginDir, ".harness-plugin", "plugin.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const full = join(pluginDir, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return pluginDir;
}

describe("findCanonicalGitRoot", () => {
  test("resolves main repository and sibling git worktrees to one canonical root even with polluted GIT_* env vars", () => {
    const base = createTempDir("harness-git-root-");
    const repo = join(base, "repo");
    const wt = join(base, "repo-wt");
    const nonGit = join(base, "plain-dir");

    try {
      mkdirSync(join(repo, "packages", "sub"), { recursive: true });
      mkdirSync(nonGit, { recursive: true });

      runGit(repo, ["init"]);
      runGit(repo, ["config", "user.email", "test@example.com"]);
      runGit(repo, ["config", "user.name", "Test User"]);
      writeFileSync(join(repo, "README.md"), "# repo\n", "utf8");
      runGit(repo, ["add", "README.md"]);
      runGit(repo, ["commit", "-m", "init"]);
      runGit(repo, ["worktree", "add", wt, "-b", "feat/wt"]);

      const prevGitDir = process.env.GIT_DIR;
      const prevWorkTree = process.env.GIT_WORK_TREE;
      process.env.GIT_DIR = "/nonexistent/bogus.git";
      process.env.GIT_WORK_TREE = "/nonexistent/bogus";
      try {
        const rootFromMain = findCanonicalGitRoot(repo);
        const rootFromSub = findCanonicalGitRoot(join(repo, "packages", "sub"));
        const rootFromWorktree = findCanonicalGitRoot(wt);

        expect(rootFromSub).toBe(rootFromMain);
        expect(rootFromWorktree).toBe(rootFromMain);
        expect(findCanonicalGitRoot(nonGit)).toBe(resolve(nonGit));
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
        if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
        else process.env.GIT_WORK_TREE = prevWorkTree;
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("resolveDependencyClosure & verifyAndDemote", () => {
  test("resolves transitive dependencies in dependency-first order and rejects unauthorized cross-marketplace deps", () => {
    const catalogs = new Map<string, PluginMarketplace>([
      [
        "root-mkt",
        {
          name: "root-mkt",
          plugins: [
            { name: "base", source: "./plugins/base", version: "1.0.0" },
            {
              name: "mid",
              source: "./plugins/mid",
              version: "1.0.0",
              dependencies: ["base@root-mkt"],
            },
            {
              name: "app",
              source: "./plugins/app",
              version: "1.0.0",
              dependencies: ["mid@root-mkt", "helper@partner-mkt"],
            },
          ],
        },
      ],
      [
        "partner-mkt",
        {
          name: "partner-mkt",
          plugins: [
            { name: "helper", source: "./plugins/helper", version: "1.2.0" },
          ],
        },
      ],
    ]);

    // Blocked when root-mkt does not authorize partner-mkt
    const blocked = resolveDependencyClosure(["app@root-mkt"], catalogs);
    expect(blocked.ordered).toEqual(["base@root-mkt", "mid@root-mkt", "app@root-mkt"]);
    expect(blocked.missing).toEqual([]);
    expect(blocked.unauthorizedCrossMarketplace).toEqual([
      { pluginId: "app@root-mkt", dependency: "helper@partner-mkt" },
    ]);

    // Allowed when root-mkt explicitly authorizes partner-mkt
    catalogs.get("root-mkt")!.allowCrossMarketplaceDependenciesOn = ["partner-mkt"];
    const allowed = resolveDependencyClosure(["app@root-mkt"], catalogs);
    expect(allowed.unauthorizedCrossMarketplace).toEqual([]);
    expect(allowed.missing).toEqual([]);
    expect(allowed.ordered.indexOf("base@root-mkt")).toBeLessThan(
      allowed.ordered.indexOf("mid@root-mkt"),
    );
    expect(allowed.ordered.indexOf("helper@partner-mkt")).toBeLessThan(
      allowed.ordered.indexOf("app@root-mkt"),
    );
    expect(allowed.ordered).toContain("app@root-mkt");
  });

  test("verifyAndDemote transitively demotes dependents when a dependency fails verification", () => {
    const depGraph = new Map<string, string[]>([
      ["base@mkt", []],
      ["mid@mkt", ["base@mkt"]],
      ["app@mkt", ["mid@mkt"]],
      ["standalone@mkt", []],
    ]);

    const res = verifyAndDemote(
      ["base@mkt", "mid@mkt", "app@mkt", "standalone@mkt"],
      new Set(["base@mkt"]),
      depGraph,
    );

    expect(res.active).toEqual(["standalone@mkt"]);
    expect(res.demoted.map((d) => d.pluginId)).toEqual([
      "base@mkt",
      "mid@mkt",
      "app@mkt",
    ]);
  });
});

describe("MarketplaceReconciler", () => {
  test("diffMarketplaces detects additions, updates, removals, and key-order-insensitive unchanged entries", () => {
    const pluginsDir = createTempDir("harness-diff-");
    try {
      const reconciler = new MarketplaceReconciler({ pluginsDir });
      const diff = reconciler.diffMarketplaces(
        {
          unchangedMkt: { repo: "acme/unchanged", source: "github", ref: "main" },
          updatedMkt: { source: "github", repo: "acme/updated", ref: "v2" },
          addedMkt: { source: "directory", path: "/tmp/added" },
        },
        {
          unchangedMkt: {
            source: { source: "github", ref: "main", repo: "acme/unchanged" },
            installLocation: "/tmp/unchanged",
            lastUpdated: "2026-12-10T00:00:00.000Z",
          },
          updatedMkt: {
            source: { source: "github", repo: "acme/updated", ref: "v1" },
            installLocation: "/tmp/updated",
            lastUpdated: "2026-12-10T00:00:00.000Z",
          },
          removedMkt: {
            source: { source: "directory", path: "/tmp/removed" },
            installLocation: "/tmp/removed",
            lastUpdated: "2026-12-10T00:00:00.000Z",
          },
        },
      );

      expect(diff.toAdd).toEqual(["addedMkt"]);
      expect(diff.toUpdate).toEqual(["updatedMkt"]);
      expect(diff.toRemove).toEqual(["removedMkt"]);
      expect(diff.unchanged).toEqual(["unchangedMkt"]);
    } finally {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("reconciles local directory, file, and inline settings marketplaces and enforces path containment", async () => {
    const base = createTempDir("harness-reconcile-local-");
    const pluginsDir = join(base, "plugins");
    const dirMktRoot = join(base, "dir-mkt");
    const fileMktRoot = join(base, "file-mkt");
    const outsideSecret = join(base, "outside-secret");

    try {
      mkdirSync(join(dirMktRoot, ".harness-plugin"), { recursive: true });
      mkdirSync(fileMktRoot, { recursive: true });
      mkdirSync(outsideSecret, { recursive: true });
      writeFileSync(join(outsideSecret, "secret.txt"), "top-secret", "utf8");

      writePluginFixture(
        dirMktRoot,
        "plugins/formatter",
        { name: "formatter", version: "1.0.0", description: "Formatter plugin" },
        { "README.md": "formatter\n" },
      );
      // Symlink pointing outside dirMktRoot to test path containment
      mkdirSync(join(dirMktRoot, "plugins"), { recursive: true });
      symlinkSync(outsideSecret, join(dirMktRoot, "plugins", "escaped"));

      writeFileSync(
        join(dirMktRoot, ".harness-plugin", "marketplace.json"),
        JSON.stringify({
          name: "local-dir",
          plugins: [
            { name: "formatter", source: "./plugins/formatter", version: "1.0.0" },
            { name: "escaped", source: "./plugins/escaped", version: "1.0.0" },
          ],
        }),
        "utf8",
      );

      writePluginFixture(
        fileMktRoot,
        "plugins/linter",
        { name: "linter", version: "0.5.0" },
        { "index.ts": "export const ok = true;\n" },
      );
      const fileCatalogPath = join(fileMktRoot, "catalog.json");
      writeFileSync(
        fileCatalogPath,
        JSON.stringify({
          name: "local-file",
          plugins: [{ name: "linter", source: "./plugins/linter", version: "0.5.0" }],
        }),
        "utf8",
      );

      const reconciler = new MarketplaceReconciler({ pluginsDir });
      const report = await reconciler.reconcile({
        extraKnownMarketplaces: {
          "local-dir": { source: "directory", path: dirMktRoot },
          "local-file": { source: "file", path: fileCatalogPath },
          "inline-settings": {
            source: "settings",
            name: "inline-settings",
            plugins: [
              {
                name: "inline-tool",
                source: { source: "url", url: "https://example.invalid/inline.json" },
                version: "0.1.0",
              },
            ],
          },
          "hаrness-official": { source: "directory", path: dirMktRoot },
        },
        enabledPlugins: {
          "formatter@local-dir": true,
          "escaped@local-dir": true,
          "linter@local-file": true,
        },
      });

      expect(report.added.sort()).toEqual([
        "inline-settings",
        "local-dir",
        "local-file",
      ]);
      expect(report.blocked.some((b) => b.target === "hаrness-official")).toBe(true);
      expect(report.installed.map((i) => i.pluginId).sort()).toEqual([
        "formatter@local-dir",
        "linter@local-file",
      ]);
      // Escaped symlink plugin must fail containment and be demoted/errored
      expect(report.demoted.some((d) => d.pluginId === "escaped@local-dir")).toBe(true);
      expect(report.errors.some((e) => e.target === "escaped@local-dir")).toBe(true);

      const installedRaw = JSON.parse(
        readFileSync(join(pluginsDir, "installed_plugins.json"), "utf8"),
      );
      const installed = InstalledPluginsFileSchemaV2.parse(installedRaw);
      expect(installed.plugins["formatter@local-dir"]?.[0]?.version).toBe("1.0.0");
      expect(installed.plugins["linter@local-file"]?.[0]?.version).toBe("0.5.0");
      expect(installed.plugins["escaped@local-dir"]).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("reconciles mocked github, git-subdir, and npm sources and demotes on SHA-256 mismatch", async () => {
    const base = createTempDir("harness-reconcile-mocked-");
    const pluginsDir = join(base, "plugins");

    try {
      const goodSha = "a".repeat(64);
      const expectedBadSha = "b".repeat(64);
      const actualWrongSha = "c".repeat(64);

      const mockCatalogs: Record<string, PluginMarketplace> = {
        "gh-mkt": {
          name: "gh-mkt",
          plugins: [
            {
              name: "gh-core",
              source: { source: "github", repo: "acme/plugins", path: "plugins/gh-core" },
              version: "1.0.0",
              sha256: goodSha,
            },
            {
              name: "gh-tampered",
              source: { source: "git-subdir", url: "https://git.acme.dev/mono.git", path: "plugins/tampered" },
              version: "1.0.0",
              sha256: expectedBadSha,
            },
            {
              name: "gh-consumer",
              source: { source: "github", repo: "acme/plugins", path: "plugins/gh-consumer" },
              version: "1.0.0",
              dependencies: ["gh-tampered@gh-mkt"],
            },
          ],
        },
        "npm-mkt": {
          name: "npm-mkt",
          plugins: [
            {
              name: "npm-plug",
              source: { source: "npm", package: "@acme/npm-plug", version: "2.1.0" },
              version: "2.1.0",
            },
          ],
        },
      };

      const fetcher: MarketplaceFetcher = {
        async fetchMarketplace(name, _source, destDir) {
          const manifest = mockCatalogs[name];
          if (!manifest) throw new Error(`Unknown mock marketplace ${name}`);
          mkdirSync(destDir, { recursive: true });
          writeFileSync(
            join(destDir, "marketplace.json"),
            JSON.stringify(manifest),
            "utf8",
          );
          return { manifest, rootDir: destDir };
        },
        async fetchPlugin(entry, _mktRoot, cacheDestDir) {
          mkdirSync(cacheDestDir, { recursive: true });
          writeFileSync(
            join(cacheDestDir, "plugin.json"),
            JSON.stringify({ name: entry.name, version: entry.version ?? "1.0.0" }),
            "utf8",
          );
          const sha256 =
            entry.name === "gh-tampered"
              ? actualWrongSha
              : entry.sha256 ?? computeDirectorySha256(cacheDestDir);
          return {
            installPath: cacheDestDir,
            manifest: { name: entry.name, version: entry.version ?? "1.0.0" },
            sha256,
          };
        },
      };

      const reconciler = new MarketplaceReconciler({ pluginsDir, fetcher });
      const report = await reconciler.reconcile({
        extraKnownMarketplaces: {
          "gh-mkt": { source: "github", repo: "acme/plugins" },
          "npm-mkt": { source: "npm", package: "@acme/marketplace" },
        },
        enabledPlugins: {
          "gh-core@gh-mkt": true,
          "gh-tampered@gh-mkt": true,
          "gh-consumer@gh-mkt": true,
          "npm-plug@npm-mkt": true,
        },
      });

      expect(report.installed.map((i) => i.pluginId).sort()).toEqual([
        "gh-core@gh-mkt",
        "npm-plug@npm-mkt",
      ]);
      expect(report.demoted.map((d) => d.pluginId).sort()).toEqual([
        "gh-consumer@gh-mkt",
        "gh-tampered@gh-mkt",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("preserves multi-scope installed_plugins.json V2 entries across different project paths and versions", async () => {
    const base = createTempDir("harness-multiscope-");
    const pluginsDir = join(base, "plugins");
    const projA = join(base, "project-a");
    const projB = join(base, "project-b");
    const mktDir = join(base, "mkt");

    try {
      mkdirSync(projA, { recursive: true });
      mkdirSync(projB, { recursive: true });
      mkdirSync(mktDir, { recursive: true });

      const v1Dir = writePluginFixture(mktDir, "v1", {
        name: "formatter",
        version: "1.0.0",
      });
      const v2Dir = writePluginFixture(mktDir, "v2", {
        name: "formatter",
        version: "2.0.0",
      });
      expect(existsSync(v1Dir)).toBe(true);
      expect(existsSync(v2Dir)).toBe(true);

      const reconciler = new MarketplaceReconciler({ pluginsDir });

      // Project A pins 1.0.0
      writeFileSync(
        join(mktDir, "marketplace.json"),
        JSON.stringify({
          name: "acme",
          plugins: [{ name: "formatter", source: "./v1", version: "1.0.0" }],
        }),
        "utf8",
      );
      await reconciler.reconcile({
        extraKnownMarketplaces: {
          acme: { source: "directory", path: mktDir },
        },
        scopedPlugins: [
          {
            scope: "project",
            projectPath: projA,
            enabledPlugins: { "formatter@acme": true },
          },
        ],
      });

      // Project B pins 2.0.0
      writeFileSync(
        join(mktDir, "marketplace.json"),
        JSON.stringify({
          name: "acme",
          plugins: [{ name: "formatter", source: "./v2", version: "2.0.0" }],
        }),
        "utf8",
      );
      await reconciler.reconcile({
        extraKnownMarketplaces: {
          acme: { source: "directory", path: mktDir },
        },
        forceUpdate: true,
        scopedPlugins: [
          {
            scope: "project",
            projectPath: projB,
            enabledPlugins: { "formatter@acme": true },
          },
        ],
      });

      const installed = InstalledPluginsFileSchemaV2.parse(
        JSON.parse(readFileSync(join(pluginsDir, "installed_plugins.json"), "utf8")),
      );
      const entries = installed.plugins["formatter@acme"] ?? [];
      expect(entries.length).toBe(2);
      const byVersion = new Map(entries.map((e) => [e.version, e]));
      expect(byVersion.get("1.0.0")?.projectPath).toBe(resolve(projA));
      expect(byVersion.get("2.0.0")?.projectPath).toBe(resolve(projB));
      expect(byVersion.get("1.0.0")?.installPath).toContain(join("cache", "acme", "formatter", "1.0.0"));
      expect(byVersion.get("2.0.0")?.installPath).toContain(join("cache", "acme", "formatter", "2.0.0"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("MarketplaceManager & Deep Links", () => {
  test("manages lifecycle (add, list, search, install with TokenVault userConfig, verify, remove) and detects cache tampering", async () => {
    const base = createTempDir("harness-manager-");
    const stateDir = join(base, "state");
    const workspaceDir = join(base, "workspace");
    const mktDir = join(base, "mkt");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    mkdirSync(mktDir, { recursive: true });

    const vault = new TokenVault({
      dbPath: ":memory:",
      encryptionKey: "reconciler-test-vault-key",
    });
    try {
      writePluginFixture(
        mktDir,
        "plugins/formatter",
        {
          name: "formatter",
          version: "1.2.0",
          description: "Formats TypeScript files",
          userConfig: {
            apiKey: { type: "string", required: true, sensitive: true },
            tabWidth: { type: "number", default: 2 },
          },
        },
        { "handler.ts": "export const run = () => 'ok';\n" },
      );
      writeFileSync(
        join(mktDir, "marketplace.json"),
        JSON.stringify({
          name: "acme",
          plugins: [
            {
              name: "formatter",
              source: "./plugins/formatter",
              description: "Formats TypeScript files",
              version: "1.2.0",
              category: "formatting",
              tags: ["typescript", "lint"],
            },
          ],
        }),
        "utf8",
      );

      const manager = new MarketplaceManager({
        stateDir,
        workspaceDir,
      });

      await manager.addMarketplace("acme", { source: "directory", path: mktDir });
      const mkts = await manager.listMarketplaces();
      expect(mkts.map((m) => m.name)).toEqual(["acme"]);

      const matches = await manager.searchCatalog("typescript", {
        category: "formatting",
        tag: "lint",
      });
      expect(matches.length).toBe(1);
      expect(matches[0]?.pluginId).toBe("formatter@acme");

      await manager.installPlugin("formatter@acme", {
        scope: "project",
        projectPath: workspaceDir,
        userConfigValues: { apiKey: "secret-api-key-123", tabWidth: 4 },
        tokenVault: vault,
      });

      expect(vault.getScopedToken("plugin:formatter@acme", "apiKey")?.accessToken).toBe(
        "secret-api-key-123",
      );

      const installed = await manager.listInstalled({
        scope: "project",
        projectPath: workspaceDir,
      });
      expect(installed.length).toBe(1);
      expect(installed[0]?.pluginId).toBe("formatter@acme");

      // Clean verification passes
      const cleanVerify = await manager.verifyInstalled();
      expect(cleanVerify.valid).toBe(true);
      expect(cleanVerify.verified.length).toBe(1);

      // Tamper cached file -> verifyInstalled detects mismatch
      writeFileSync(
        join(installed[0]!.installPath, "handler.ts"),
        "export const run = () => 'pwned';\n",
        "utf8",
      );
      const tamperedVerify = await manager.verifyInstalled();
      expect(tamperedVerify.valid).toBe(false);
      expect(tamperedVerify.failures.length).toBe(1);

      await manager.removePlugin("formatter@acme", {
        scope: "project",
        projectPath: workspaceDir,
      });
      expect(
        (await manager.listInstalled({ scope: "project", projectPath: workspaceDir })).length,
      ).toBe(0);

      await manager.removeMarketplace("acme");
      expect((await manager.listMarketplaces()).length).toBe(0);
    } finally {
      vault.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("parseInstallDeepLink validates harness://install URIs with Zod", () => {
    const pluginLink = parseInstallDeepLink(
      "harness://install?type=plugin&id=formatter%40acme&scope=project",
    );
    expect(pluginLink).toEqual({
      type: "plugin",
      id: "formatter@acme",
      scope: "project",
    });

    const mktSourceJson = encodeURIComponent(
      JSON.stringify({ source: "github", repo: "acme/plugins" }),
    );
    const mktLink = parseInstallDeepLink(
      `harness://install?type=marketplace&id=acme&source=${mktSourceJson}&scope=user`,
    );
    expect(mktLink).toEqual({
      type: "marketplace",
      id: "acme",
      source: { source: "github", repo: "acme/plugins" },
      scope: "user",
    });

    const shorthandLink = parseInstallDeepLink(
      "harness://install?type=marketplace&id=acme&source=github:acme/plugins",
    );
    expect(shorthandLink.source).toEqual({ source: "github", repo: "acme/plugins" });

    expect(() => parseInstallDeepLink("https://evil.com/install?type=plugin&id=a@b")).toThrow();
    expect(() => parseInstallDeepLink("harness://install?type=plugin&id=invalid-id")).toThrow();
    expect(() => parseInstallDeepLink("harness://install?type=marketplace&id=acme")).toThrow();
  });

  test("assertNotSubprocessMutation blocks mutations when HARNESS_TOOL_SUBPROCESS=1", async () => {
    const base = createTempDir("harness-subprocess-guard-");
    try {
      const manager = new MarketplaceManager({
        stateDir: join(base, "state"),
        workspaceDir: join(base, "ws"),
        env: { HARNESS_TOOL_SUBPROCESS: "1" },
      });

      await expect(
        manager.addMarketplace("acme", { source: "directory", path: base }),
      ).rejects.toBeInstanceOf(SubprocessMutationBlockedError);
      await expect(
        manager.installPlugin("formatter@acme"),
      ).rejects.toBeInstanceOf(SubprocessMutationBlockedError);
      await expect(
        manager.removePlugin("formatter@acme"),
      ).rejects.toBeInstanceOf(SubprocessMutationBlockedError);
      await expect(manager.removeMarketplace("acme")).rejects.toBeInstanceOf(
        SubprocessMutationBlockedError,
      );
      await expect(manager.updateMarketplaces()).rejects.toBeInstanceOf(
        SubprocessMutationBlockedError,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
