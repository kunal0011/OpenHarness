import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { EffortLevel } from "@harness/core";
import { AgentFrontmatterSchema, type AgentHandoff } from "./schemas";

/** Precedence tier from which an agent definition was loaded. */
export type AgentSourceTier =
  | "builtin"
  | "plugin"
  | "user"
  | "workspace"
  | "copilot";

/** Resolved declarative agent entry registered in {@link AgentRegistry}. */
export interface RegisteredAgent {
  id: string;
  name: string;
  description: string;
  tools: string[];
  model: string;
  effort?: EffortLevel;
  handoffs: AgentHandoff[];
  systemPrompt: string;
  sourceTier: AgentSourceTier;
  sourcePath?: string;
  pluginId?: string;
  permissionMode?: string;
  hooks?: unknown;
  mcpServers?: unknown;
  strippedPrivilegedFields: string[];
}

/** Options passed to {@link parseAgentMarkdown}. */
export interface ParseAgentMarkdownOptions {
  fallbackName: string;
  sourceTier: AgentSourceTier;
  sourcePath?: string;
  pluginId?: string;
  allowPrivilegedPluginFields?: boolean;
}

/** Discovery configuration passed to {@link AgentRegistry.discover}. */
export interface DiscoverAgentsOptions {
  workspaceDir?: string;
  userDir?: string;
  pluginDirs?: Array<{
    pluginId: string;
    dir: string;
    allowPrivilegedPluginFields?: boolean;
  }>;
  builtins?: RegisteredAgent[];
}

const PRIVILEGED_PLUGIN_FIELDS = [
  "permissionMode",
  "hooks",
  "mcpServers",
] as const;

function extractFrontmatter(content: string): {
  rawYaml: string | null;
  body: string;
} {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { rawYaml: null, body: normalized.trim() };
  }

  let searchFrom = 4;
  while (searchFrom < normalized.length) {
    const idx = normalized.indexOf("\n---", searchFrom);
    if (idx === -1) {
      return { rawYaml: null, body: normalized.trim() };
    }
    const afterMarker = normalized.slice(idx + 4);
    if (
      afterMarker === "" ||
      afterMarker.startsWith("\n") ||
      /^[ \t]*\n/.test(afterMarker)
    ) {
      const rawYaml = normalized.slice(4, idx);
      const newlineAfter = afterMarker.indexOf("\n");
      const body =
        newlineAfter === -1
          ? ""
          : afterMarker.slice(newlineAfter + 1).trim();
      return { rawYaml, body };
    }
    searchFrom = idx + 4;
  }

  return { rawYaml: null, body: normalized.trim() };
}

function parseYamlFrontmatter(rawYaml: string | null): Record<string, unknown> {
  if (rawYaml === null || rawYaml.trim().length === 0) {
    return {};
  }
  const parsed: unknown = Bun.YAML.parse(rawYaml);
  if (parsed === null || parsed === undefined) {
    return {};
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Agent YAML frontmatter must parse to a key-value mapping");
  }
  return { ...(parsed as Record<string, unknown>) };
}

function deriveAgentFallbackName(filePath: string): string {
  const file = basename(filePath);
  if (file.endsWith(".agent.md")) {
    return file.slice(0, -".agent.md".length);
  }
  if (file.endsWith(".md")) {
    return file.slice(0, -".md".length);
  }
  return file;
}

function normalizeTools(
  rawTools: string[] | Record<string, boolean> | undefined,
  disallowedTools: string[] | undefined,
): string[] {
  let list: string[];
  if (Array.isArray(rawTools)) {
    list = [...rawTools];
  } else if (rawTools && typeof rawTools === "object") {
    list = Object.entries(rawTools)
      .filter(([, enabled]) => Boolean(enabled))
      .map(([toolName]) => toolName);
  } else {
    list = [];
  }

  if (disallowedTools && disallowedTools.length > 0) {
    const blocked = new Set(disallowedTools);
    list = list.filter((tool) => !blocked.has(tool));
  }
  return list;
}

function normalizeModel(rawModel: string | string[] | undefined): string {
  if (typeof rawModel === "string") {
    return rawModel;
  }
  if (Array.isArray(rawModel)) {
    return rawModel[0] ?? "default";
  }
  return "default";
}

/**
 * Parses a `.agent.md` or `.md` agent definition file, validates frontmatter via
 * {@link AgentFrontmatterSchema}, and strips privileged fields from untrusted plugins.
 */
export function parseAgentMarkdown(
  content: string,
  opts: ParseAgentMarkdownOptions,
): RegisteredAgent {
  const { rawYaml, body } = extractFrontmatter(content);
  const candidate = parseYamlFrontmatter(rawYaml);

  if (
    typeof candidate.name !== "string" ||
    candidate.name.trim().length === 0
  ) {
    candidate.name = opts.fallbackName;
  }

  const strippedPrivilegedFields: string[] = [];
  const isUntrustedPlugin =
    opts.sourceTier === "plugin" && !opts.allowPrivilegedPluginFields;

  if (isUntrustedPlugin) {
    for (const field of PRIVILEGED_PLUGIN_FIELDS) {
      if (
        Object.prototype.hasOwnProperty.call(candidate, field) &&
        candidate[field] !== undefined
      ) {
        strippedPrivilegedFields.push(field);
        delete candidate[field];
      }
    }
  }

  const validated = AgentFrontmatterSchema.parse(candidate);
  const pluginPrefix = opts.pluginId
    ? opts.pluginId.split("@")[0] || opts.pluginId
    : undefined;
  const id =
    opts.sourceTier === "plugin" && pluginPrefix
      ? validated.name.startsWith(`${pluginPrefix}:`)
        ? validated.name
        : `${pluginPrefix}:${validated.name}`
      : validated.name;

  return {
    id,
    name: validated.name,
    description: validated.description,
    tools: normalizeTools(validated.tools, validated.disallowedTools),
    model: normalizeModel(validated.model),
    effort: validated.effort,
    handoffs: validated.handoffs ?? [],
    systemPrompt: body,
    sourceTier: opts.sourceTier,
    sourcePath: opts.sourcePath,
    pluginId: opts.pluginId,
    permissionMode: isUntrustedPlugin ? undefined : validated.permissionMode,
    hooks: isUntrustedPlugin ? undefined : validated.hooks,
    mcpServers: isUntrustedPlugin ? undefined : validated.mcpServers,
    strippedPrivilegedFields,
  };
}

function listAgentFiles(dir: string, agentMdOnly: boolean): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = readdirSync(dir, { withFileTypes: true });
  const mdFiles: string[] = [];
  const agentMdFiles: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      continue;
    }
    const name = entry.name;
    if (name.endsWith(".agent.md")) {
      agentMdFiles.push(join(dir, name));
    } else if (
      !agentMdOnly &&
      name.endsWith(".md") &&
      name.toLowerCase() !== "readme.md"
    ) {
      mdFiles.push(join(dir, name));
    }
  }

  mdFiles.sort();
  agentMdFiles.sort();
  // Load .md before .agent.md so explicit .agent.md files override identically named .md files.
  return [...mdFiles, ...agentMdFiles];
}

/**
 * Registry of declarative agents discovered across precedence tiers:
 * `builtin` < `plugin` < `user` < `copilot` (`.github/agents/*.agent.md`) < `workspace` (`.harness/agents/*.agent.md`).
 */
export class AgentRegistry {
  private readonly agents = new Map<string, RegisteredAgent>();

  register(agent: RegisteredAgent): void {
    this.agents.set(agent.id, agent);
  }

  get(id: string): RegisteredAgent | undefined {
    return this.agents.get(id);
  }

  list(): RegisteredAgent[] {
    return Array.from(this.agents.values());
  }

  getHandoffs(id: string): AgentHandoff[] {
    return this.agents.get(id)?.handoffs ?? [];
  }

  unregisterPlugin(pluginId: string): number {
    let removed = 0;
    for (const [id, agent] of this.agents.entries()) {
      if (agent.pluginId === pluginId) {
        this.agents.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  private loadDirectory(
    dir: string,
    opts: {
      sourceTier: AgentSourceTier;
      pluginId?: string;
      allowPrivilegedPluginFields?: boolean;
      agentMdOnly: boolean;
    },
  ): void {
    for (const filePath of listAgentFiles(dir, opts.agentMdOnly)) {
      const content = readFileSync(filePath, "utf8");
      const agent = parseAgentMarkdown(content, {
        fallbackName: deriveAgentFallbackName(filePath),
        sourceTier: opts.sourceTier,
        sourcePath: filePath,
        pluginId: opts.pluginId,
        allowPrivilegedPluginFields: opts.allowPrivilegedPluginFields,
      });
      this.register(agent);
    }
  }

  discover(options: DiscoverAgentsOptions): RegisteredAgent[] {
    // 1. Builtins (lowest precedence)
    for (const builtin of options.builtins ?? []) {
      this.register(builtin);
    }

    // 2. Plugins (namespaced <plugin>:<agent>, privileged fields stripped by default)
    for (const plugin of options.pluginDirs ?? []) {
      const nestedAgentsDir = join(plugin.dir, "agents");
      if (existsSync(nestedAgentsDir)) {
        this.loadDirectory(nestedAgentsDir, {
          sourceTier: "plugin",
          pluginId: plugin.pluginId,
          allowPrivilegedPluginFields: plugin.allowPrivilegedPluginFields,
          agentMdOnly: false,
        });
      } else {
        const isPluginRoot =
          existsSync(join(plugin.dir, "plugin.json")) ||
          existsSync(join(plugin.dir, ".harness-plugin"));
        this.loadDirectory(plugin.dir, {
          sourceTier: "plugin",
          pluginId: plugin.pluginId,
          allowPrivilegedPluginFields: plugin.allowPrivilegedPluginFields,
          agentMdOnly: isPluginRoot,
        });
      }
    }

    // 3. User-level agents (~/.harness/agents/*.agent.md or *.md)
    if (options.userDir) {
      const nestedUserAgents = join(options.userDir, "agents");
      const targetDir = existsSync(nestedUserAgents)
        ? nestedUserAgents
        : options.userDir;
      this.loadDirectory(targetDir, {
        sourceTier: "user",
        agentMdOnly: false,
      });
    }

    // 4. Workspace Copilot interop (.github/agents/*.agent.md)
    if (options.workspaceDir) {
      this.loadDirectory(join(options.workspaceDir, ".github", "agents"), {
        sourceTier: "copilot",
        agentMdOnly: true,
      });

      // 5. Workspace Harness agents (.harness/agents/*.agent.md or *.md) - highest precedence
      this.loadDirectory(join(options.workspaceDir, ".harness", "agents"), {
        sourceTier: "workspace",
        agentMdOnly: false,
      });
    }

    return this.list();
  }
}
