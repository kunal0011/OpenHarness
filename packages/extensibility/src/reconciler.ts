import { createHash, timingSafeEqual } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  InstalledPluginsFileSchemaV2,
  KnownMarketplacesFileSchema,
  MarketplaceNameSchema,
  PluginIdSchema,
  PluginManifestSchema,
  PluginMarketplaceSchema,
  type InstalledPluginsFileV2,
  type KnownMarketplacesFile,
  type MarketplaceSource,
  type OrgMarketplacePolicy,
  type PluginInstallationEntry,
  type PluginManifest,
  type PluginMarketplace,
  type PluginMarketplaceEntry,
  type PluginScope,
} from "./schemas";
import {
  isBlockedOfficialName,
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
  validateOfficialNameSource,
  verifySha256,
} from "./trust-policy";

/** Result returned by {@link MarketplaceFetcher.fetchMarketplace}. */
export interface FetchMarketplaceResult {
  manifest: PluginMarketplace;
  rootDir: string;
}

/** Result returned by {@link MarketplaceFetcher.fetchPlugin}. */
export interface FetchPluginResult {
  installPath: string;
  manifest?: PluginManifest;
  sha256: string;
}

/** Pluggable transport abstraction for fetching marketplace catalogs and plugin artifacts. */
export interface MarketplaceFetcher {
  fetchMarketplace(
    name: string,
    source: MarketplaceSource,
    destDir: string,
  ): Promise<FetchMarketplaceResult>;
  fetchPlugin(
    entry: PluginMarketplaceEntry,
    marketplaceRootDir: string,
    cacheDestDir: string,
  ): Promise<FetchPluginResult>;
}

/** Scoped plugin intent entry passed to {@link MarketplaceReconciler.reconcile}. */
export interface ScopedEnabledPlugins {
  scope: PluginScope;
  projectPath?: string;
  enabledPlugins: Record<string, boolean>;
}

/** Desired marketplace & plugin state reconciled by {@link MarketplaceReconciler}. */
export interface ReconcileIntent {
  extraKnownMarketplaces?: Record<string, MarketplaceSource>;
  enabledPlugins?: Record<string, boolean>;
  scopedPlugins?: ScopedEnabledPlugins[];
  projectPath?: string;
  defaultScope?: PluginScope;
  policy?: OrgMarketplacePolicy;
  trustedOfficialOrigins?: Record<string, string[]>;
  forceUpdate?: boolean;
  refreshNames?: string[];
}

/** Summary report produced by {@link MarketplaceReconciler.reconcile}. */
export interface ReconcileReport {
  added: string[];
  updated: string[];
  removed: string[];
  installed: Array<{
    pluginId: string;
    scope: PluginScope;
    projectPath?: string;
    version: string;
    installPath: string;
    sha256: string;
  }>;
  demoted: Array<{ pluginId: string; reason: string }>;
  blocked: Array<{
    target: string;
    kind: "marketplace" | "plugin";
    reason: string;
  }>;
  errors: Array<{ target: string; error: string }>;
}

/** Result of {@link MarketplaceReconciler.diffMarketplaces}. */
export interface MarketplaceDiff {
  toAdd: string[];
  toUpdate: string[];
  toRemove: string[];
  unchanged: string[];
}

/** Result of {@link resolveDependencyClosure}. */
export interface DependencyClosureResult {
  ordered: string[];
  missing: string[];
  unauthorizedCrossMarketplace: Array<{
    pluginId: string;
    dependency: string;
  }>;
}

/** Result of {@link verifyAndDemote}. */
export interface VerifyAndDemoteResult {
  active: string[];
  demoted: Array<{ pluginId: string; reason: string }>;
}

function stripGitEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.startsWith("GIT_")) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

/**
 * Resolves the canonical repository root across main repos and linked git worktrees
 * using `git rev-parse --git-common-dir` (with inherited `GIT_*` env vars stripped),
 * falling back to `resolve(dir)` outside git repositories.
 */
export function findCanonicalGitRoot(dir: string): string {
  const absDir = resolve(dir);
  if (!existsSync(absDir)) {
    return absDir;
  }

  let cwdForGit = absDir;
  try {
    if (!statSync(absDir).isDirectory()) {
      cwdForGit = dirname(absDir);
    }
  } catch {
    return absDir;
  }

  const proc = Bun.spawnSync(["git", "rev-parse", "--git-common-dir"], {
    cwd: cwdForGit,
    env: stripGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });

  if (proc.exitCode !== 0) {
    return absDir;
  }

  const rawCommonDir = proc.stdout.toString("utf8").trim();
  if (!rawCommonDir) {
    return absDir;
  }

  let realCwd = cwdForGit;
  try {
    realCwd = realpathSync(cwdForGit);
  } catch {
    // keep cwdForGit
  }

  const resolvedCommon = resolve(realCwd, rawCommonDir);
  let canonicalCommon = resolvedCommon;
  try {
    canonicalCommon = realpathSync(resolvedCommon);
  } catch {
    // keep resolvedCommon
  }

  return basename(canonicalCommon) === ".git"
    ? dirname(canonicalCommon)
    : canonicalCommon;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

/** Computes a deterministic SHA-256 hex digest over all files inside `dir`. */
export function computeDirectorySha256(dir: string): string {
  const absDir = resolve(dir);
  const hash = createHash("sha256");

  const walk = (currentDir: string): void => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPath = relative(absDir, fullPath).split(sep).join("/");
      if (entry.isDirectory()) {
        hash.update(`dir:${relPath}\0`);
        walk(fullPath);
      } else if (entry.isSymbolicLink()) {
        hash.update(`sym:${relPath}\0`);
      } else if (entry.isFile()) {
        hash.update(`file:${relPath}\0`);
        hash.update(readFileSync(fullPath));
      }
    }
  };

  if (existsSync(absDir)) {
    const st = lstatSync(absDir);
    if (st.isFile()) {
      hash.update(readFileSync(absDir));
    } else if (st.isDirectory()) {
      walk(absDir);
    }
  }

  return hash.digest("hex");
}

function constantTimeHexEquals(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normA) || !/^[a-f0-9]{64}$/.test(normB)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(normA, "hex"), Buffer.from(normB, "hex"));
}

function isContainedInRoot(targetPath: string, rootDir: string): boolean {
  const realRoot = realpathSync(resolve(rootDir));
  const realTarget = realpathSync(resolve(targetPath));
  return realTarget === realRoot || realTarget.startsWith(`${realRoot}${sep}`);
}

function assertSubtreeContained(dir: string, boundaryRoot: string): void {
  const realBoundary = realpathSync(resolve(boundaryRoot));
  const checkPath = (current: string): void => {
    const st = lstatSync(current);
    if (st.isSymbolicLink()) {
      const target = realpathSync(current);
      if (target !== realBoundary && !target.startsWith(`${realBoundary}${sep}`)) {
        throw new Error(
          `Path containment violation: symlink '${current}' escapes '${boundaryRoot}'`,
        );
      }
      return;
    }
    if (st.isDirectory()) {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        checkPath(join(current, entry.name));
      }
    }
  };
  checkPath(dir);
}

/** Reads and validates `marketplace.json` or `.harness-plugin/marketplace.json` from `rootDir`. */
export function loadMarketplaceManifestFromDir(
  rootDir: string,
  subPath?: string,
): PluginMarketplace {
  const candidates: string[] = [];
  if (subPath) {
    const resolvedSub = resolve(rootDir, subPath);
    if (!isContainedInRoot(resolvedSub, rootDir)) {
      throw new Error(
        `Marketplace subpath '${subPath}' escapes marketplace root '${rootDir}'`,
      );
    }
    if (existsSync(resolvedSub) && statSync(resolvedSub).isFile()) {
      candidates.push(resolvedSub);
    } else {
      candidates.push(
        join(resolvedSub, ".harness-plugin", "marketplace.json"),
        join(resolvedSub, ".claude-plugin", "marketplace.json"),
        join(resolvedSub, "marketplace.json"),
      );
    }
  } else {
    candidates.push(
      join(rootDir, ".harness-plugin", "marketplace.json"),
      join(rootDir, ".claude-plugin", "marketplace.json"),
      join(rootDir, "marketplace.json"),
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as unknown;
      return PluginMarketplaceSchema.parse(parsed);
    }
  }

  throw new Error(
    `No marketplace.json or .harness-plugin/marketplace.json found in '${rootDir}'`,
  );
}

/** Reads and validates optional `plugin.json`, `.harness-plugin/plugin.json`, or `.claude-plugin/plugin.json` from `pluginDir`. */
export function loadPluginManifestFromDir(
  pluginDir: string,
): PluginManifest | undefined {
  const candidates = [
    join(pluginDir, ".harness-plugin", "plugin.json"),
    join(pluginDir, "plugin.json"),
    join(pluginDir, ".claude-plugin", "plugin.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as unknown;
      return PluginManifestSchema.parse(parsed);
    }
  }
  return undefined;
}

async function runCommandOrThrow(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Promise<{ stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env ?? stripGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `Command '${cmd.join(" ")}' failed with exit code ${exitCode}: ${stderr.trim() || stdout.trim()}`,
    );
  }
  return { stdout, stderr };
}

/**
 * Default {@link MarketplaceFetcher} supporting `directory`, `file`, inline `settings`,
 * HTTP `url`, `github`, `git`, `git-subdir`, `npm`, and `pip` sources with strict path containment.
 */
export class DefaultMarketplaceFetcher implements MarketplaceFetcher {
  async fetchMarketplace(
    name: string,
    source: MarketplaceSource,
    destDir: string,
  ): Promise<FetchMarketplaceResult> {
    const absDest = resolve(destDir);

    switch (source.source) {
      case "directory": {
        const srcRoot = resolve(source.path);
        if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) {
          throw new Error(`Marketplace directory does not exist: ${srcRoot}`);
        }
        const manifest = loadMarketplaceManifestFromDir(srcRoot);
        if (absDest !== srcRoot) {
          rmSync(absDest, { recursive: true, force: true });
          mkdirSync(absDest, { recursive: true });
          cpSync(srcRoot, absDest, {
            recursive: true,
            force: true,
            dereference: false,
          });
        }
        return { manifest, rootDir: absDest };
      }

      case "file": {
        const srcFile = resolve(source.path);
        if (!existsSync(srcFile) || !statSync(srcFile).isFile()) {
          throw new Error(`Marketplace file does not exist: ${srcFile}`);
        }
        const manifest = PluginMarketplaceSchema.parse(
          JSON.parse(readFileSync(srcFile, "utf8")) as unknown,
        );
        rmSync(absDest, { recursive: true, force: true });
        mkdirSync(absDest, { recursive: true });
        writeFileSync(
          join(absDest, "marketplace.json"),
          JSON.stringify(manifest, null, 2),
          "utf8",
        );
        return { manifest, rootDir: dirname(srcFile) };
      }

      case "settings": {
        const manifest = PluginMarketplaceSchema.parse({
          name: source.name ?? name,
          plugins: source.plugins ?? [],
        });
        rmSync(absDest, { recursive: true, force: true });
        mkdirSync(absDest, { recursive: true });
        writeFileSync(
          join(absDest, "marketplace.json"),
          JSON.stringify(manifest, null, 2),
          "utf8",
        );
        return { manifest, rootDir: absDest };
      }

      case "url": {
        const response = await fetch(source.url, {
          headers: source.headers,
        });
        if (!response.ok) {
          throw new Error(
            `Failed to fetch marketplace '${name}' from ${source.url}: HTTP ${response.status}`,
          );
        }
        const manifest = PluginMarketplaceSchema.parse(await response.json());
        rmSync(absDest, { recursive: true, force: true });
        mkdirSync(absDest, { recursive: true });
        writeFileSync(
          join(absDest, "marketplace.json"),
          JSON.stringify(manifest, null, 2),
          "utf8",
        );
        return { manifest, rootDir: absDest };
      }

      case "github":
      case "git": {
        const repoUrl =
          source.source === "github"
            ? `https://github.com/${source.repo}.git`
            : source.url;
        rmSync(absDest, { recursive: true, force: true });
        mkdirSync(dirname(absDest), { recursive: true });
        const cloneArgs = ["git", "clone", "--depth", "1", "--filter=tree:0"];
        if (source.ref) {
          cloneArgs.push("--branch", source.ref);
        }
        cloneArgs.push(repoUrl, absDest);
        await runCommandOrThrow(cloneArgs);
        const manifest = loadMarketplaceManifestFromDir(absDest, source.path);
        return { manifest, rootDir: absDest };
      }

      case "npm": {
        const pkgSpec = source.version
          ? `${source.package}@${source.version}`
          : source.package;
        const staging = mkdtempSync(join(tmpdir(), "harness-npm-mkt-"));
        try {
          const packCmd = ["npm", "pack", pkgSpec, "--pack-destination", staging];
          if (source.registry) {
            packCmd.push("--registry", source.registry);
          }
          const { stdout } = await runCommandOrThrow(packCmd);
          const tarballName = stdout.trim().split(/\r?\n/).pop()?.trim();
          if (!tarballName) {
            throw new Error(`npm pack did not produce a tarball for ${pkgSpec}`);
          }
          rmSync(absDest, { recursive: true, force: true });
          mkdirSync(absDest, { recursive: true });
          await runCommandOrThrow([
            "tar",
            "-xzf",
            join(staging, tarballName),
            "-C",
            absDest,
            "--strip-components=1",
          ]);
          const manifest = loadMarketplaceManifestFromDir(absDest);
          return { manifest, rootDir: absDest };
        } finally {
          rmSync(staging, { recursive: true, force: true });
        }
      }

      case "hostPattern":
      case "pathPattern":
        throw new Error(
          `Policy matcher source '${source.source}' cannot be fetched directly`,
        );
    }
  }

  async fetchPlugin(
    entry: PluginMarketplaceEntry,
    marketplaceRootDir: string,
    cacheDestDir: string,
  ): Promise<FetchPluginResult> {
    const absDest = resolve(cacheDestDir);
    rmSync(absDest, { recursive: true, force: true });
    mkdirSync(absDest, { recursive: true });

    const src = entry.source;
    if (typeof src === "string") {
      const absRoot = resolve(marketplaceRootDir);
      if (!existsSync(absRoot)) {
        throw new Error(`Marketplace root does not exist: ${absRoot}`);
      }
      const candidate = resolve(absRoot, src);
      if (!existsSync(candidate)) {
        throw new Error(
          `Plugin '${entry.name}' relative source '${src}' not found in '${absRoot}'`,
        );
      }
      if (!isContainedInRoot(candidate, absRoot)) {
        throw new Error(
          `Path containment violation: plugin '${entry.name}' source '${src}' escapes '${absRoot}'`,
        );
      }
      assertSubtreeContained(candidate, absRoot);
      cpSync(realpathSync(candidate), absDest, {
        recursive: true,
        force: true,
        dereference: false,
      });
    } else {
      switch (src.source) {
        case "url": {
          const response = await fetch(src.url);
          if (!response.ok) {
            throw new Error(
              `Failed to fetch plugin '${entry.name}' from ${src.url}: HTTP ${response.status}`,
            );
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (src.sha256 && !verifySha256(bytes, src.sha256)) {
            throw new Error(
              `SHA-256 verification failed for plugin '${entry.name}' download from ${src.url}`,
            );
          }
          const cleanUrl = src.url.split("?")[0]?.toLowerCase() ?? "";
          if (cleanUrl.endsWith(".tar.gz") || cleanUrl.endsWith(".tgz")) {
            const tmpArchive = join(absDest, "__artifact.tgz");
            writeFileSync(tmpArchive, bytes);
            await runCommandOrThrow([
              "tar",
              "-xzf",
              tmpArchive,
              "-C",
              absDest,
            ]);
            rmSync(tmpArchive, { force: true });
          } else {
            const filename = basename(cleanUrl) || "artifact.bin";
            writeFileSync(join(absDest, filename), bytes);
          }
          break;
        }

        case "github":
        case "git-subdir": {
          const repoUrl =
            src.source === "github"
              ? `https://github.com/${src.repo}.git`
              : src.url;
          const staging = mkdtempSync(join(tmpdir(), "harness-git-plugin-"));
          try {
            const cloneArgs = [
              "git",
              "clone",
              "--filter=tree:0",
              "--no-checkout",
            ];
            if (src.path) {
              cloneArgs.push("--sparse");
            }
            if (src.ref) {
              cloneArgs.push("--branch", src.ref);
            }
            cloneArgs.push(repoUrl, staging);
            await runCommandOrThrow(cloneArgs);

            if (src.path) {
              await runCommandOrThrow(
                ["git", "sparse-checkout", "set", "--cone", src.path],
                { cwd: staging },
              );
            }
            await runCommandOrThrow(
              ["git", "checkout", src.sha ?? src.ref ?? "HEAD"],
              { cwd: staging },
            );

            const copyFrom = src.path ? resolve(staging, src.path) : staging;
            if (!existsSync(copyFrom)) {
              throw new Error(
                `Plugin path '${src.path ?? "."}' not found in ${repoUrl}`,
              );
            }
            if (!isContainedInRoot(copyFrom, staging)) {
              throw new Error(
                `Path containment violation: '${src.path}' escapes repository root`,
              );
            }
            assertSubtreeContained(copyFrom, staging);
            cpSync(realpathSync(copyFrom), absDest, {
              recursive: true,
              force: true,
              dereference: false,
            });
          } finally {
            rmSync(staging, { recursive: true, force: true });
          }
          break;
        }

        case "npm": {
          const pkgSpec = src.version
            ? `${src.package}@${src.version}`
            : src.package;
          const staging = mkdtempSync(join(tmpdir(), "harness-npm-plugin-"));
          try {
            const packCmd = ["npm", "pack", pkgSpec, "--pack-destination", staging];
            if (src.registry) {
              packCmd.push("--registry", src.registry);
            }
            const { stdout } = await runCommandOrThrow(packCmd);
            const tarballName = stdout.trim().split(/\r?\n/).pop()?.trim();
            if (!tarballName) {
              throw new Error(`npm pack did not produce a tarball for ${pkgSpec}`);
            }
            await runCommandOrThrow([
              "tar",
              "-xzf",
              join(staging, tarballName),
              "-C",
              absDest,
              "--strip-components=1",
            ]);
          } finally {
            rmSync(staging, { recursive: true, force: true });
          }
          break;
        }

        case "pip": {
          const pkgSpec = src.version
            ? `${src.package}==${src.version}`
            : src.package;
          const pipCmd = [
            "pip",
            "download",
            "--no-deps",
            "-d",
            absDest,
            ...(src.indexUrl ? ["--index-url", src.indexUrl] : []),
            pkgSpec,
          ];
          await runCommandOrThrow(pipCmd);
          break;
        }
      }
    }

    const manifest = loadPluginManifestFromDir(absDest);
    const sha256 = computeDirectorySha256(absDest);
    return {
      installPath: absDest,
      manifest,
      sha256,
    };
  }
}

interface NormalizedDependency {
  pluginId: string;
  optional: boolean;
}

function extractEntryDependencies(
  dependencies: PluginMarketplaceEntry["dependencies"] | PluginManifest["dependencies"],
): NormalizedDependency[] {
  if (!dependencies) return [];
  if (Array.isArray(dependencies)) {
    return dependencies.map((item) =>
      typeof item === "string"
        ? { pluginId: item, optional: false }
        : { pluginId: item.plugin, optional: Boolean(item.optional) },
    );
  }
  return Object.keys(dependencies).map((pluginId) => ({
    pluginId,
    optional: false,
  }));
}

function splitPluginId(
  pluginId: string,
): { pluginName: string; marketplaceName: string } | null {
  const parsed = PluginIdSchema.safeParse(pluginId);
  if (!parsed.success) return null;
  const idx = pluginId.lastIndexOf("@");
  return {
    pluginName: pluginId.slice(0, idx),
    marketplaceName: pluginId.slice(idx + 1),
  };
}

function lookupCatalogEntry(
  pluginId: string,
  catalogs: Map<string, PluginMarketplace>,
): { catalog: PluginMarketplace; entry: PluginMarketplaceEntry; marketplaceName: string } | null {
  const parts = splitPluginId(pluginId);
  if (!parts) return null;
  const catalog = catalogs.get(parts.marketplaceName);
  if (!catalog) return null;
  const entry = catalog.plugins.find((p) => p.name === parts.pluginName);
  if (!entry) return null;
  return { catalog, entry, marketplaceName: parts.marketplaceName };
}

/**
 * Resolves the transitive dependency closure for `requestedIds` across `catalogs` in
 * dependency-first topological order, rejecting cross-marketplace dependencies unless
 * the root marketplace's `allowCrossMarketplaceDependenciesOn` explicitly authorizes
 * the target marketplace.
 */
export function resolveDependencyClosure(
  requestedIds: readonly string[],
  catalogs: Map<string, PluginMarketplace>,
): DependencyClosureResult {
  const ordered: string[] = [];
  const orderedSet = new Set<string>();
  const missing: string[] = [];
  const missingSet = new Set<string>();
  const unauthorizedCrossMarketplace: Array<{
    pluginId: string;
    dependency: string;
  }> = [];
  const unauthorizedKeys = new Set<string>();
  const visiting = new Set<string>();

  const visit = (
    pluginId: string,
    rootMarketplaceName: string,
    isOptional = false,
  ): void => {
    if (orderedSet.has(pluginId) || visiting.has(pluginId)) {
      return;
    }

    const found = lookupCatalogEntry(pluginId, catalogs);
    if (!found) {
      if (!isOptional && !missingSet.has(pluginId)) {
        missingSet.add(pluginId);
        missing.push(pluginId);
      }
      return;
    }

    visiting.add(pluginId);

    const rootCatalog = catalogs.get(rootMarketplaceName);
    const deps = extractEntryDependencies(found.entry.dependencies);
    for (const dep of deps) {
      const depParts = splitPluginId(dep.pluginId);
      if (!depParts) {
        if (!dep.optional && !missingSet.has(dep.pluginId)) {
          missingSet.add(dep.pluginId);
          missing.push(dep.pluginId);
        }
        continue;
      }

      if (depParts.marketplaceName !== found.marketplaceName) {
        const authorizedTargets =
          rootCatalog?.allowCrossMarketplaceDependenciesOn ?? [];
        const isAllowed =
          depParts.marketplaceName === rootMarketplaceName ||
          authorizedTargets.includes(depParts.marketplaceName);
        if (!isAllowed) {
          const edgeKey = `${pluginId}->${dep.pluginId}`;
          if (!unauthorizedKeys.has(edgeKey)) {
            unauthorizedKeys.add(edgeKey);
            unauthorizedCrossMarketplace.push({
              pluginId,
              dependency: dep.pluginId,
            });
          }
          continue;
        }
      }

      visit(dep.pluginId, rootMarketplaceName, dep.optional);
    }

    visiting.delete(pluginId);
    orderedSet.add(pluginId);
    ordered.push(pluginId);
  };

  for (const requestedId of requestedIds) {
    const parts = splitPluginId(requestedId);
    if (!parts) {
      if (!missingSet.has(requestedId)) {
        missingSet.add(requestedId);
        missing.push(requestedId);
      }
      continue;
    }
    visit(requestedId, parts.marketplaceName, false);
  }

  return {
    ordered,
    missing,
    unauthorizedCrossMarketplace,
  };
}

/**
 * Demotes any plugin whose own verification failed or whose transitive dependency
 * failed verification or was demoted.
 */
export function verifyAndDemote(
  resolvedIds: readonly string[],
  failedIds: Set<string>,
  dependencyGraph: Map<string, string[]>,
): VerifyAndDemoteResult {
  const demotionReasons = new Map<string, string>();

  for (const id of resolvedIds) {
    if (failedIds.has(id)) {
      demotionReasons.set(id, `Plugin '${id}' failed verification`);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of resolvedIds) {
      if (demotionReasons.has(id)) continue;
      const deps = dependencyGraph.get(id) ?? [];
      for (const dep of deps) {
        if (failedIds.has(dep) || demotionReasons.has(dep)) {
          demotionReasons.set(
            id,
            `Dependency '${dep}' failed verification or was demoted`,
          );
          changed = true;
          break;
        }
      }
    }
  }

  const active: string[] = [];
  const demoted: Array<{ pluginId: string; reason: string }> = [];
  for (const id of resolvedIds) {
    const reason = demotionReasons.get(id);
    if (reason) {
      demoted.push({ pluginId: id, reason });
    } else {
      active.push(id);
    }
  }

  return { active, demoted };
}

export interface MarketplaceReconcilerOptions {
  pluginsDir: string;
  fetcher?: MarketplaceFetcher;
}

/**
 * Intent-vs-state reconciler managing `<pluginsDir>/known_marketplaces.json`,
 * `<pluginsDir>/installed_plugins.json` (V2 multi-scope map), `<pluginsDir>/marketplaces/`,
 * and immutable `<pluginsDir>/cache/<marketplace>/<plugin>/<version>/`.
 */
export class MarketplaceReconciler {
  readonly pluginsDir: string;
  readonly knownMarketplacesPath: string;
  readonly installedPluginsPath: string;
  readonly marketplacesDir: string;
  readonly cacheDir: string;
  private readonly fetcher: MarketplaceFetcher;

  constructor(options: MarketplaceReconcilerOptions) {
    this.pluginsDir = resolve(options.pluginsDir);
    this.knownMarketplacesPath = join(this.pluginsDir, "known_marketplaces.json");
    this.installedPluginsPath = join(this.pluginsDir, "installed_plugins.json");
    this.marketplacesDir = join(this.pluginsDir, "marketplaces");
    this.cacheDir = join(this.pluginsDir, "cache");
    this.fetcher = options.fetcher ?? new DefaultMarketplaceFetcher();
  }

  readKnownMarketplaces(): KnownMarketplacesFile {
    if (!existsSync(this.knownMarketplacesPath)) {
      return {};
    }
    const raw = JSON.parse(readFileSync(this.knownMarketplacesPath, "utf8")) as unknown;
    return KnownMarketplacesFileSchema.parse(raw);
  }

  writeKnownMarketplaces(state: KnownMarketplacesFile): void {
    mkdirSync(this.pluginsDir, { recursive: true });
    const validated = KnownMarketplacesFileSchema.parse(state);
    writeFileSync(
      this.knownMarketplacesPath,
      `${JSON.stringify(validated, null, 2)}\n`,
      "utf8",
    );
  }

  readInstalledPlugins(): InstalledPluginsFileV2 {
    if (!existsSync(this.installedPluginsPath)) {
      return { version: 2, plugins: {} };
    }
    const raw = JSON.parse(readFileSync(this.installedPluginsPath, "utf8")) as unknown;
    return InstalledPluginsFileSchemaV2.parse(raw);
  }

  writeInstalledPlugins(state: InstalledPluginsFileV2): void {
    mkdirSync(this.pluginsDir, { recursive: true });
    const validated = InstalledPluginsFileSchemaV2.parse(state);
    writeFileSync(
      this.installedPluginsPath,
      `${JSON.stringify(validated, null, 2)}\n`,
      "utf8",
    );
  }

  /** Computes additions, updates, removals, and unchanged marketplaces against known state. */
  diffMarketplaces(
    declaredIntent: Record<string, MarketplaceSource>,
    knownState: KnownMarketplacesFile,
  ): MarketplaceDiff {
    const toAdd: string[] = [];
    const toUpdate: string[] = [];
    const toRemove: string[] = [];
    const unchanged: string[] = [];

    for (const [name, source] of Object.entries(declaredIntent)) {
      const existing = knownState[name];
      if (!existing) {
        toAdd.push(name);
      } else if (stableStringify(existing.source) !== stableStringify(source)) {
        toUpdate.push(name);
      } else {
        unchanged.push(name);
      }
    }

    for (const name of Object.keys(knownState)) {
      if (!(name in declaredIntent)) {
        toRemove.push(name);
      }
    }

    return { toAdd, toUpdate, toRemove, unchanged };
  }

  private loadCachedCatalog(
    name: string,
    record: KnownMarketplacesFile[string],
  ): PluginMarketplace | null {
    try {
      if (record.source.source === "settings") {
        return PluginMarketplaceSchema.parse({
          name: record.source.name ?? name,
          plugins: record.source.plugins ?? [],
        });
      }
      if (record.source.source === "file") {
        const filePath = resolve(record.source.path);
        if (existsSync(filePath)) {
          return PluginMarketplaceSchema.parse(
            JSON.parse(readFileSync(filePath, "utf8")) as unknown,
          );
        }
      }
      const subPath =
        record.source.source === "github" || record.source.source === "git"
          ? record.source.path
          : undefined;
      return loadMarketplaceManifestFromDir(record.installLocation, subPath);
    } catch {
      return null;
    }
  }

  /**
   * Reconciles declared marketplace sources and scoped plugin intents into
   * `known_marketplaces.json`, immutable `cache/`, and `installed_plugins.json` V2.
   */
  async reconcile(intent: ReconcileIntent): Promise<ReconcileReport> {
    mkdirSync(this.pluginsDir, { recursive: true });
    mkdirSync(this.marketplacesDir, { recursive: true });
    mkdirSync(this.cacheDir, { recursive: true });

    const report: ReconcileReport = {
      added: [],
      updated: [],
      removed: [],
      installed: [],
      demoted: [],
      blocked: [],
      errors: [],
    };

    const knownState = this.readKnownMarketplaces();
    const declared = intent.extraKnownMarketplaces ?? {};
    const validDeclared: Record<string, MarketplaceSource> = {};

    // 1. Validate declared marketplaces against name, origin, and org policy
    for (const [name, source] of Object.entries(declared)) {
      const nameCheck = MarketplaceNameSchema.safeParse(name);
      const blockedName = isBlockedOfficialName(name);
      if (blockedName.blocked) {
        report.blocked.push({
          target: name,
          kind: "marketplace",
          reason:
            blockedName.reason ??
            `Marketplace '${name}' impersonates an official marketplace`,
        });
        continue;
      }
      if (!nameCheck.success) {
        report.blocked.push({
          target: name,
          kind: "marketplace",
          reason: nameCheck.error.issues[0]?.message ?? `Invalid marketplace name '${name}'`,
        });
        continue;
      }

      const originCheck = validateOfficialNameSource(
        name,
        source,
        intent.trustedOfficialOrigins,
      );
      if (!originCheck.valid) {
        report.blocked.push({
          target: name,
          kind: "marketplace",
          reason:
            originCheck.reason ??
            `Marketplace '${name}' origin failed validation`,
        });
        continue;
      }

      const policyCheck = isSourceAllowedByPolicy(name, source, intent.policy);
      if (!policyCheck.allowed) {
        report.blocked.push({
          target: name,
          kind: "marketplace",
          reason:
            policyCheck.reason ??
            `Marketplace '${name}' blocked by organization policy`,
        });
        continue;
      }

      validDeclared[name] = source;
    }

    // 2. Diff & fetch marketplaces
    const diff = this.diffMarketplaces(validDeclared, knownState);
    const refreshSet = new Set(intent.refreshNames ?? []);
    const toFetch = new Set<string>([...diff.toAdd, ...diff.toUpdate]);
    const catalogs = new Map<string, PluginMarketplace>();

    for (const name of diff.unchanged) {
      if (intent.forceUpdate || refreshSet.has(name)) {
        toFetch.add(name);
        continue;
      }
      const existingRecord = knownState[name]!;
      const loaded = this.loadCachedCatalog(name, existingRecord);
      if (loaded) {
        catalogs.set(name, loaded);
      } else {
        toFetch.add(name);
      }
    }

    for (const name of diff.toRemove) {
      delete knownState[name];
      rmSync(join(this.marketplacesDir, name), { recursive: true, force: true });
      report.removed.push(name);
    }

    for (const name of toFetch) {
      const source = validDeclared[name]!;
      const destDir = join(this.marketplacesDir, name);
      try {
        const fetched = await this.fetcher.fetchMarketplace(name, source, destDir);
        catalogs.set(name, fetched.manifest);
        knownState[name] = {
          source,
          installLocation: fetched.rootDir,
          lastUpdated: new Date().toISOString(),
        };
        if (diff.toAdd.includes(name)) {
          report.added.push(name);
        } else {
          report.updated.push(name);
        }
      } catch (err) {
        report.errors.push({
          target: name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.writeKnownMarketplaces(knownState);

    // 3. Resolve enabled plugins across declared scopes
    const scopeGroups: ScopedEnabledPlugins[] = [];
    if (intent.scopedPlugins) {
      scopeGroups.push(...intent.scopedPlugins);
    }
    if (intent.enabledPlugins !== undefined) {
      scopeGroups.push({
        scope: intent.defaultScope ?? "user",
        projectPath: intent.projectPath,
        enabledPlugins: intent.enabledPlugins,
      });
    }

    if (scopeGroups.length === 0) {
      return report;
    }

    const installedFile = this.readInstalledPlugins();
    const demotedRecorded = new Set<string>();
    const blockedRecorded = new Set<string>();
    const fetchedCache = new Map<
      string,
      { entry: PluginMarketplaceEntry; version: string; fetched: FetchPluginResult }
    >();

    for (const group of scopeGroups) {
      const canonicalProjectPath =
        (group.scope === "project" || group.scope === "local") && group.projectPath
          ? findCanonicalGitRoot(group.projectPath)
          : undefined;

      const matchesGroup = (rec: PluginInstallationEntry): boolean => {
        if (rec.scope !== group.scope) return false;
        if (group.scope === "project" || group.scope === "local") {
          return rec.projectPath === canonicalProjectPath;
        }
        return true;
      };

      const requestedIds: string[] = [];
      for (const [pluginId, enabled] of Object.entries(group.enabledPlugins)) {
        if (enabled !== true) continue;
        if (isPluginBlockedByPolicy(pluginId, intent.policy)) {
          const blockKey = `${group.scope}:${canonicalProjectPath ?? ""}:${pluginId}`;
          if (!blockedRecorded.has(blockKey)) {
            blockedRecorded.add(blockKey);
            report.blocked.push({
              target: pluginId,
              kind: "plugin",
              reason: `Plugin '${pluginId}' is disabled by organization policy`,
            });
          }
          continue;
        }
        requestedIds.push(pluginId);
      }

      const closure = resolveDependencyClosure(requestedIds, catalogs);
      const failedIds = new Set<string>();
      const dependencyGraph = new Map<string, string[]>();

      for (const missingId of closure.missing) {
        failedIds.add(missingId);
        report.errors.push({
          target: missingId,
          error: `Plugin '${missingId}' was not found in known marketplaces`,
        });
      }

      for (const unauth of closure.unauthorizedCrossMarketplace) {
        failedIds.add(unauth.dependency);
        failedIds.add(unauth.pluginId);
        const blockKey = `cross:${unauth.pluginId}->${unauth.dependency}`;
        if (!blockedRecorded.has(blockKey)) {
          blockedRecorded.add(blockKey);
          report.blocked.push({
            target: unauth.dependency,
            kind: "plugin",
            reason: `Cross-marketplace dependency '${unauth.dependency}' from '${unauth.pluginId}' is not authorized`,
          });
        }
      }

      // Build dependency graph & fetch artifacts for closure plugins
      for (const pluginId of closure.ordered) {
        const found = lookupCatalogEntry(pluginId, catalogs);
        if (!found) {
          failedIds.add(pluginId);
          continue;
        }

        const deps = extractEntryDependencies(found.entry.dependencies).map(
          (d) => d.pluginId,
        );
        dependencyGraph.set(pluginId, deps);

        if (isPluginBlockedByPolicy(pluginId, intent.policy)) {
          failedIds.add(pluginId);
          const blockKey = `policy:${pluginId}`;
          if (!blockedRecorded.has(blockKey)) {
            blockedRecorded.add(blockKey);
            report.blocked.push({
              target: pluginId,
              kind: "plugin",
              reason: `Plugin '${pluginId}' is disabled by organization policy`,
            });
          }
          continue;
        }

        const version =
          found.entry.version ?? found.catalog.metadata?.version ?? "0.0.0";
        const cacheKey = `${pluginId}@${version}`;
        let cached = fetchedCache.get(cacheKey);
        if (!cached) {
          const mktRecord = knownState[found.marketplaceName];
          const mktRoot =
            mktRecord?.installLocation ??
            join(this.marketplacesDir, found.marketplaceName);
          const cacheDestDir = join(
            this.cacheDir,
            found.marketplaceName,
            found.entry.name,
            version,
          );
          try {
            const fetched = await this.fetcher.fetchPlugin(
              found.entry,
              mktRoot,
              cacheDestDir,
            );
            cached = { entry: found.entry, version, fetched };
            fetchedCache.set(cacheKey, cached);
          } catch (err) {
            failedIds.add(pluginId);
            report.errors.push({
              target: pluginId,
              error: err instanceof Error ? err.message : String(err),
            });
            continue;
          }
        }

        if (
          cached.entry.sha256 &&
          !constantTimeHexEquals(cached.fetched.sha256, cached.entry.sha256)
        ) {
          failedIds.add(pluginId);
          report.errors.push({
            target: pluginId,
            error: `SHA-256 mismatch for '${pluginId}': expected ${cached.entry.sha256}, got ${cached.fetched.sha256}`,
          });
          continue;
        }

        if (cached.fetched.manifest?.dependencies) {
          const manifestDeps = extractEntryDependencies(
            cached.fetched.manifest.dependencies,
          ).map((d) => d.pluginId);
          const mergedDeps = new Set([...deps, ...manifestDeps]);
          dependencyGraph.set(pluginId, [...mergedDeps]);
        }
      }

      const verified = verifyAndDemote(
        closure.ordered,
        failedIds,
        dependencyGraph,
      );

      for (const dem of verified.demoted) {
        const key = `${group.scope}:${canonicalProjectPath ?? ""}:${dem.pluginId}`;
        if (!demotedRecorded.has(key)) {
          demotedRecorded.add(key);
          report.demoted.push(dem);
        }
      }

      const activeSet = new Set(verified.active);
      const nowIso = new Date().toISOString();

      // Prune existing entries in THIS (scope, projectPath) that are no longer active
      for (const [existingPluginId, entries] of Object.entries(installedFile.plugins)) {
        if (!activeSet.has(existingPluginId)) {
          const remaining = entries.filter((rec) => !matchesGroup(rec));
          if (remaining.length === 0) {
            delete installedFile.plugins[existingPluginId];
          } else {
            installedFile.plugins[existingPluginId] = remaining;
          }
        }
      }

      // Upsert active entries for THIS (scope, projectPath), preserving other scopes/projects
      for (const pluginId of verified.active) {
        const found = lookupCatalogEntry(pluginId, catalogs);
        if (!found) continue;
        const version =
          found.entry.version ?? found.catalog.metadata?.version ?? "0.0.0";
        const cached = fetchedCache.get(`${pluginId}@${version}`);
        if (!cached) continue;

        const mktSource = knownState[found.marketplaceName]?.source;
        const isLocal =
          mktSource?.source === "directory" ||
          mktSource?.source === "file" ||
          mktSource?.source === "settings";

        const existingEntries = installedFile.plugins[pluginId] ?? [];
        const previousForGroup = existingEntries.find(matchesGroup);
        const preservedOthers = existingEntries.filter((rec) => !matchesGroup(rec));

        const nextEntry: PluginInstallationEntry = {
          scope: group.scope,
          ...(canonicalProjectPath ? { projectPath: canonicalProjectPath } : {}),
          installPath: cached.fetched.installPath,
          version,
          installedAt: previousForGroup?.installedAt ?? nowIso,
          lastUpdated: nowIso,
          sha256: cached.fetched.sha256,
          isLocal,
        };

        installedFile.plugins[pluginId] = [...preservedOthers, nextEntry];
        report.installed.push({
          pluginId,
          scope: group.scope,
          ...(canonicalProjectPath ? { projectPath: canonicalProjectPath } : {}),
          version,
          installPath: cached.fetched.installPath,
          sha256: cached.fetched.sha256,
        });
      }
    }

    this.writeInstalledPlugins(installedFile);
    return report;
  }
}
