import { z } from "zod";

const SLUG_REGEX = /^[a-z0-9][a-z0-9._-]*$/;
const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9._-]*@[a-z0-9][a-z0-9._-]*$/;
const GITHUB_REPO_REGEX = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/;
const SHA256_HEX_REGEX = /^[a-fA-F0-9]{64}$/;
const GIT_SHA_REGEX = /^[a-fA-F0-9]{7,64}$/;

/** Validated lowercase ASCII slug for a marketplace or plugin name. */
export const MarketplaceNameSchema = z
  .string()
  .min(1, "Name must not be empty")
  .max(128, "Name must not exceed 128 characters")
  .regex(
    SLUG_REGEX,
    "Name must be lowercase ASCII alphanumeric with '.', '_', or '-' and start with [a-z0-9]",
  )
  .refine((value) => !value.includes(".."), "Name must not contain '..'");
export type MarketplaceName = z.infer<typeof MarketplaceNameSchema>;

/** Validated `<plugin>@<marketplace>` composite identifier. */
export const PluginIdSchema = z
  .string()
  .min(3, "Plugin ID must be in <plugin>@<marketplace> format")
  .max(257, "Plugin ID must not exceed 257 characters")
  .regex(
    PLUGIN_ID_REGEX,
    "Plugin ID must match <plugin>@<marketplace> using lowercase ASCII slugs",
  )
  .refine((value) => !value.includes(".."), "Plugin ID must not contain '..'");
export type PluginId = z.infer<typeof PluginIdSchema>;

/** Validated semantic version, range, or git ref / commit SHA without whitespace or traversal. */
export const SemverOrRefSchema = z
  .string()
  .min(1, "Version or ref must not be empty")
  .max(256, "Version or ref must not exceed 256 characters")
  .refine(
    (value) =>
      value.trim() === value &&
      !/[\s\x00-\x1f]/.test(value) &&
      !value.includes(".."),
    "Version or ref must not contain whitespace, control characters, or '..'",
  );
export type SemverOrRef = z.infer<typeof SemverOrRefSchema>;

const AuthorObjectSchema = z.object({
  name: z.string().min(1),
  email: z.string().email().optional(),
  url: z.string().url().optional(),
});

const RelativePluginPathSchema = z
  .string()
  .min(3, "Relative plugin path must start with './'")
  .refine(
    (value) =>
      value.startsWith("./") &&
      !value.includes("..") &&
      !value.includes("\\") &&
      !/[\x00-\x1f]/.test(value),
    "Relative plugin source must start with './' and must not contain '..', '\\\\', or control characters",
  );

const DiscriminatedPluginSourceSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("npm"),
    package: z.string().min(1),
    version: SemverOrRefSchema.optional(),
    registry: z.string().url().optional(),
  }),
  z.object({
    source: z.literal("pip"),
    package: z.string().min(1),
    version: SemverOrRefSchema.optional(),
    indexUrl: z.string().url().optional(),
  }),
  z.object({
    source: z.literal("url"),
    url: z.string().url(),
    sha256: z.string().regex(SHA256_HEX_REGEX, "Expected 64-char SHA-256 hex digest").optional(),
  }),
  z.object({
    source: z.literal("github"),
    repo: z.string().regex(GITHUB_REPO_REGEX, "Expected GitHub 'owner/repo'"),
    ref: SemverOrRefSchema.optional(),
    sha: z.string().regex(GIT_SHA_REGEX, "Expected git commit SHA").optional(),
    path: z.string().min(1).optional(),
  }),
  z.object({
    source: z.literal("git-subdir"),
    url: z.string().min(1),
    path: z.string().min(1),
    ref: SemverOrRefSchema.optional(),
    sha: z.string().regex(GIT_SHA_REGEX, "Expected git commit SHA").optional(),
  }),
]);

/** 6-variant plugin source locator (relative `./` path or discriminated npm/pip/url/github/git-subdir). */
export const PluginSourceSchema = z.union([
  RelativePluginPathSchema,
  DiscriminatedPluginSourceSchema,
]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;

const PluginDependencyItemSchema = z.union([
  PluginIdSchema,
  z.object({
    plugin: PluginIdSchema,
    version: SemverOrRefSchema.optional(),
    optional: z.boolean().optional(),
  }),
]);

/** Entry describing a single plugin inside a marketplace catalog. */
export const PluginMarketplaceEntrySchema = z.object({
  name: MarketplaceNameSchema,
  source: PluginSourceSchema,
  description: z.string().optional(),
  version: SemverOrRefSchema.optional(),
  author: z.union([z.string().min(1), AuthorObjectSchema]).optional(),
  homepage: z.string().url().optional(),
  repository: z.string().min(1).optional(),
  license: z.string().min(1).optional(),
  keywords: z.array(z.string().min(1)).optional(),
  category: z.string().min(1).optional(),
  tags: z.array(z.string().min(1)).optional(),
  strict: z.boolean().optional(),
  sha256: z.string().regex(SHA256_HEX_REGEX, "Expected 64-char SHA-256 hex digest").optional(),
  dependencies: z
    .union([
      z.array(PluginDependencyItemSchema),
      z.record(PluginIdSchema, SemverOrRefSchema),
    ])
    .optional(),
});
export type PluginMarketplaceEntry = z.infer<typeof PluginMarketplaceEntrySchema>;

/** Marketplace catalog (`marketplace.json`) schema. Strips unknown top-level keys. */
export const PluginMarketplaceSchema = z.object({
  name: MarketplaceNameSchema,
  owner: AuthorObjectSchema.optional(),
  metadata: z
    .object({
      description: z.string().optional(),
      version: SemverOrRefSchema.optional(),
      pluginRoot: z.string().min(1).optional(),
    })
    .optional(),
  allowCrossMarketplaceDependenciesOn: z.array(MarketplaceNameSchema).optional(),
  plugins: z.array(PluginMarketplaceEntrySchema),
});
export type PluginMarketplace = z.infer<typeof PluginMarketplaceSchema>;

/**
 * 9-variant discriminated marketplace source:
 * 7 concrete catalog sources (`url`, `github`, `git`, `npm`, `file`, `directory`, `settings`)
 * plus 2 policy-only matcher sources (`hostPattern`, `pathPattern`).
 */
export const MarketplaceSourceSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("url"),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    source: z.literal("github"),
    repo: z.string().regex(GITHUB_REPO_REGEX, "Expected GitHub 'owner/repo'"),
    ref: SemverOrRefSchema.optional(),
    path: z.string().min(1).optional(),
  }),
  z.object({
    source: z.literal("git"),
    url: z.string().min(1),
    ref: SemverOrRefSchema.optional(),
    path: z.string().min(1).optional(),
  }),
  z.object({
    source: z.literal("npm"),
    package: z.string().min(1),
    version: SemverOrRefSchema.optional(),
    registry: z.string().url().optional(),
  }),
  z.object({
    source: z.literal("file"),
    path: z.string().min(1),
  }),
  z.object({
    source: z.literal("directory"),
    path: z.string().min(1),
  }),
  z.object({
    source: z.literal("settings"),
    name: MarketplaceNameSchema.optional(),
    plugins: z.array(PluginMarketplaceEntrySchema).optional(),
  }),
  z.object({
    source: z.literal("hostPattern"),
    hostPattern: z.string().min(1),
  }),
  z.object({
    source: z.literal("pathPattern"),
    pathPattern: z.string().min(1),
  }),
]);
export type MarketplaceSource = z.infer<typeof MarketplaceSourceSchema>;

/** Strict user-configurable option schema (used in plugin manifests and channels). */
export const UserConfigOptionSchema = z
  .object({
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    type: z.enum(["string", "number", "boolean", "directory", "file"]).optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    required: z.boolean().optional(),
    sensitive: z.boolean().optional(),
    enum: z.array(z.union([z.string(), z.number()])).optional(),
    pattern: z.string().optional(),
  })
  .strict();
export type UserConfigOption = z.infer<typeof UserConfigOptionSchema>;

/** Optional OAuth configuration for remote MCP servers. */
export const McpOAuthConfigSchema = z.object({
  clientId: z.string().min(1).optional(),
  authorizationUrl: z.string().url().optional(),
  tokenUrl: z.string().url().optional(),
  scopes: z.array(z.string().min(1)).optional(),
  callbackPort: z.number().int().min(1).max(65535).optional(),
  usePkce: z.boolean().optional(),
});
export type McpOAuthConfig = z.infer<typeof McpOAuthConfigSchema>;

const McpStdioServerEntrySchema = z.object({
  type: z.literal("stdio").optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().min(1).optional(),
  connectorId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  requestTimeoutMs: z.number().int().positive().optional(),
});

const McpRemoteServerEntrySchema = z.object({
  type: z.enum(["http", "sse", "ws"]),
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: McpOAuthConfigSchema.optional(),
  connectorId: z.string().min(1).optional(),
  userId: z.string().min(1).optional(),
  requestTimeoutMs: z.number().int().positive().optional(),
});

function isBundleExtension(location: string): boolean {
  const lower = location.split("?")[0]?.split("#")[0]?.toLowerCase() ?? "";
  return lower.endsWith(".mcpb") || lower.endsWith(".dxt");
}

const McpBundleServerEntrySchema = z
  .object({
    type: z.literal("bundle"),
    path: z
      .string()
      .min(1)
      .refine(isBundleExtension, "Bundle path must end with .mcpb or .dxt")
      .optional(),
    url: z
      .string()
      .url()
      .refine(isBundleExtension, "Bundle URL must end with .mcpb or .dxt")
      .optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .refine(
    (value) => Boolean(value.path || value.url),
    "Bundle MCP entry requires either 'path' or 'url'",
  );

/** MCP server entry declared by a plugin (`stdio`, `http`/`sse`/`ws`, or `.mcpb`/`.dxt` `bundle`). */
export const McpServerEntrySchema = z.union([
  McpStdioServerEntrySchema,
  McpRemoteServerEntrySchema,
  McpBundleServerEntrySchema,
]);
export type McpServerEntry = z.infer<typeof McpServerEntrySchema>;

/** Strict LSP server configuration declared by a plugin. */
export const LspServerConfigSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    extensionToLanguage: z.record(z.string().min(1), z.string().min(1)),
    transport: z.enum(["stdio", "socket"]).optional(),
    env: z.record(z.string(), z.string()).optional(),
    initializationOptions: z.record(z.string(), z.unknown()).optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    workspaceFolder: z.string().min(1).optional(),
    startupTimeout: z.number().int().positive().optional(),
    shutdownTimeout: z.number().int().positive().optional(),
    restartOnCrash: z.boolean().optional(),
    maxRestarts: z.number().int().nonnegative().optional(),
  })
  .strict();
export type LspServerConfig = z.infer<typeof LspServerConfigSchema>;

/** Strict channel declaration inside a plugin manifest. */
export const ChannelDeclarationSchema = z
  .object({
    server: z.string().min(1),
    displayName: z.string().min(1).optional(),
    description: z.string().optional(),
    userConfig: z.record(z.string().min(1), UserConfigOptionSchema).optional(),
    capabilities: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type ChannelDeclaration = z.infer<typeof ChannelDeclarationSchema>;

/** Sidecar daemon declaration inside a plugin manifest. */
export const SidecarConfigSchema = z
  .object({
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    healthcheckUrl: z.string().url().optional(),
  })
  .strict();
export type SidecarConfig = z.infer<typeof SidecarConfigSchema>;

/** Strict allowlisted settings block permitted inside `plugin.json`. */
export const PluginSettingsSchema = z
  .object({
    agent: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    effort: z.enum(["low", "medium", "high", "max"]).optional(),
    outputStyle: z.string().min(1).optional(),
    subagentType: z.string().min(1).optional(),
  })
  .strict();
export type PluginSettings = z.infer<typeof PluginSettingsSchema>;

const PathOrPathsSchema = z.union([z.string().min(1), z.array(z.string().min(1))]);

/** Atomic bundle manifest (`plugin.json`) schema. Top-level unknown keys strip; security-sensitive blocks are `.strict()`. */
export const PluginManifestSchema = z.object({
  name: MarketplaceNameSchema,
  version: SemverOrRefSchema.optional(),
  description: z.string().optional(),
  author: z.union([z.string().min(1), AuthorObjectSchema]).optional(),
  homepage: z.string().url().optional(),
  repository: z.string().min(1).optional(),
  license: z.string().min(1).optional(),
  keywords: z.array(z.string().min(1)).optional(),
  commands: PathOrPathsSchema.optional(),
  agents: PathOrPathsSchema.optional(),
  skills: PathOrPathsSchema.optional(),
  rules: PathOrPathsSchema.optional(),
  hooks: z.union([PathOrPathsSchema, z.record(z.string(), z.unknown())]).optional(),
  outputStyles: PathOrPathsSchema.optional(),
  mcpServers: z
    .union([PathOrPathsSchema, z.record(z.string().min(1), McpServerEntrySchema)])
    .optional(),
  lspServers: z
    .union([PathOrPathsSchema, z.record(z.string().min(1), LspServerConfigSchema)])
    .optional(),
  channels: z.array(ChannelDeclarationSchema).optional(),
  sidecars: z
    .union([
      z.array(SidecarConfigSchema),
      z.record(z.string().min(1), SidecarConfigSchema),
    ])
    .optional(),
  userConfig: z.record(z.string().min(1), UserConfigOptionSchema).optional(),
  settings: PluginSettingsSchema.optional(),
  dependencies: z
    .union([
      z.array(PluginDependencyItemSchema),
      z.record(PluginIdSchema, SemverOrRefSchema),
    ])
    .optional(),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

/** Copilot-compatible `.agent.md` handoff transition entry. */
export const AgentHandoffSchema = z.object({
  label: z.string().min(1),
  agent: z.string().min(1),
  prompt: z.string().optional(),
  send: z.boolean().optional(),
  model: z.string().min(1).optional(),
});
export type AgentHandoff = z.infer<typeof AgentHandoffSchema>;

/** Agent frontmatter schema supporting Copilot `.agent.md` fields plus privileged runtime overrides. */
export const AgentFrontmatterSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  tools: z
    .union([z.array(z.string().min(1)), z.record(z.string(), z.boolean())])
    .optional(),
  disallowedTools: z.array(z.string().min(1)).optional(),
  model: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
  effort: z.enum(["low", "medium", "high", "max"]).optional(),
  handoffs: z.array(AgentHandoffSchema).optional(),
  target: z.string().min(1).optional(),
  maxTurns: z.number().int().positive().optional(),
  background: z.boolean().optional(),
  isolation: z.enum(["worktree", "sandbox", "none"]).optional(),
  permissionMode: z
    .enum([
      "default",
      "acceptEdits",
      "plan",
      "auto",
      "dontAsk",
      "bypassPermissions",
    ])
    .optional(),
  hooks: z.record(z.string(), z.unknown()).optional(),
  mcpServers: z
    .union([
      z.array(z.string().min(1)),
      z.record(z.string().min(1), McpServerEntrySchema),
    ])
    .optional(),
});
export type AgentFrontmatter = z.infer<typeof AgentFrontmatterSchema>;

/** `SKILL.md` frontmatter schema. */
export const SkillFrontmatterSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, "Invalid skill name"),
  description: z.string().min(1),
  license: z.string().min(1).optional(),
  compatibility: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  allowedTools: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
  "allowed-tools": z
    .union([z.string().min(1), z.array(z.string().min(1))])
    .optional(),
  userInvocable: z.boolean().optional(),
  "user-invocable": z.boolean().optional(),
  disableModelInvocation: z.boolean().optional(),
  "disable-model-invocation": z.boolean().optional(),
  model: z.string().min(1).optional(),
  effort: z.enum(["low", "medium", "high", "max"]).optional(),
  context: z.enum(["inline", "fork"]).optional(),
  agent: z.string().min(1).optional(),
  argumentHint: z.string().optional(),
  "argument-hint": z.string().optional(),
});
export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

/** Installation precedence scope for a plugin. */
export const PluginScopeSchema = z.enum(["managed", "user", "project", "local"]);
export type PluginScope = z.infer<typeof PluginScopeSchema>;

/** Individual plugin installation record persisted in `installed_plugins.json`. */
export const PluginInstallationEntrySchema = z.object({
  scope: PluginScopeSchema,
  projectPath: z.string().min(1).optional(),
  installPath: z.string().min(1),
  version: SemverOrRefSchema,
  installedAt: z.string().datetime().optional(),
  lastUpdated: z.string().datetime().optional(),
  gitCommitSha: z.string().regex(GIT_SHA_REGEX).optional(),
  sha256: z.string().regex(SHA256_HEX_REGEX).optional(),
  isLocal: z.boolean().optional(),
});
export type PluginInstallationEntry = z.infer<typeof PluginInstallationEntrySchema>;

/** Version 2 schema for `installed_plugins.json`. */
export const InstalledPluginsFileSchemaV2 = z.object({
  version: z.literal(2),
  plugins: z.record(PluginIdSchema, z.array(PluginInstallationEntrySchema)),
});
export type InstalledPluginsFileV2 = z.infer<typeof InstalledPluginsFileSchemaV2>;

/** Record describing a registered marketplace in `known_marketplaces.json`. */
export const KnownMarketplaceRecordSchema = z.object({
  source: MarketplaceSourceSchema,
  installLocation: z.string().min(1),
  lastUpdated: z.string().datetime(),
  autoUpdate: z.boolean().optional(),
});
export type KnownMarketplaceRecord = z.infer<typeof KnownMarketplaceRecordSchema>;

/** Schema for `known_marketplaces.json`. */
export const KnownMarketplacesFileSchema = z.record(
  MarketplaceNameSchema,
  KnownMarketplaceRecordSchema,
);
export type KnownMarketplacesFile = z.infer<typeof KnownMarketplacesFileSchema>;

/** Enterprise / organization marketplace governance policy schema. */
export const OrgMarketplacePolicySchema = z.object({
  strictKnownMarketplaces: z.array(MarketplaceSourceSchema).optional(),
  blockedMarketplaces: z.array(MarketplaceSourceSchema).optional(),
  enabledPlugins: z.record(z.string().min(1), z.boolean()).optional(),
  allowOfficialAliases: z.boolean().optional(),
});
export type OrgMarketplacePolicy = z.infer<typeof OrgMarketplacePolicySchema>;
