import { timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  MarketplaceNameSchema,
  MarketplaceSourceSchema,
  OrgMarketplacePolicySchema,
  PluginIdSchema,
  PluginScopeSchema,
  type MarketplaceSource,
  type OrgMarketplacePolicy,
  type PluginMarketplace,
  type PluginMarketplaceEntry,
  type PluginScope,
} from "./schemas";
import {
  MarketplaceReconciler,
  computeDirectorySha256,
  findCanonicalGitRoot,
  loadMarketplaceManifestFromDir,
  loadPluginManifestFromDir,
  type MarketplaceFetcher,
  type ReconcileReport,
  type ScopedEnabledPlugins,
} from "./reconciler";
import {
  assertNotSubprocessMutation,
  isBlockedOfficialName,
  isPluginBlockedByPolicy,
  isSourceAllowedByPolicy,
  validateOfficialNameSource,
} from "./trust-policy";
import type { TokenVault } from "./token-vault";
import { loadInstalledPlugins, type PluginHost } from "./plugin-host";
import type { McpbLoader } from "./mcpb-loader";

/** Settings JSON subset used for intent-based marketplace and plugin configuration. */
export interface MarketplaceSettingsFile {
  extraKnownMarketplaces?: Record<string, MarketplaceSource>;
  enabledPlugins?: Record<string, boolean>;
  pluginUserConfig?: Record<string, Record<string, string | number | boolean>>;
  [key: string]: unknown;
}

/** Result item returned by {@link MarketplaceManager.listMarketplaces}. */
export interface MarketplaceSummary {
  name: string;
  source: MarketplaceSource;
  installLocation: string;
  lastUpdated: string;
  autoUpdate?: boolean;
  pluginCount: number;
}

/** Result item returned by {@link MarketplaceManager.searchCatalog}. */
export interface CatalogSearchResult {
  pluginId: string;
  marketplace: string;
  entry: PluginMarketplaceEntry;
  installed: boolean;
  blocked: boolean;
}

/** Result item returned by {@link MarketplaceManager.listInstalled}. */
export interface InstalledPluginSummary {
  pluginId: string;
  scope: PluginScope;
  projectPath?: string;
  installPath: string;
  version: string;
  installedAt?: string;
  lastUpdated?: string;
  gitCommitSha?: string;
  sha256?: string;
  isLocal?: boolean;
}

/** Result returned by {@link MarketplaceManager.verifyInstalled}. */
export interface VerifyInstalledResult {
  valid: boolean;
  verified: Array<{
    pluginId: string;
    scope: PluginScope;
    projectPath?: string;
    sha256: string;
  }>;
  failures: Array<{
    pluginId: string;
    scope: PluginScope;
    projectPath?: string;
    reason: string;
  }>;
}

/** Filters supported by {@link MarketplaceManager.searchCatalog}. */
export interface SearchCatalogFilters {
  category?: string;
  marketplace?: string;
  tag?: string;
}

/** Options for {@link MarketplaceManager.installPlugin}. */
export interface InstallPluginOptions {
  scope?: PluginScope;
  projectPath?: string;
  userConfigValues?: Record<string, string | number | boolean>;
  tokenVault?: TokenVault;
}

/** Options for {@link MarketplaceManager.removePlugin}. */
export interface RemovePluginOptions {
  scope?: PluginScope;
  projectPath?: string;
}

/** Options for constructing {@link MarketplaceManager}. */
export interface MarketplaceManagerOptions {
  homeDir?: string;
  stateDir?: string;
  workspaceDir?: string;
  pluginsDir?: string;
  policySettings?: OrgMarketplacePolicy;
  policySettingsPath?: string;
  fetcher?: MarketplaceFetcher;
  reconciler?: MarketplaceReconciler;
  env?: Record<string, string | undefined>;
  trustedOfficialOrigins?: Record<string, string[]>;
  tokenVault?: TokenVault;
  /** Optional live PluginHost auto-synced after `installPlugin()` / `removePlugin()`. */
  pluginHost?: PluginHost;
  /** Optional McpbLoader used when loading `.mcpb` bundles inside installed plugins. */
  mcpbLoader?: McpbLoader;
  /** Optional callback invoked after plugins are installed or removed. */
  onPluginsChanged?: () => Promise<void> | void;
}

export const INSTALL_DEEP_LINK_CATEGORIES = [
  "plugin",
  "skill",
  "mcp",
  "mcpb",
  "agent",
  "command",
  "bundle",
  "marketplace",
] as const;

export const InstallDeepLinkCategorySchema = z.enum(INSTALL_DEEP_LINK_CATEGORIES);
export type InstallDeepLinkCategory = z.infer<typeof InstallDeepLinkCategorySchema>;

const BaseInstallDeepLinkSchema = z
  .object({
    type: InstallDeepLinkCategorySchema,
    id: z.string().min(1),
    source: MarketplaceSourceSchema.optional(),
    scope: PluginScopeSchema.default("user"),
  })
  .superRefine((val, ctx) => {
    if (val.type === "marketplace") {
      const res = MarketplaceNameSchema.safeParse(val.id);
      if (!res.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["id"],
          message: res.error.issues[0]?.message ?? "Invalid marketplace name",
        });
      }
      if (!val.source) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["source"],
          message: "Marketplace install deep link requires a 'source' parameter",
        });
      }
    } else {
      const res = PluginIdSchema.safeParse(val.id);
      if (!res.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["id"],
          message: res.error.issues[0]?.message ?? `Invalid ${val.type} ID`,
        });
      }
    }
  });

/** Zod schema validating parsed `harness://install?...` deep links across all 6 categories (`kind` or `type`). */
export const InstallDeepLinkSchema = z.preprocess((raw) => {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj.type !== undefined && obj.kind !== undefined && obj.type !== obj.kind) {
      return { ...obj, type: "__conflicting__" };
    }
    if (obj.type === undefined && obj.kind !== undefined) {
      const { kind, ...rest } = obj;
      return { ...rest, type: kind };
    }
    if (obj.kind !== undefined) {
      const { kind: _kind, ...rest } = obj;
      return rest;
    }
  }
  return raw;
}, BaseInstallDeepLinkSchema);
export type InstallDeepLink = z.infer<typeof BaseInstallDeepLinkSchema>;

function parseSourceParam(rawSource: string): MarketplaceSource {
  const trimmed = rawSource.trim();
  if (trimmed.startsWith("{")) {
    return MarketplaceSourceSchema.parse(JSON.parse(trimmed) as unknown);
  }
  if (trimmed.startsWith("github:")) {
    return MarketplaceSourceSchema.parse({
      source: "github",
      repo: trimmed.slice("github:".length),
    });
  }
  if (trimmed.startsWith("npm:")) {
    return MarketplaceSourceSchema.parse({
      source: "npm",
      package: trimmed.slice("npm:".length),
    });
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    if (trimmed.endsWith(".git")) {
      return MarketplaceSourceSchema.parse({ source: "git", url: trimmed });
    }
    return MarketplaceSourceSchema.parse({ source: "url", url: trimmed });
  }
  if (trimmed.endsWith(".json")) {
    return MarketplaceSourceSchema.parse({ source: "file", path: trimmed });
  }
  if (trimmed.startsWith("./") || trimmed.startsWith("/") || trimmed.startsWith("..\\") || trimmed.startsWith("../")) {
    return MarketplaceSourceSchema.parse({ source: "directory", path: trimmed });
  }
  if (/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(trimmed)) {
    return MarketplaceSourceSchema.parse({ source: "github", repo: trimmed });
  }
  return MarketplaceSourceSchema.parse({ source: "directory", path: trimmed });
}

/**
 * Parses and Zod-validates a `harness://install?(kind|type)=...&id=...&source=...&scope=...` deep link URI.
 */
export function parseInstallDeepLink(uri: string): InstallDeepLink {
  if (!uri || typeof uri !== "string") {
    throw new Error("Invalid install deep link URI");
  }
  for (let i = 0; i < uri.length; i += 1) {
    if (uri.charCodeAt(i) < 32) {
      throw new Error("Install deep link URI must not contain control characters");
    }
  }
  if (uri.includes("..")) {
    throw new Error("Install deep link URI must not contain '..'");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(uri);
  } catch {
    throw new Error(`Invalid install deep link URI: '${uri}'`);
  }

  if (parsedUrl.protocol !== "harness:") {
    throw new Error(
      `Unsupported deep link protocol '${parsedUrl.protocol}'; expected 'harness:'`,
    );
  }

  const target = parsedUrl.hostname || parsedUrl.pathname.replace(/^\/+/, "");
  if (target !== "install") {
    throw new Error(
      `Unsupported deep link action '${target}'; expected 'install'`,
    );
  }

  const rawType = parsedUrl.searchParams.get("type");
  const rawKind = parsedUrl.searchParams.get("kind");
  if (rawType !== null && rawKind !== null && rawType !== rawKind) {
    throw new Error(
      `Conflicting deep link parameters: type='${rawType}' and kind='${rawKind}'`,
    );
  }
  const effectiveKind = rawType ?? rawKind;
  const rawId = parsedUrl.searchParams.get("id");
  const rawSource = parsedUrl.searchParams.get("source");
  const rawScope = parsedUrl.searchParams.get("scope") ?? undefined;

  return InstallDeepLinkSchema.parse({
    type: effectiveKind,
    id: rawId,
    source: rawSource ? parseSourceParam(rawSource) : undefined,
    scope: rawScope,
  });
}

function constantTimeHexEquals(a: string, b: string): boolean {
  const normA = a.trim().toLowerCase();
  const normB = b.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normA) || !/^[a-f0-9]{64}$/.test(normB)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(normA, "hex"), Buffer.from(normB, "hex"));
}

/**
 * High-level facade over {@link MarketplaceReconciler} and scoped settings files
 * (`~/.harness/settings.json`, `<workspace>/.harness/settings.json`,
 * `<workspace>/.harness/settings.local.json`, and optional org policy settings).
 */
export class MarketplaceManager {
  readonly stateDir: string;
  readonly workspaceDir: string;
  readonly pluginsDir: string;
  readonly reconciler: MarketplaceReconciler;
  private readonly policySettings?: OrgMarketplacePolicy;
  private readonly policySettingsPath?: string;
  private readonly env: Record<string, string | undefined>;
  private readonly trustedOfficialOrigins?: Record<string, string[]>;
  private readonly defaultTokenVault?: TokenVault;
  private readonly pluginHost?: PluginHost;
  private readonly mcpbLoader?: McpbLoader;
  private readonly onPluginsChanged?: () => Promise<void> | void;

  constructor(options: MarketplaceManagerOptions = {}) {
    const home = options.homeDir ?? homedir();
    this.stateDir = resolve(options.stateDir ?? join(home, ".harness"));
    this.workspaceDir = resolve(options.workspaceDir ?? process.cwd());
    this.pluginsDir = resolve(
      options.pluginsDir ?? join(this.stateDir, "plugins"),
    );
    this.policySettings = options.policySettings;
    this.policySettingsPath = options.policySettingsPath;
    this.env = options.env ?? process.env;
    this.trustedOfficialOrigins = options.trustedOfficialOrigins;
    this.defaultTokenVault = options.tokenVault;
    this.pluginHost = options.pluginHost;
    this.mcpbLoader = options.mcpbLoader;
    this.onPluginsChanged = options.onPluginsChanged;
    this.reconciler =
      options.reconciler ??
      new MarketplaceReconciler({
        pluginsDir: this.pluginsDir,
        fetcher: options.fetcher,
      });
  }

  /** Parses a `harness://install?...` deep link URI. */
  parseInstallDeepLink(uri: string): InstallDeepLink {
    return parseInstallDeepLink(uri);
  }

  /** Returns the effective merged organization marketplace policy, if any. */
  getPolicy(): OrgMarketplacePolicy | undefined {
    return this.getEffectivePolicy();
  }

  /** Returns custom trusted official marketplace origin overrides, if configured. */
  getTrustedOfficialOrigins(): Record<string, string[]> | undefined {
    return this.trustedOfficialOrigins;
  }

  /** Returns the configured TokenVault instance, if any. */
  getTokenVault(): TokenVault | undefined {
    return this.defaultTokenVault;
  }

  /** Reads persisted non-sensitive `pluginUserConfig` values for a plugin across scopes. */
  getPluginUserConfig(
    pluginId: string,
    scope?: PluginScope,
    projectPath?: string,
  ): Record<string, string | number | boolean> | undefined {
    const merged: Record<string, string | number | boolean> = {};
    const targetProject = findCanonicalGitRoot(projectPath ?? this.workspaceDir);
    const paths: string[] = [];
    if (!scope || scope === "user") {
      paths.push(this.getSettingsPath("user"));
    }
    if (!scope || scope === "project") {
      paths.push(this.getSettingsPath("project", targetProject));
    }
    if (!scope || scope === "local") {
      paths.push(this.getSettingsPath("local", targetProject));
    }
    for (const filePath of paths) {
      const settings = this.readSettingsFile(filePath);
      const entry = settings.pluginUserConfig?.[pluginId];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        Object.assign(merged, entry);
      }
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  private getEffectivePolicy(): OrgMarketplacePolicy | undefined {
    if (this.policySettingsPath && existsSync(this.policySettingsPath)) {
      const filePolicy = OrgMarketplacePolicySchema.parse(
        JSON.parse(readFileSync(this.policySettingsPath, "utf8")) as unknown,
      );
      if (!this.policySettings) {
        return filePolicy;
      }
      return {
        strictKnownMarketplaces:
          this.policySettings.strictKnownMarketplaces ??
          filePolicy.strictKnownMarketplaces,
        blockedMarketplaces: [
          ...(filePolicy.blockedMarketplaces ?? []),
          ...(this.policySettings.blockedMarketplaces ?? []),
        ],
        enabledPlugins: {
          ...filePolicy.enabledPlugins,
          ...this.policySettings.enabledPlugins,
        },
        allowOfficialAliases:
          this.policySettings.allowOfficialAliases ??
          filePolicy.allowOfficialAliases,
      };
    }
    return this.policySettings;
  }

  private getSettingsPath(scope: PluginScope, projectPath?: string): string {
    if (scope === "user") {
      return join(this.stateDir, "settings.json");
    }
    if (scope === "managed") {
      if (this.policySettingsPath) {
        return this.policySettingsPath;
      }
      throw new Error("Managed scope settings cannot be mutated locally");
    }
    const canonicalProject = findCanonicalGitRoot(projectPath ?? this.workspaceDir);
    return scope === "project"
      ? join(canonicalProject, ".harness", "settings.json")
      : join(canonicalProject, ".harness", "settings.local.json");
  }

  private readSettingsFile(filePath: string): MarketplaceSettingsFile {
    if (!existsSync(filePath)) {
      return {};
    }
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    return raw as MarketplaceSettingsFile;
  }

  private writeSettingsFile(
    filePath: string,
    data: MarketplaceSettingsFile,
  ): void {
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  }

  private collectIntent(
    extraScope?: { scope: PluginScope; projectPath?: string },
  ): {
    extraKnownMarketplaces: Record<string, MarketplaceSource>;
    scopedPlugins: ScopedEnabledPlugins[];
    policy?: OrgMarketplacePolicy;
  } {
    const canonicalWs = findCanonicalGitRoot(this.workspaceDir);
    const userSettings = this.readSettingsFile(this.getSettingsPath("user"));
    const projectSettings = this.readSettingsFile(
      this.getSettingsPath("project", canonicalWs),
    );
    const localSettings = this.readSettingsFile(
      this.getSettingsPath("local", canonicalWs),
    );

    const extraKnownMarketplaces: Record<string, MarketplaceSource> = {
      ...(userSettings.extraKnownMarketplaces ?? {}),
      ...(projectSettings.extraKnownMarketplaces ?? {}),
      ...(localSettings.extraKnownMarketplaces ?? {}),
    };

    const scopedPlugins: ScopedEnabledPlugins[] = [];
    if (userSettings.enabledPlugins) {
      scopedPlugins.push({
        scope: "user",
        enabledPlugins: userSettings.enabledPlugins,
      });
    }
    if (projectSettings.enabledPlugins) {
      scopedPlugins.push({
        scope: "project",
        projectPath: canonicalWs,
        enabledPlugins: projectSettings.enabledPlugins,
      });
    }
    if (localSettings.enabledPlugins) {
      scopedPlugins.push({
        scope: "local",
        projectPath: canonicalWs,
        enabledPlugins: localSettings.enabledPlugins,
      });
    }

    if (
      extraScope &&
      (extraScope.scope === "project" || extraScope.scope === "local") &&
      extraScope.projectPath
    ) {
      const targetCanonical = findCanonicalGitRoot(extraScope.projectPath);
      if (targetCanonical !== canonicalWs) {
        const targetSettings = this.readSettingsFile(
          this.getSettingsPath(extraScope.scope, targetCanonical),
        );
        if (targetSettings.extraKnownMarketplaces) {
          Object.assign(
            extraKnownMarketplaces,
            targetSettings.extraKnownMarketplaces,
          );
        }
        scopedPlugins.push({
          scope: extraScope.scope,
          projectPath: targetCanonical,
          enabledPlugins: targetSettings.enabledPlugins ?? {},
        });
      }
    }

    return {
      extraKnownMarketplaces,
      scopedPlugins,
      policy: this.getEffectivePolicy(),
    };
  }

  /** Registers a marketplace in the requested scope settings and reconciles it to disk. */
  async addMarketplace(
    name: string,
    source: MarketplaceSource,
    scope: PluginScope = "user",
  ): Promise<ReconcileReport> {
    assertNotSubprocessMutation(this.env);

    const validName = MarketplaceNameSchema.parse(name);
    const validSource = MarketplaceSourceSchema.parse(source);
    const policy = this.getEffectivePolicy();

    const blockedName = isBlockedOfficialName(validName);
    if (blockedName.blocked) {
      throw new Error(
        blockedName.reason ??
          `Marketplace name '${validName}' is blocked by anti-impersonation policy`,
      );
    }

    const originCheck = validateOfficialNameSource(
      validName,
      validSource,
      this.trustedOfficialOrigins,
    );
    if (!originCheck.valid) {
      throw new Error(
        originCheck.reason ??
          `Official marketplace '${validName}' source failed verification`,
      );
    }

    const policyCheck = isSourceAllowedByPolicy(validName, validSource, policy);
    if (!policyCheck.allowed) {
      throw new Error(
        policyCheck.reason ??
          `Marketplace '${validName}' is blocked by organization policy`,
      );
    }

    const settingsPath = this.getSettingsPath(scope, this.workspaceDir);
    const previous = this.readSettingsFile(settingsPath);
    const previousMarketplaces = previous.extraKnownMarketplaces
      ? { ...previous.extraKnownMarketplaces }
      : undefined;

    const updated: MarketplaceSettingsFile = {
      ...previous,
      extraKnownMarketplaces: {
        ...(previous.extraKnownMarketplaces ?? {}),
        [validName]: validSource,
      },
    };
    this.writeSettingsFile(settingsPath, updated);

    const intent = this.collectIntent({ scope, projectPath: this.workspaceDir });
    const report = await this.reconciler.reconcile({
      ...intent,
      forceUpdate: true,
      refreshNames: [validName],
      trustedOfficialOrigins: this.trustedOfficialOrigins,
    });

    const err = report.errors.find((e) => e.target === validName);
    const blocked = report.blocked.find(
      (b) => b.kind === "marketplace" && b.target === validName,
    );
    if (err || blocked) {
      // Roll back settings mutation on fetch/policy failure
      const rollback: MarketplaceSettingsFile = { ...previous };
      if (previousMarketplaces !== undefined) {
        rollback.extraKnownMarketplaces = previousMarketplaces;
      } else {
        delete rollback.extraKnownMarketplaces;
      }
      this.writeSettingsFile(settingsPath, rollback);
      throw new Error(
        blocked?.reason ?? err?.error ?? `Failed to add marketplace '${validName}'`,
      );
    }

    return report;
  }

  /** Removes a marketplace from the requested scope settings and reconciles state. */
  async removeMarketplace(
    name: string,
    scope: PluginScope = "user",
  ): Promise<ReconcileReport> {
    assertNotSubprocessMutation(this.env);

    const validName = MarketplaceNameSchema.parse(name);
    const settingsPath = this.getSettingsPath(scope, this.workspaceDir);
    const current = this.readSettingsFile(settingsPath);
    const nextMarketplaces = { ...(current.extraKnownMarketplaces ?? {}) };
    delete nextMarketplaces[validName];

    const nextEnabled: Record<string, boolean> = {};
    for (const [pluginId, enabled] of Object.entries(
      current.enabledPlugins ?? {},
    )) {
      if (!pluginId.endsWith(`@${validName}`)) {
        nextEnabled[pluginId] = enabled;
      }
    }

    const updated: MarketplaceSettingsFile = {
      ...current,
      extraKnownMarketplaces: nextMarketplaces,
      enabledPlugins: nextEnabled,
    };
    this.writeSettingsFile(settingsPath, updated);

    const intent = this.collectIntent({ scope, projectPath: this.workspaceDir });
    return this.reconciler.reconcile({
      ...intent,
      trustedOfficialOrigins: this.trustedOfficialOrigins,
    });
  }

  /** Lists all known marketplaces and their cached plugin counts. */
  async listMarketplaces(): Promise<MarketplaceSummary[]> {
    const known = this.reconciler.readKnownMarketplaces();
    const summaries: MarketplaceSummary[] = [];

    for (const [name, record] of Object.entries(known)) {
      let pluginCount = 0;
      try {
        const manifest = this.loadCatalogForRecord(name, record);
        pluginCount = manifest?.plugins.length ?? 0;
      } catch {
        pluginCount = 0;
      }
      summaries.push({
        name,
        source: record.source,
        installLocation: record.installLocation,
        lastUpdated: record.lastUpdated,
        autoUpdate: record.autoUpdate,
        pluginCount,
      });
    }

    return summaries.sort((a, b) => a.name.localeCompare(b.name));
  }

  private loadCatalogForRecord(
    name: string,
    record: ReturnType<MarketplaceReconciler["readKnownMarketplaces"]>[string],
  ): PluginMarketplace | null {
    if (record.source.source === "settings") {
      return {
        name: record.source.name ?? name,
        plugins: record.source.plugins ?? [],
      };
    }
    if (record.source.source === "file") {
      const filePath = resolve(record.source.path);
      if (existsSync(filePath)) {
        return loadMarketplaceManifestFromDir(filePath);
      }
    }
    const subPath =
      record.source.source === "github" || record.source.source === "git"
        ? record.source.path
        : undefined;
    return loadMarketplaceManifestFromDir(record.installLocation, subPath);
  }

  /** Searches known marketplace catalogs by substring query and optional filters. */
  async searchCatalog(
    query?: string,
    filters?: SearchCatalogFilters,
  ): Promise<CatalogSearchResult[]> {
    const known = this.reconciler.readKnownMarketplaces();
    const installedFile = this.reconciler.readInstalledPlugins();
    const policy = this.getEffectivePolicy();
    const q = query?.trim().toLowerCase() ?? "";
    const results: CatalogSearchResult[] = [];

    for (const [marketplaceName, record] of Object.entries(known)) {
      if (filters?.marketplace && filters.marketplace !== marketplaceName) {
        continue;
      }
      let catalog: PluginMarketplace | null = null;
      try {
        catalog = this.loadCatalogForRecord(marketplaceName, record);
      } catch {
        catalog = null;
      }
      if (!catalog) continue;

      for (const entry of catalog.plugins) {
        if (
          filters?.category &&
          entry.category?.toLowerCase() !== filters.category.toLowerCase()
        ) {
          continue;
        }
        if (filters?.tag) {
          const tagLower = filters.tag.toLowerCase();
          const hasTag =
            entry.tags?.some((t) => t.toLowerCase() === tagLower) ||
            entry.keywords?.some((k) => k.toLowerCase() === tagLower);
          if (!hasTag) continue;
        }

        const pluginId = `${entry.name}@${marketplaceName}`;
        if (q) {
          const haystack = [
            pluginId,
            entry.name,
            entry.description ?? "",
            entry.category ?? "",
            ...(entry.tags ?? []),
            ...(entry.keywords ?? []),
          ]
            .join(" ")
            .toLowerCase();
          if (!haystack.includes(q)) {
            continue;
          }
        }

        results.push({
          pluginId,
          marketplace: marketplaceName,
          entry,
          installed: (installedFile.plugins[pluginId]?.length ?? 0) > 0,
          blocked: isPluginBlockedByPolicy(pluginId, policy),
        });
      }
    }

    return results.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  /** Installs and enables a plugin in the specified scope, validating userConfig and storing secrets in TokenVault. */
  async installPlugin(
    pluginId: string,
    opts: InstallPluginOptions = {},
  ): Promise<ReconcileReport> {
    assertNotSubprocessMutation(this.env);

    const validId = PluginIdSchema.parse(pluginId);
    const policy = this.getEffectivePolicy();
    if (isPluginBlockedByPolicy(validId, policy)) {
      throw new Error(
        `Plugin '${validId}' is blocked by organization policy (enabledPlugins)`,
      );
    }

    const scope: PluginScope = opts.scope ?? "user";
    const projectPath = opts.projectPath ?? this.workspaceDir;
    const settingsPath = this.getSettingsPath(scope, projectPath);
    const previous = this.readSettingsFile(settingsPath);
    const previousEnabled = previous.enabledPlugins
      ? { ...previous.enabledPlugins }
      : undefined;

    this.writeSettingsFile(settingsPath, {
      ...previous,
      enabledPlugins: {
        ...(previous.enabledPlugins ?? {}),
        [validId]: true,
      },
    });

    const intent = this.collectIntent({ scope, projectPath });
    const report = await this.reconciler.reconcile({
      ...intent,
      trustedOfficialOrigins: this.trustedOfficialOrigins,
    });

    const installedEntry = report.installed.find(
      (i) => i.pluginId === validId && i.scope === scope,
    );
    if (!installedEntry) {
      const rollback: MarketplaceSettingsFile = { ...previous };
      if (previousEnabled !== undefined) {
        rollback.enabledPlugins = previousEnabled;
      } else {
        delete rollback.enabledPlugins;
      }
      this.writeSettingsFile(settingsPath, rollback);

      const blocked = report.blocked.find((b) => b.target === validId);
      const demoted = report.demoted.find((d) => d.pluginId === validId);
      const err = report.errors.find((e) => e.target === validId);
      throw new Error(
        blocked?.reason ??
          demoted?.reason ??
          err?.error ??
          `Failed to install plugin '${validId}'`,
      );
    }

    if (opts.userConfigValues) {
      const manifest = loadPluginManifestFromDir(installedEntry.installPath);
      const userConfigSchema = manifest?.userConfig;
      const nonSensitive: Record<string, string | number | boolean> = {};
      const vault = opts.tokenVault ?? this.defaultTokenVault;

      if (userConfigSchema) {
        for (const [key, option] of Object.entries(userConfigSchema)) {
          const val = opts.userConfigValues[key];
          if (val === undefined) {
            if (option.required && option.default === undefined) {
              throw new Error(
                `Missing required userConfig field '${key}' for '${validId}'`,
              );
            }
            continue;
          }

          if (
            (option.type === "string" ||
              option.type === "file" ||
              option.type === "directory") &&
            typeof val !== "string"
          ) {
            throw new Error(
              `Invalid userConfig '${key}' for '${validId}': expected string`,
            );
          }
          if (option.type === "number" && typeof val !== "number") {
            throw new Error(
              `Invalid userConfig '${key}' for '${validId}': expected number`,
            );
          }
          if (option.type === "boolean" && typeof val !== "boolean") {
            throw new Error(
              `Invalid userConfig '${key}' for '${validId}': expected boolean`,
            );
          }
          if (option.enum && !option.enum.includes(val as string | number)) {
            throw new Error(
              `Invalid userConfig '${key}' for '${validId}': expected one of ${option.enum.join(", ")}`,
            );
          }
          if (option.pattern && typeof val === "string") {
            const re = new RegExp(option.pattern);
            if (!re.test(val)) {
              throw new Error(
                `Invalid userConfig '${key}' for '${validId}': failed pattern '${option.pattern}'`,
              );
            }
          }

          if (option.sensitive) {
            if (vault) {
              vault.storeToken({
                connectorId: `plugin:${validId}`,
                userId: key,
                accessToken: String(val),
              });
            }
          } else {
            nonSensitive[key] = val;
          }
        }
      } else {
        Object.assign(nonSensitive, opts.userConfigValues);
      }

      if (Object.keys(nonSensitive).length > 0) {
        const latestSettings = this.readSettingsFile(settingsPath);
        this.writeSettingsFile(settingsPath, {
          ...latestSettings,
          pluginUserConfig: {
            ...(latestSettings.pluginUserConfig ?? {}),
            [validId]: nonSensitive,
          },
        });
      }
    }

    if (this.pluginHost) {
      await loadInstalledPlugins({
        pluginHost: this.pluginHost,
        marketplaceManager: this,
        mcpbLoader: this.mcpbLoader,
        trustPolicy: this.getEffectivePolicy(),
        scope,
        ...(scope !== "user" ? { projectPath } : {}),
      });
    }
    if (this.onPluginsChanged) {
      await this.onPluginsChanged();
    }

    return report;
  }

  /** Removes/disables a plugin in the specified scope and reconciles state. */
  async removePlugin(
    pluginId: string,
    opts: RemovePluginOptions = {},
  ): Promise<ReconcileReport> {
    assertNotSubprocessMutation(this.env);

    const validId = PluginIdSchema.parse(pluginId);
    const scope: PluginScope = opts.scope ?? "user";
    const projectPath = opts.projectPath ?? this.workspaceDir;
    const settingsPath = this.getSettingsPath(scope, projectPath);
    const current = this.readSettingsFile(settingsPath);
    const nextEnabled = { ...(current.enabledPlugins ?? {}) };
    delete nextEnabled[validId];

    const nextUserConfig = current.pluginUserConfig
      ? { ...current.pluginUserConfig }
      : undefined;
    if (nextUserConfig) {
      delete nextUserConfig[validId];
    }

    this.writeSettingsFile(settingsPath, {
      ...current,
      enabledPlugins: nextEnabled,
      ...(nextUserConfig ? { pluginUserConfig: nextUserConfig } : {}),
    });

    const intent = this.collectIntent({ scope, projectPath });
    const report = await this.reconciler.reconcile({
      ...intent,
      trustedOfficialOrigins: this.trustedOfficialOrigins,
    });
    if (this.pluginHost) {
      this.pluginHost.prunePluginBundle(validId);
    }
    if (this.onPluginsChanged) {
      await this.onPluginsChanged();
    }
    return report;
  }

  /** Lists installed plugins from `installed_plugins.json` V2 with optional scope/project filter. */
  async listInstalled(filter?: {
    scope?: PluginScope;
    projectPath?: string;
  }): Promise<InstalledPluginSummary[]> {
    const installed = this.reconciler.readInstalledPlugins();
    const canonicalFilterPath = filter?.projectPath
      ? findCanonicalGitRoot(filter.projectPath)
      : undefined;
    const list: InstalledPluginSummary[] = [];

    for (const [pluginId, entries] of Object.entries(installed.plugins)) {
      for (const entry of entries) {
        if (filter?.scope && entry.scope !== filter.scope) {
          continue;
        }
        if (
          canonicalFilterPath &&
          entry.projectPath !== canonicalFilterPath
        ) {
          continue;
        }
        list.push({
          pluginId,
          ...entry,
        });
      }
    }

    return list.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  /** Refreshes one or all registered marketplaces and reconciles installed plugins. */
  async updateMarketplaces(name?: string): Promise<ReconcileReport> {
    assertNotSubprocessMutation(this.env);

    if (name !== undefined) {
      MarketplaceNameSchema.parse(name);
    }

    const intent = this.collectIntent();
    return this.reconciler.reconcile({
      ...intent,
      forceUpdate: name === undefined,
      refreshNames: name ? [name] : undefined,
      trustedOfficialOrigins: this.trustedOfficialOrigins,
    });
  }

  /** Re-hashes cached plugin artifacts and verifies SHA-256 and organization policy compliance. */
  async verifyInstalled(): Promise<VerifyInstalledResult> {
    const installed = this.reconciler.readInstalledPlugins();
    const known = this.reconciler.readKnownMarketplaces();
    const policy = this.getEffectivePolicy();

    const verified: VerifyInstalledResult["verified"] = [];
    const failures: VerifyInstalledResult["failures"] = [];

    for (const [pluginId, entries] of Object.entries(installed.plugins)) {
      const mktName = pluginId.slice(pluginId.lastIndexOf("@") + 1);
      const mktRecord = known[mktName];

      for (const entry of entries) {
        if (isPluginBlockedByPolicy(pluginId, policy)) {
          failures.push({
            pluginId,
            scope: entry.scope,
            projectPath: entry.projectPath,
            reason: `Plugin '${pluginId}' is blocked by organization policy`,
          });
          continue;
        }

        if (mktRecord) {
          const blockedName = isBlockedOfficialName(mktName);
          if (blockedName.blocked) {
            failures.push({
              pluginId,
              scope: entry.scope,
              projectPath: entry.projectPath,
              reason:
                blockedName.reason ??
                `Marketplace '${mktName}' is blocked by anti-impersonation policy`,
            });
            continue;
          }
          const originCheck = validateOfficialNameSource(
            mktName,
            mktRecord.source,
            this.trustedOfficialOrigins,
          );
          if (!originCheck.valid) {
            failures.push({
              pluginId,
              scope: entry.scope,
              projectPath: entry.projectPath,
              reason:
                originCheck.reason ??
                `Marketplace '${mktName}' origin is invalid`,
            });
            continue;
          }
          const policyCheck = isSourceAllowedByPolicy(
            mktName,
            mktRecord.source,
            policy,
          );
          if (!policyCheck.allowed) {
            failures.push({
              pluginId,
              scope: entry.scope,
              projectPath: entry.projectPath,
              reason:
                policyCheck.reason ??
                `Marketplace '${mktName}' is blocked by policy`,
            });
            continue;
          }
        }

        if (!existsSync(entry.installPath) || !statSync(entry.installPath).isDirectory()) {
          failures.push({
            pluginId,
            scope: entry.scope,
            projectPath: entry.projectPath,
            reason: `Cached install path does not exist: ${entry.installPath}`,
          });
          continue;
        }

        const actualSha256 = computeDirectorySha256(entry.installPath);
        if (
          entry.sha256 &&
          !constantTimeHexEquals(actualSha256, entry.sha256)
        ) {
          failures.push({
            pluginId,
            scope: entry.scope,
            projectPath: entry.projectPath,
            reason: `SHA-256 mismatch at '${entry.installPath}': expected ${entry.sha256}, got ${actualSha256}`,
          });
          continue;
        }

        verified.push({
          pluginId,
          scope: entry.scope,
          projectPath: entry.projectPath,
          sha256: actualSha256,
        });
      }
    }

    return {
      valid: failures.length === 0,
      verified,
      failures,
    };
  }
}
