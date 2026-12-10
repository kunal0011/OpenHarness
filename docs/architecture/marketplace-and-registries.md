# Extensible Marketplaces & Unified Registries Architecture (v2)

**Date:** 2026-12-10  
**Scope:** End-to-end architecture, Zod manifest schemas, intent-vs-state reconciliation, security boundaries, and cross-surface installation (`harness://install`) for Harness v2's unified **Agent**, **Skill**, **Plugin**, and **MCP** Registries.

**Related Architecture Specs:**
- [v1 Codebase Audit & Gap Analysis](./v1-codebase-gap-analysis.md)
- [Approval Modes, Live Model Selector & Point-in-Time Rewind](./approval-modes-model-selector-and-rewind.md)
- [Competitor Deep Dive: Codex, Copilot Agent & AGY](../research/harnesses/codex-agy-copilot.md)

---

## 1. Architectural Goals & v1 Foundations

In v1, [`packages/extensibility/`](../../packages/extensibility/src/index.ts) ships strong local primitives—[`SkillLoader`](../../packages/extensibility/src/skill-loader.ts), [`PluginHost`](../../packages/extensibility/src/plugin-host.ts), [`McpManager`](../../packages/extensibility/src/mcp-manager.ts), [`McpServer`](../../packages/extensibility/src/mcp-server.ts), and [`TokenVault`](../../packages/extensibility/src/token-vault.ts)—but lacks a remote marketplace catalog, declarative schemas, multi-scope install persistence, security policy enforcement, and CLI/Gateway wiring.

Harness v2 unifies four complementary registry surfaces under a single **Intent-vs-State Reconciler** and **Atomic Plugin Bundle** model:

1. **Plugin Registry (`plugin.json`):** Atomic, versioned bundles enabled/disabled as a single unit (`skills/`, `agents/`, `rules/`, `commands/`, `hooks/`, `mcpServers`, `lspServers`, `channels`, `sidecars/`, `userConfig`).
2. **Agent Registry (`*.agent.md` / `agents/*.md`):** Portable declarative agent personas compatible with Copilot's `.github/agents/*.agent.md` (`tools`, `model`, `handoffs`) and AGY/Harness plugin agents, plus a curated catalog of reusable specialist roles.
3. **Skill Registry (`SKILL.md`):** Progressive-disclosure skill packages loaded via `SkillLoader` (`discover` → `activate` → `listResources` → `readResource`) across Workspace, User, Plugin, and Built-in precedence tiers.
4. **MCP Registry (`mcp_config.json` / `.mcp.json` / `.mcpb`):** Curated + custom MCP servers supporting `stdio`, Streamable HTTP/SSE/WS, `.mcpb`/`.dxt` archive bundles, OAuth 2.1 PKCE + `-32042` URL elicitation (`McpManager` + `TokenVault`), and SEP-1865 MCP Apps UI entrypoints (`_meta.ui.resourceUri`).

---

## 2. System Architecture (`flowchart TB`)

```mermaid
flowchart TB
    subgraph Intent["1. Declarative Intent Layer (Settings Cascade)"]
        Policy["policySettings.json (Org Managed)"]
        UserCfg["~/.harness/settings.json (User)"]
        ProjCfg[".harness/settings.json (Project Shared)"]
        LocalCfg[".harness/settings.local.json (Local Override)"]
        CliFlags["CLI --add-dir / Deep Link harness://install"]
    end

    subgraph Security["2. Policy & Trust Gate"]
        AllowBlock["Org Policy: strictKnownMarketplaces / blockedMarketplaces / enabledPlugins"]
        AntiImpersonate["Official-Name Homograph & Origin Check<br/>(NON_ASCII_PATTERN + canonical origin)"]
        DepResolver["DependencyClosure & VerifyAndDemote"]
    end

    subgraph Reconciler["3. Intent-vs-State Reconciler"]
        Diff["MarketplaceReconciler.reconcile()<br/>Diff declared vs known_marketplaces.json"]
        Fetch["9 Marketplace Sources + 6 Plugin Sources<br/>(git sparse-checkout, --filter=tree:0, npm, pip, url, local)"]
        State["Materialized State:<br/>~/.harness/plugins/known_marketplaces.json<br/>~/.harness/plugins/installed_plugins.json (V2 Multi-Scope)<br/>~/.harness/plugins/cache/{marketplace}/{plugin}/{version}/"]
    end

    subgraph Registries["4. Unified Runtime Registries & Loaders"]
        PluginReg["PluginHost (Atomic Bundle + Hooks Swap/Prune)"]
        AgentReg["AgentRegistry (.agent.md + handoffs;<br/>strips permissionMode/hooks/mcpServers for 3P)"]
        SkillReg["SkillLoader (3-Stage Progressive Disclosure)"]
        McpReg["McpManager (.mcpb unpack, PKCE OAuth, SEP-1865 ui://)<br/>+ LspClient + Channels + Sidecars"]
        Vault["TokenVault (AES-256-GCM SQLite + Output Redaction)<br/>Sensitive userConfig & OAuth Tokens"]
    end

    subgraph Surfaces["5. Cross-Surface Sync & UX"]
        CLI["CLI (harness marketplace/plugin ...) + Ink TUI (/plugin)"]
        Desktop["Desktop App (Marketplace Drawer + <plugin-card> + harness://)"]
        Web["Web SPA & Gateway Sync API (/api/registries/*)"]
    end

    Intent --> Diff
    Diff --> AllowBlock
    AllowBlock --> AntiImpersonate
    AntiImpersonate --> Fetch
    Fetch --> State
    State --> DepResolver
    DepResolver --> PluginReg
    DepResolver --> AgentReg
    DepResolver --> SkillReg
    DepResolver --> McpReg
    McpReg <--> Vault
    PluginReg <--> Vault

    CLI <--> Web
    Desktop <--> Web
    Web <--> Diff
```

---

## 3. Declarative Intent vs. Materialized State & Precedence

Inspired by Claude Code's two-layer plugin reconciler and Antigravity's workspace hierarchy, Harness v2 strictly separates **what is declared** from **what is cached on disk**:

### 3.1 Customization Precedence Order (Highest → Lowest)
1. **Org Managed Policy (`policySettings`):** Non-overridable allowlists, blocklists, and force-enabled/disabled plugins.
2. **Workspace Hierarchical Discovery:** Walking upward from `cwd` to `.git` root for `.harness/` (`agents/*.agent.md`, `skills/*/SKILL.md`, `rules/AGENTS.md`, `mcp.json`) and compatibility paths (`.agents/skills/`, `.github/agents/*.agent.md`, `.vscode/mcp.json`).
3. **Workspace Declared Config:** `.harness/settings.local.json` → `.harness/settings.json` (`extraKnownMarketplaces`, `enabledPlugins`).
4. **User Global Config & Materialized Cache:** `~/.harness/settings.json` + `~/.harness/plugins/installed_plugins.json` (mode `0600` for sensitive config maps).
5. **Built-in Customizations:** Core bundled skills, agents, and official fallback marketplace declarations.

### 3.2 Reconciler Mechanics (`MarketplaceReconciler`)
On startup (CLI, Gateway, Desktop, or `harness marketplace sync`):
1. **Collect Intent:** Merge `extraKnownMarketplaces` and `enabledPlugins` across the settings cascade and `--add-dir` flags, canonicalizing git worktree paths via `findCanonicalGitRoot()` so sibling worktrees share one canonical marketplace identity.
2. **Diff Against Materialized State:** Compare declared marketplaces against `~/.harness/plugins/known_marketplaces.json`. Skip fallback declarations that are already materialized unless `sourceChanged` is true.
3. **Fetch & Verify:** Validate each new or changed source through the Policy & Anti-Impersonation Gate, clone/fetch into `~/.harness/plugins/marketplaces/{name}/`, and copy resolved plugins into versioned immutable cache directories `~/.harness/plugins/cache/{marketplace}/{plugin}/{version}/` (or probe read-only enterprise seed directories first).
4. **Multi-Scope Installation Records (`installed_plugins.json` V2):** Maps `"<plugin>@<marketplace>"` to an **array** of `PluginInstallationEntry` records scoped to `managed | user | project | local` (with `projectPath`, `version`, `sha256`, and `installedAt`), enabling the same plugin at different pinned versions across distinct repositories.
5. **Atomic Swap & Dependency Demotion:** Resolve transitive dependencies via `resolveDependencyClosure()` (cross-marketplace dependencies allowed *only* when listed in the root marketplace's `allowCrossMarketplaceDependenciesOn`), demote any plugin whose dependency failed verification, and atomically swap hooks/skills/agents/MCP servers in `PluginHost`.

---

## 4. Zod Catalog & Manifest Schemas (`packages/extensibility/src/schemas.ts`)

All top-level manifest objects strip unknown future keys (forward compatibility for older clients), while nested security-sensitive blocks (`userConfig`, `channels`, `lspServers`, `hooks`) remain `.strict()`.

### 4.1 `marketplace.json` Schema (9 Marketplace Sources + 6 Plugin Sources)

```ts
import { z } from "zod";

export const MarketplaceNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9-_]*[a-z0-9])?$/);

export const PluginIdSchema = z
  .string()
  .regex(/^[a-z0-9-_]+@[a-z0-9-_]+$/);

export const SemverOrRefSchema = z.string().min(1);

// --- 9 Marketplace Sources (7 installable + 2 policy-only matchers) ---
export const MarketplaceSourceSchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("url"),
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
  }),
  z.object({
    source: z.literal("github"),
    repo: z.string().regex(/^[^/]+\/[^/]+$/),
    ref: z.string().optional(),
    path: z.string().optional(),
    sparsePaths: z.array(z.string()).optional(), // git sparse-checkout --cone
  }),
  z.object({
    source: z.literal("git"),
    url: z.string().min(1), // Supports Azure DevOps / CodeCommit without .git
    ref: z.string().optional(),
    path: z.string().optional(),
    sparsePaths: z.array(z.string()).optional(),
  }),
  z.object({
    source: z.literal("npm"),
    package: z.string().regex(/^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/),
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
    name: MarketplaceNameSchema,
    owner: z.object({ name: z.string(), email: z.string().email().optional() }).optional(),
    plugins: z.array(z.lazy(() => PluginMarketplaceEntrySchema)),
  }),
  // Policy-only matchers for strictKnownMarketplaces / blockedMarketplaces
  z.object({
    source: z.literal("hostPattern"),
    hostPattern: z.string().min(1),
  }),
  z.object({
    source: z.literal("pathPattern"),
    pathPattern: z.string().min(1),
  }),
]);

// --- 6 Per-Plugin Sources ---
export const PluginSourceSchema = z.union([
  z.string().regex(/^\.\//, "Relative path within marketplace root"),
  z.discriminatedUnion("source", [
    z.object({
      source: z.literal("npm"),
      package: z.string().min(1),
      version: z.string().optional(),
      registry: z.string().url().optional(),
    }),
    z.object({
      source: z.literal("pip"),
      package: z.string().min(1),
      version: z.string().optional(),
      registry: z.string().url().optional(),
    }),
    z.object({
      source: z.literal("url"),
      url: z.string().url(),
      ref: z.string().optional(),
      sha: z.string().regex(/^[a-f0-9]{7,64}$/).optional(),
    }),
    z.object({
      source: z.literal("github"),
      repo: z.string().regex(/^[^/]+\/[^/]+$/),
      ref: z.string().optional(),
      sha: z.string().regex(/^[a-f0-9]{7,64}$/).optional(),
    }),
    z.object({
      source: z.literal("git-subdir"),
      url: z.string().min(1),
      path: z.string().min(1), // Cloned via partial clone --filter=tree:0
      ref: z.string().optional(),
      sha: z.string().regex(/^[a-f0-9]{7,64}$/).optional(),
    }),
  ]),
]);

export const PluginMarketplaceEntrySchema = z.object({
  name: z.string().min(1),
  source: PluginSourceSchema,
  description: z.string().optional(),
  version: SemverOrRefSchema.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  category: z.enum(["plugin", "agent", "skill", "mcp", "bundle"]).default("plugin"),
  tags: z.array(z.string()).default([]),
  strict: z.boolean().default(true), // false allows inline manifest without plugin.json
  inlineManifest: z.lazy(() => PluginManifestSchema).optional(),
});

export const PluginMarketplaceSchema = z.object({
  name: MarketplaceNameSchema,
  owner: z.object({
    name: z.string(),
    email: z.string().email().optional(),
    url: z.string().url().optional(),
  }),
  metadata: z
    .object({
      pluginRoot: z.string().optional(),
      version: z.string().optional(),
      description: z.string().optional(),
    })
    .optional(),
  forceRemoveDeletedPlugins: z.boolean().default(false),
  allowCrossMarketplaceDependenciesOn: z.array(MarketplaceNameSchema).default([]),
  plugins: z.array(PluginMarketplaceEntrySchema),
});
```

### 4.2 `plugin.json`, `.agent.md`, and `.mcpb` Schemas

```ts
export const UserConfigOptionSchema = z
  .object({
    type: z.enum(["string", "number", "boolean", "directory", "file"]),
    title: z.string().min(1),
    description: z.string().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    required: z.boolean().default(false),
    sensitive: z.boolean().default(false), // true -> stored exclusively in TokenVault
  })
  .strict();

export const McpServerEntrySchema = z.union([
  z.object({
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string()).optional(),
  }),
  z.object({
    transport: z.enum(["http", "sse", "ws"]),
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
    oauth: z
      .object({
        pkce: z.boolean().default(true),
        scopes: z.array(z.string()).default([]),
      })
      .optional(),
  }),
  z.object({
    bundle: z.string().regex(/\.(mcpb|dxt)$/), // Self-contained MCP Bundle archive
  }),
]);

export const LspServerConfigSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    extensionToLanguage: z.record(z.string()),
    transport: z.enum(["stdio", "socket"]).default("stdio"),
    restartOnCrash: z.boolean().default(true),
  })
  .strict();

export const ChannelDeclarationSchema = z
  .object({
    server: z.string().min(1),
    displayName: z.string().optional(),
    userConfig: z.record(UserConfigOptionSchema).optional(),
  })
  .strict();

export const PluginManifestSchema = z.object({
  name: z.string().min(1),
  displayName: z.string().optional(),
  version: z.string().min(1),
  description: z.string(),
  logo: z.string().optional(),
  author: z.union([z.string(), z.object({ name: z.string(), url: z.string().url().optional() })]).optional(),
  homepage: z.string().url().optional(),
  repository: z.string().optional(),
  license: z.string().optional(),
  keywords: z.array(z.string()).default([]),
  suggestedPrompts: z.array(z.string()).max(3).optional(),
  dependencies: z.array(z.string()).default([]), // "name" or "name@marketplace"

  // Atomic Bundle Components (all toggled together)
  commands: z.union([z.string(), z.array(z.string()), z.record(z.unknown())]).optional(),
  agents: z.union([z.string(), z.array(z.string())]).optional(),   // defaults to agents/
  skills: z.union([z.string(), z.array(z.string())]).optional(),   // defaults to skills/
  rules: z.union([z.string(), z.array(z.string())]).optional(),    // defaults to rules/AGENTS.md
  hooks: z.union([z.string(), z.array(z.string()), z.record(z.unknown())]).optional(),
  outputStyles: z.union([z.string(), z.array(z.string())]).optional(),
  mcpServers: z
    .union([z.string(), z.record(McpServerEntrySchema), z.array(z.string())])
    .optional(), // supplements .mcp.json / mcp_config.json
  lspServers: z
    .union([z.string(), z.record(LspServerConfigSchema), z.array(z.string())])
    .optional(),
  channels: z.array(ChannelDeclarationSchema).optional(),
  sidecars: z.union([z.string(), z.array(z.string())]).optional(),
  userConfig: z.record(UserConfigOptionSchema).strict().optional(),
  settings: z.object({ agent: z.string().optional() }).strict().optional(),
});

// --- Copilot-compatible .agent.md Frontmatter ---
export const AgentFrontmatterSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().min(1),
  tools: z.array(z.string()).default(["read", "glob", "grep"]),
  model: z.string().default("inherit"),
  effort: z.enum(["low", "medium", "high", "max"]).optional(),
  handoffs: z
    .array(
      z.object({
        label: z.string().min(1),
        agent: z.string().min(1),
        prompt: z.string().optional(),
        send: z.boolean().default(false),
      }),
    )
    .optional(),
  // Privileged fields parsed only for trusted workspace/user agents;
  // ALWAYS STRIPPED by loadPluginAgents() for third-party plugins:
  permissionMode: z.string().optional(),
  hooks: z.unknown().optional(),
  mcpServers: z.unknown().optional(),
});

// --- Multi-Scope Materialized Install State (installed_plugins.json V2) ---
export const InstalledPluginsFileSchemaV2 = z.object({
  version: z.literal(2),
  plugins: z.record(
    PluginIdSchema,
    z.array(
      z.object({
        scope: z.enum(["managed", "user", "project", "local"]),
        projectPath: z.string().optional(),
        installPath: z.string().min(1),
        version: z.string().min(1),
        sha256: z.string().optional(),
        enabled: z.boolean().default(true),
        installedAt: z.string().datetime(),
      }),
    ),
  ),
});
```

---

## 5. Component Registries & Runtime Integration

### 5.1 Agent Registry (`AgentRegistry`)
- **Discovery Sources:** Built-in system roles → enabled plugin `agents/*.md` (namespaced as `<plugin>:<agentName>`) → `~/.harness/agents/*.agent.md` → `.harness/agents/*.agent.md` and `.github/agents/*.agent.md` (Copilot interop).
- **Handoffs Pipeline:** When an agent completes a turn with declared `handoffs`, the Desktop/Web/TUI UI renders action pills (e.g., *Implement Plan → `implementer`*) that preserve summary context and transition into the target persona with its narrower tool allowlist and model override.

### 5.2 Skill Registry (`SkillLoader` Extensions)
- Extends [`packages/extensibility/src/skill-loader.ts`](../../packages/extensibility/src/skill-loader.ts) so plugin-bundled `skills/*/SKILL.md` register into the same 3-stage progressive-disclosure index (`discover` returns name + description only; `activate` loads full instructions on demand; `listResources`/`readResource` exposes bundled scripts/templates) with path-based deduplication.

### 5.3 MCP Registry, `.mcpb` Bundles & OAuth (`McpManager`)
- Extends [`packages/extensibility/src/mcp-manager.ts`](../../packages/extensibility/src/mcp-manager.ts):
  - **`.mcpb` / `.dxt` Handler (`McpbUnpacker`):** Verifies SHA-256 checksum, unpacks archive into `~/.harness/plugins/cache/.../mcpb/`, resolves `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`, and spawns the declared runtime (`node`, `bun`, `python`) inside `SandboxBackend`.
  - **OAuth & Elicitation:** Uses existing `createPkceChallenge()` + `buildOAuthAuthorizationUrl()` + `-32042` (`MCP_URL_ELICITATION_REQUIRED_CODE`) handler; Desktop registers the `harness://oauth/callback` deep link while CLI spins up an ephemeral loopback listener.
  - **Namespacing:** Plugin-provided servers are mounted as `<plugin>_<server>` to prevent tool-name collisions across bundles.
  - **SEP-1865 UI Metadata:** Preserves `_meta.ui.resourceUri` (`ui://...`) and entrypoints (`inline`, `aux_pane`, `global`) for Canvas rendering.

---

## 6. Security Model & Trust Boundaries

1. **Enterprise Org Allow/Blocklists:**
   - `strictKnownMarketplaces` (allowlist supporting exact sources plus `hostPattern` and `pathPattern` matchers) and `blockedMarketplaces` are evaluated fail-closed in `isSourceAllowedByPolicy()` before any network clone or `npm`/`pip` fetch.
   - `policySettings.enabledPlugins[pluginId] === false` blocks installation, activation, and marketplace card actions across CLI, TUI, Gateway, and Desktop.
2. **Official-Name Homograph & Impersonation Protection:**
   - Reserved official names (`harness-official`, `harness-plugins-official`, `agent-skills`) are listed in `ALLOWED_OFFICIAL_MARKETPLACE_NAMES`.
   - `isBlockedOfficialName()` normalizes strings with Unicode NFKC and rejects non-ASCII homographs (`NON_ASCII_PATTERN = /[^\x00-\x7F]/`) and lookalike regexes (`BLOCKED_OFFICIAL_NAME_PATTERN`).
   - `validateOfficialNameSource()` enforces that reserved names resolve strictly to the canonical verified GitHub org or official API origin (and `isOfficialMcpUrl()` checks a cached signed index fail-closed).
3. **Stripping Privileged Fields from Third-Party Plugin Agents:**
   - During `loadPluginAgents()`, third-party plugin `.md` / `.agent.md` frontmatter **explicitly strips `permissionMode`, `hooks`, and `mcpServers`** before registering the agent. An imported agent markdown file can never silently escalate permissions or attach hidden shell hooks outside the user-reviewed top-level `plugin.json` manifest.
4. **Hook Lifecycle Isolation & Subprocess State Lockout:**
   - User/workspace hooks fail open with logged diagnostics; org-policy and sandbox enforcement hooks fail closed (`allow | deny | ask | force_ask`).
   - `PluginHost` performs an atomic swap (`clearRegisteredPluginHooks()` + `registerHookCallbacks()`) on load and immediate `pruneRemovedPluginHooks()` on disable/uninstall.
   - State-mutation RPCs (`marketplace.add`, `plugin.install`, `plugin.uninstall`, `plugin.enable`) are **blocked from tool subprocesses** (`bash`, `execute_code`) and require explicit human action in CLI, Desktop `<plugin-card>`, or safe `[Name](customization://<dir>)` UI links.
5. **Sensitive `userConfig` Routed Strictly Into `TokenVault`:**
   - During installation or configuration, `userConfig` entries with `sensitive: false` persist to `settings.json` (`pluginConfigs[pluginId].options`).
   - Entries with `sensitive: true` (API keys, bearer tokens, webhooks) are **never written to `settings.json` or logs**; they are stored encrypted in [`TokenVault`](../../packages/extensibility/src/token-vault.ts) (AES-256-GCM in SQLite), injected into MCP/hook subprocesses at runtime via `${user_config.KEY}` / `HARNESS_PLUGIN_OPTION_<KEY>`, and registered with `TokenVault.redact()` so accidental stdout leaks are scrubbed before reaching the LLM or transcript.

---

## 7. Browse, Install, Reconcile & Cross-Surface Sync (`sequenceDiagram`)

The deep-link URI scheme `harness://install?type=<plugin|agent|skill|mcp>&id=<name>@<marketplace>&source=<url>` enables one-click installs from the Launch Website, Marketplace browser, or chat `<plugin-card catalog-id="...">` embeds, synchronizing across Desktop, CLI, and Web via `@harness/gateway`.

```mermaid
sequenceDiagram
    actor User
    participant Surface as Web / Launch Site / Chat <plugin-card>
    participant DeepLink as Desktop App (harness://install) or CLI
    participant Gateway as @harness/gateway (Registry API)
    participant Reconciler as MarketplaceReconciler
    participant Security as Policy + Homograph + Sha256 Gate
    participant Vault as TokenVault (AES-256-GCM)
    participant Host as PluginHost / McpManager / SkillLoader

    User->>Surface: Browse marketplace & click "Install"
    Surface->>DeepLink: Invoke harness://install?id=linear@official&scope=user
    DeepLink->>User: Show manifest summary (MCPs, hooks, userConfig) & confirm
    User-->>DeepLink: Confirm + enter sensitive userConfig secrets
    DeepLink->>Vault: Store sensitive keys (AES-256-GCM)
    DeepLink->>Gateway: POST /api/registries/install { id, scope, nonSensitiveOptions }
    Gateway->>Reconciler: Update settings intent & run reconcile()
    Reconciler->>Security: isSourceAllowedByPolicy() + validateOfficialNameSource()
    alt Policy or Homograph Violation
        Security-->>Gateway: Reject (403 Blocked by Policy)
        Gateway-->>DeepLink: Show block reason
    else Verified
        Reconciler->>Reconciler: Fetch source (--filter=tree:0 / npm / url), verify sha256
        Reconciler->>Reconciler: Write installed_plugins.json (V2) & cache/{mkt}/{plugin}/{ver}
        Reconciler->>Reconciler: resolveDependencyClosure() + verifyAndDemote()
        Reconciler->>Host: Atomic swap: strip 3P agent privileged fields, mount skills/hooks/MCP
        Host->>Vault: Resolve ${user_config.KEY} for MCP/hook spawn
        Gateway-->>Surface: Broadcast registry.updated over WS (syncs Desktop, CLI, Web)
    end
```
