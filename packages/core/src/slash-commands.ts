import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";

export type SlashCommandSource = "builtin" | "project" | "user" | "plugin" | "skill";

export interface SlashCommandDefinition {
  /** Command name without the leading `/` (e.g. `"review-pr"`). */
  name: string;
  /** Single-line human-readable description shown in autocomplete & `/help`. */
  description: string;
  /** Optional usage string (e.g. `"/rewind <checkpoint-id> [both|code|chat]"`). */
  usage?: string;
  /** Optional argument hint displayed in composer autocomplete. */
  argsHint?: string;
  /** Where this command was discovered or registered from. */
  source: SlashCommandSource;
  /** Absolute file path for markdown-backed user/project commands. */
  filePath?: string;
  /** Prompt template for markdown-backed commands (`$ARGUMENTS` interpolation). */
  template?: string;
  /** Optional UI grouping category. */
  category?: string;
  /** Optional alias names without leading `/`. */
  aliases?: string[];
}

export interface ParsedSlashCommand {
  name: string;
  args: string;
  raw: string;
}

export interface ExpandedSlashCommand {
  command: SlashCommandDefinition;
  args: string;
  prompt: string;
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandDefinition[] = [
  {
    name: "help",
    description: "List available slash commands and keyboard shortcuts",
    usage: "/help",
    source: "builtin",
    category: "general",
  },
  {
    name: "compact",
    description: "Compact conversation history to free context window tokens",
    usage: "/compact [focus instructions]",
    argsHint: "[focus]",
    source: "builtin",
    category: "context",
  },
  {
    name: "handoff",
    description: "Summarize current session into a clean handoff thread",
    usage: "/handoff [goal]",
    argsHint: "[goal]",
    source: "builtin",
    category: "context",
  },
  {
    name: "fork",
    description: "Fork a new session branch from the current conversation head",
    usage: "/fork [title]",
    argsHint: "[title]",
    source: "builtin",
    category: "session",
  },
  {
    name: "rewind",
    description: "Restore conversation and/or files to a previous checkpoint",
    usage: "/rewind [checkpoint-id] [both|code|chat]",
    argsHint: "[checkpoint-id] [scope]",
    source: "builtin",
    category: "session",
  },
  {
    name: "redo",
    description: "Re-apply the most recently rewound checkpoint",
    usage: "/redo",
    source: "builtin",
    category: "session",
  },
  {
    name: "doctor",
    description: "Run local runtime, provider, binary, and storage diagnostics",
    usage: "/doctor",
    source: "builtin",
    category: "system",
  },
  {
    name: "init",
    description: "Initialize project AGENTS.md and .harness workspace scaffolding",
    usage: "/init",
    source: "builtin",
    category: "workspace",
  },
  {
    name: "cost",
    description: "Show session token usage, cache hit rate, and estimated cost",
    usage: "/cost",
    source: "builtin",
    category: "context",
  },
  {
    name: "mode",
    description:
      "View or switch tool approval mode (manual, agent_auto, classifier_auto, full_auto)",
    usage: "/mode <manual|agent_auto|classifier_auto|full_auto>",
    argsHint: "<mode>",
    source: "builtin",
    category: "session",
  },
  {
    name: "model",
    description: "View or switch the active session model (or plan/act pair)",
    usage: "/model <provider/model-id>",
    argsHint: "<model-id>",
    source: "builtin",
    category: "session",
  },
  {
    name: "plan",
    description: "Enter read-only Plan mode for investigation and planning",
    usage: "/plan [task]",
    argsHint: "[task]",
    source: "builtin",
    category: "session",
  },
  {
    name: "act",
    description: "Return to Act mode allowing edits and command execution",
    usage: "/act",
    source: "builtin",
    category: "session",
  },
  {
    name: "tasks",
    description: "List or inspect running background tasks and subagents",
    usage: "/tasks",
    source: "builtin",
    category: "system",
  },
  {
    name: "swarm",
    description: "Run or inspect multi-worker coordinator swarm tasks",
    usage: "/swarm <goal>",
    argsHint: "<goal>",
    source: "builtin",
    category: "orchestration",
  },
  {
    name: "clear",
    description: "Start a fresh thread in the current workspace",
    usage: "/clear",
    source: "builtin",
    category: "session",
  },
];

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

interface ParsedMarkdownCommand {
  description?: string;
  usage?: string;
  argsHint?: string;
  category?: string;
  aliases?: string[];
  body: string;
}

/**
 * Parses optional YAML-like frontmatter (`--- ... ---`) and markdown body from
 * a `.harness/commands/*.md` file without requiring a heavy YAML dependency.
 */
export function parseMarkdownCommandFile(raw: string): ParsedMarkdownCommand {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { body: normalized.trim() };
  }

  const frontmatter = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).trim();
  const parsed: ParsedMarkdownCommand = { body };

  for (const rawLine of frontmatter.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = stripWrappingQuotes(line.slice(colon + 1));
    if (!val) continue;

    if (key === "description") {
      parsed.description = val;
    } else if (key === "usage") {
      parsed.usage = val;
    } else if (key === "args" || key === "argshint" || key === "argument-hint") {
      parsed.argsHint = val;
    } else if (key === "category") {
      parsed.category = val;
    } else if (key === "aliases") {
      const cleaned = val.replace(/^\[/, "").replace(/\]$/, "");
      parsed.aliases = cleaned
        .split(",")
        .map((s) => stripWrappingQuotes(s).replace(/^\//, "").trim())
        .filter(Boolean);
    }
  }

  return parsed;
}

function deriveFirstLineDescription(body: string, name: string): string {
  for (const line of body.split("\n")) {
    const cleaned = line.replace(/^#+\s*/, "").trim();
    if (cleaned.length > 0) {
      return cleaned.length > 120 ? `${cleaned.slice(0, 117)}...` : cleaned;
    }
  }
  return `Custom command /${name}`;
}

function collectMarkdownFiles(dir: string, maxDepth = 3): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];

  const walk = (current: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
        results.push(fullPath);
      }
    }
  };

  walk(dir, 0);
  return results.sort();
}

function loadCommandsFromDir(
  dir: string,
  source: "project" | "user",
): SlashCommandDefinition[] {
  const files = collectMarkdownFiles(dir);
  const defs: SlashCommandDefinition[] = [];

  for (const filePath of files) {
    try {
      const stat = statSync(filePath);
      if (!stat.isFile() || stat.size > 128 * 1024) continue;
      const raw = readFileSync(filePath, "utf8");
      const parsed = parseMarkdownCommandFile(raw);

      const rel = relative(dir, filePath).replace(/\\/g, "/");
      const withoutExt = rel.slice(0, -extname(rel).length);
      const name = withoutExt.includes("/")
        ? withoutExt.split("/").join(":")
        : basename(withoutExt);
      if (!name) continue;

      defs.push({
        name,
        description:
          parsed.description ?? deriveFirstLineDescription(parsed.body, name),
        usage:
          parsed.usage ??
          (parsed.argsHint ? `/${name} ${parsed.argsHint}` : `/${name}`),
        argsHint: parsed.argsHint,
        source,
        filePath,
        template: parsed.body,
        category: parsed.category ?? (source === "project" ? "project" : "user"),
        ...(parsed.aliases && parsed.aliases.length > 0
          ? { aliases: parsed.aliases }
          : {}),
      });
    } catch {
      // Skip unreadable command files gracefully
    }
  }

  return defs;
}

/**
 * Discovers built-in, user (`~/.harness/commands/*.md`), and project
 * (`<workspaceDir>/.harness/commands/*.md`) slash commands with deterministic
 * precedence: `project` > `user` > `builtin`.
 */
export function discoverSlashCommands(options?: {
  workspaceDir?: string;
  homeDir?: string;
  includeBuiltins?: boolean;
}): SlashCommandDefinition[] {
  const map = new Map<string, SlashCommandDefinition>();

  if (options?.includeBuiltins !== false) {
    for (const def of BUILTIN_SLASH_COMMANDS) {
      map.set(def.name.toLowerCase(), def);
    }
  }

  const home = options?.homeDir ?? homedir();
  const userDir = join(home, ".harness", "commands");
  for (const def of loadCommandsFromDir(userDir, "user")) {
    map.set(def.name.toLowerCase(), def);
  }

  if (options?.workspaceDir) {
    const projectDir = join(resolve(options.workspaceDir), ".harness", "commands");
    for (const def of loadCommandsFromDir(projectDir, "project")) {
      map.set(def.name.toLowerCase(), def);
    }
  }

  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

/** Parses a leading `/command [args...]` line, or returns `null` for plain text. */
export function parseSlashInvocation(input: string): ParsedSlashCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return null;
  }
  const match = trimmed.match(/^\/([a-zA-Z0-9][a-zA-Z0-9_.:-]*)(?:\s+([\s\S]*))?$/);
  if (!match) {
    return null;
  }
  return {
    name: match[1]!,
    args: (match[2] ?? "").trim(),
    raw: trimmed,
  };
}

/**
 * Expands a markdown command template with `$ARGUMENTS` and positional `$1`, `$2`, ...
 * placeholders. If `$ARGUMENTS` is absent and `args` is non-empty, appends `args`.
 */
export function expandSlashCommandTemplate(
  template: string,
  args: string,
): string {
  const trimmedArgs = args.trim();
  const positional = trimmedArgs ? trimmedArgs.split(/\s+/) : [];
  let hadPlaceholder = false;

  let expanded = template.replace(/\$ARGUMENTS\b/g, () => {
    hadPlaceholder = true;
    return trimmedArgs;
  });

  expanded = expanded.replace(/\$([1-9][0-9]*)\b/g, (_match, idxStr: string) => {
    hadPlaceholder = true;
    const idx = Number.parseInt(idxStr, 10) - 1;
    return positional[idx] ?? "";
  });

  if (!hadPlaceholder && trimmedArgs.length > 0) {
    return `${expanded.trim()}\n\n${trimmedArgs}`;
  }
  return expanded.trim();
}

/**
 * Stateful slash-command registry unifying built-in commands, markdown-backed
 * user/project commands, and plugin-registered commands.
 */
export class SlashCommandRegistry {
  private readonly commands = new Map<string, SlashCommandDefinition>();
  private readonly aliases = new Map<string, string>();

  constructor(options?: {
    workspaceDir?: string;
    homeDir?: string;
    includeBuiltins?: boolean;
  }) {
    if (options) {
      this.reload(options);
    } else {
      for (const def of BUILTIN_SLASH_COMMANDS) {
        this.register(def);
      }
    }
  }

  register(def: SlashCommandDefinition): void {
    const key = def.name.toLowerCase();
    this.commands.set(key, def);
    if (def.aliases) {
      for (const alias of def.aliases) {
        this.aliases.set(alias.toLowerCase(), key);
      }
    }
  }

  reload(options?: {
    workspaceDir?: string;
    homeDir?: string;
    includeBuiltins?: boolean;
  }): SlashCommandDefinition[] {
    this.commands.clear();
    this.aliases.clear();
    const discovered = discoverSlashCommands(options);
    for (const def of discovered) {
      this.register(def);
    }
    return discovered;
  }

  get(name: string): SlashCommandDefinition | undefined {
    const normalized = name.replace(/^\//, "").toLowerCase();
    const direct = this.commands.get(normalized);
    if (direct) return direct;
    const target = this.aliases.get(normalized);
    return target ? this.commands.get(target) : undefined;
  }

  list(filter?: { query?: string; source?: SlashCommandSource }): SlashCommandDefinition[] {
    const q = filter?.query?.replace(/^\//, "").trim().toLowerCase() ?? "";
    return Array.from(this.commands.values())
      .filter((cmd) => {
        if (filter?.source && cmd.source !== filter.source) return false;
        if (!q) return true;
        return (
          cmd.name.toLowerCase().includes(q) ||
          cmd.description.toLowerCase().includes(q) ||
          (cmd.aliases?.some((a) => a.toLowerCase().includes(q)) ?? false)
        );
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Attempts to expand a markdown-backed slash command invocation into its
   * final prompt text. Returns `null` for non-slash inputs, unknown commands,
   * or built-in commands without a template.
   */
  expand(input: string): ExpandedSlashCommand | null {
    const parsed = parseSlashInvocation(input);
    if (!parsed) return null;
    const cmd = this.get(parsed.name);
    if (!cmd || cmd.template === undefined) {
      return null;
    }
    return {
      command: cmd,
      args: parsed.args,
      prompt: expandSlashCommandTemplate(cmd.template, parsed.args),
    };
  }
}
