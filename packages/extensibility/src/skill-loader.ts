import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { ToolContext } from "@harness/core";
import type { PermissionEngine } from "@harness/sandbox";
import { defineTool, type ToolDefinition } from "@harness/tools";

export interface SkillLoaderOptions {
  /** Ordered root directories scanned for `<skill-name>/SKILL.md`. */
  roots: string[];
}

/** Stage 1 progressive disclosure: YAML frontmatter metadata only (no body). */
export interface SkillMetadata {
  name: string;
  description: string;
  dirPath: string;
  filePath: string;
  license?: string;
  metadata?: Record<string, string>;
}

/** Stage 2 progressive disclosure: full `SKILL.md` markdown body loaded on activation. */
export interface ActivatedSkill extends SkillMetadata {
  body: string;
}

export interface CreateSkillInput {
  name: string;
  description: string;
  body: string;
  license?: string;
  rootIndex?: number;
}

export interface UpdateSkillInput {
  name: string;
  description?: string;
  body?: string;
  license?: string;
}

interface ParsedSkillFile {
  frontmatter: Record<string, string>;
  body: string;
}

const VALID_SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/i;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseSkillMarkdown(content: string): ParsedSkillFile {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized.trim() };
  }

  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx === -1) {
    return { frontmatter: {}, body: normalized.trim() };
  }

  const rawFrontmatter = normalized.slice(4, endIdx);
  let bodyStart = endIdx + 4;
  if (normalized[bodyStart] === "\n") {
    bodyStart += 1;
  }
  const body = normalized.slice(bodyStart).trim();

  const frontmatter: Record<string, string> = {};
  for (const line of rawFrontmatter.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, colonIdx).trim();
    const value = unquoteYamlScalar(trimmed.slice(colonIdx + 1));
    if (key) {
      frontmatter[key] = value;
    }
  }

  return { frontmatter, body };
}

function formatSkillMarkdown(input: {
  name: string;
  description: string;
  body: string;
  license?: string;
}): string {
  const lines = [
    "---",
    `name: ${input.name}`,
    `description: ${input.description}`,
  ];
  if (input.license) {
    lines.push(`license: ${input.license}`);
  }
  lines.push("---", "", input.body.trim(), "");
  return lines.join("\n");
}

function collectFilesRecursive(baseDir: string, currentDir: string, out: string[]): void {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(baseDir, fullPath, out);
    } else if (entry.isFile()) {
      const rel = relative(baseDir, fullPath).split(sep).join("/");
      if (rel !== "SKILL.md") {
        out.push(rel);
      }
    }
  }
}

/**
 * 3-stage progressive disclosure loader for `SKILL.md` skills:
 * 1. `discover()`: YAML frontmatter (`name` + `description`) only
 * 2. `activate(name)`: full markdown body
 * 3. `listResources(name)` / `readResource(name, path)`: bundled scripts/assets
 */
export class SkillLoader {
  private readonly roots: string[];

  constructor(options: SkillLoaderOptions) {
    this.roots = options.roots.map((r) => resolve(r));
  }

  getRoots(): readonly string[] {
    return this.roots;
  }

  /** Stage 1: discover skills via YAML frontmatter only (no markdown body). */
  discover(): SkillMetadata[] {
    const found = new Map<string, SkillMetadata>();

    for (const root of this.roots) {
      if (!existsSync(root)) {
        continue;
      }

      const candidates: Array<{ dirPath: string; filePath: string }> = [];
      const rootSkill = join(root, "SKILL.md");
      if (existsSync(rootSkill) && statSync(rootSkill).isFile()) {
        candidates.push({ dirPath: root, filePath: rootSkill });
      }

      const entries = readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const dirPath = join(root, entry.name);
        const filePath = join(dirPath, "SKILL.md");
        if (existsSync(filePath) && statSync(filePath).isFile()) {
          candidates.push({ dirPath, filePath });
        }
      }

      for (const { dirPath, filePath } of candidates) {
        const raw = readFileSync(filePath, "utf8");
        const { frontmatter } = parseSkillMarkdown(raw);
        const name = frontmatter.name?.trim();
        const description = frontmatter.description?.trim() ?? "";
        if (!name || found.has(name)) {
          continue;
        }

        const extra: Record<string, string> = {};
        for (const [k, v] of Object.entries(frontmatter)) {
          if (k !== "name" && k !== "description" && k !== "license") {
            extra[k] = v;
          }
        }

        const meta: SkillMetadata = {
          name,
          description,
          dirPath,
          filePath,
          ...(frontmatter.license ? { license: frontmatter.license } : {}),
          ...(Object.keys(extra).length > 0 ? { metadata: extra } : {}),
        };
        found.set(name, meta);
      }
    }

    return Array.from(found.values());
  }

  /** Stage 2: load full markdown body for a discovered skill. */
  activate(name: string): ActivatedSkill | null {
    const meta = this.discover().find((s) => s.name === name);
    if (!meta) {
      return null;
    }
    const raw = readFileSync(meta.filePath, "utf8");
    const { body } = parseSkillMarkdown(raw);
    return {
      ...meta,
      body,
    };
  }

  /** Stage 3: list bundled scripts/assets within a skill directory. */
  listResources(name: string): string[] {
    const meta = this.discover().find((s) => s.name === name);
    if (!meta) {
      throw new Error(`Skill "${name}" not found`);
    }
    const resources: string[] = [];
    collectFilesRecursive(meta.dirPath, meta.dirPath, resources);
    resources.sort();
    return resources;
  }

  /** Stage 3: read a bundled resource with path traversal protection. */
  readResource(name: string, relativePath: string): string {
    const meta = this.discover().find((s) => s.name === name);
    if (!meta) {
      throw new Error(`Skill "${name}" not found`);
    }
    if (!relativePath || isAbsolute(relativePath)) {
      throw new Error(`Invalid resource path "${relativePath}"`);
    }

    const baseDir = resolve(meta.dirPath);
    const targetPath = resolve(baseDir, relativePath);
    if (targetPath !== baseDir && !targetPath.startsWith(`${baseDir}${sep}`)) {
      throw new Error(
        `Path traversal blocked for skill "${name}": "${relativePath}"`,
      );
    }
    if (!existsSync(targetPath)) {
      throw new Error(`Resource "${relativePath}" not found in skill "${name}"`);
    }

    const realBase = realpathSync(baseDir);
    const realTarget = realpathSync(targetPath);
    if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${sep}`)) {
      throw new Error(
        `Symlink path traversal blocked for skill "${name}": "${relativePath}"`,
      );
    }
    if (!statSync(realTarget).isFile()) {
      throw new Error(`Resource "${relativePath}" not found in skill "${name}"`);
    }
    return readFileSync(realTarget, "utf8");
  }

  createSkill(input: CreateSkillInput): SkillMetadata {
    if (!VALID_SKILL_NAME.test(input.name)) {
      throw new Error(`Invalid skill name "${input.name}"`);
    }
    const root = this.roots[input.rootIndex ?? 0];
    if (!root) {
      throw new Error("No skill root directory configured");
    }
    const dirPath = resolve(root, input.name);
    if (!dirPath.startsWith(`${resolve(root)}${sep}`)) {
      throw new Error(`Invalid skill directory for "${input.name}"`);
    }
    const filePath = join(dirPath, "SKILL.md");
    if (existsSync(filePath)) {
      throw new Error(`Skill "${input.name}" already exists`);
    }
    mkdirSync(dirPath, { recursive: true });
    writeFileSync(filePath, formatSkillMarkdown(input), "utf8");
    return {
      name: input.name,
      description: input.description,
      dirPath,
      filePath,
      ...(input.license ? { license: input.license } : {}),
    };
  }

  updateSkill(input: UpdateSkillInput): SkillMetadata {
    const existing = this.activate(input.name);
    if (!existing) {
      throw new Error(`Skill "${input.name}" not found`);
    }
    const nextDescription = input.description ?? existing.description;
    const nextBody = input.body ?? existing.body;
    const nextLicense = input.license ?? existing.license;

    writeFileSync(
      existing.filePath,
      formatSkillMarkdown({
        name: existing.name,
        description: nextDescription,
        body: nextBody,
        license: nextLicense,
      }),
      "utf8",
    );

    return {
      name: existing.name,
      description: nextDescription,
      dirPath: existing.dirPath,
      filePath: existing.filePath,
      ...(nextLicense ? { license: nextLicense } : {}),
    };
  }

  deleteSkill(name: string): boolean {
    const existing = this.discover().find((s) => s.name === name);
    if (!existing) {
      return false;
    }
    const resolvedDir = resolve(existing.dirPath);
    const isConfiguredRoot = this.roots.some((r) => resolve(r) === resolvedDir);
    if (isConfiguredRoot) {
      // Never delete an entire configured skills root directory; remove only SKILL.md
      rmSync(existing.filePath, { force: true });
      return true;
    }
    rmSync(existing.dirPath, { recursive: true, force: true });
    return true;
  }
}

export interface SkillWriteApprovalRequest {
  action: "create" | "update" | "delete";
  name: string;
  context: ToolContext;
}

export interface SkillManageToolOptions {
  skillLoader: SkillLoader;
  permissionEngine?: PermissionEngine;
  writeApproval?: (
    req: SkillWriteApprovalRequest,
  ) => Promise<boolean> | boolean;
}

const skillManageSchema = z.object({
  action: z.enum([
    "list",
    "activate",
    "create",
    "update",
    "delete",
    "list_resources",
    "read_resource",
  ]),
  name: z.string().optional(),
  description: z.string().optional(),
  body: z.string().optional(),
  license: z.string().optional(),
  resourcePath: z.string().optional(),
});

export type SkillManageInput = z.infer<typeof skillManageSchema>;

export interface SkillManageResult {
  ok: boolean;
  skills?: SkillMetadata[];
  skill?: ActivatedSkill | SkillMetadata | null;
  resources?: string[];
  content?: string;
  deleted?: boolean;
}

/**
 * Creates the fail-closed `skill_manage` tool gated by `PermissionEngine`
 * and `writeApproval` for mutating actions (`create`, `update`, `delete`).
 */
export function createSkillManageTool(
  options: SkillManageToolOptions,
): ToolDefinition<typeof skillManageSchema, SkillManageResult> {
  const { skillLoader, permissionEngine, writeApproval } = options;

  const ensureWriteApproved = async (
    action: "create" | "update" | "delete",
    name: string,
    input: SkillManageInput,
    context: ToolContext,
  ): Promise<void> => {
    const decision = permissionEngine
      ? permissionEngine.evaluate(
          { name: "skill_manage", permission: "ask" },
          input as Record<string, unknown>,
          context.permissionCeiling,
        )
      : context.permissionCeiling === "deny"
        ? "deny"
        : "ask";

    if (decision === "deny") {
      throw new Error(`Permission denied for skill_manage "${action}" on "${name}"`);
    }

    if (decision === "ask") {
      if (!writeApproval) {
        throw new Error(
          `Write approval required for skill_manage "${action}" on "${name}" (fail-closed)`,
        );
      }
      const approved = await writeApproval({ action, name, context });
      if (!approved) {
        throw new Error(
          `Write approval rejected for skill_manage "${action}" on "${name}"`,
        );
      }
    }
  };

  return defineTool({
    name: "skill_manage",
    description:
      "Discover, activate, inspect resources, or manage SKILL.md skills (mutations require approval).",
    inputSchema: skillManageSchema,
    permission: "ask",
    isReadOnly: false,
    isConcurrencySafe: false,
    async execute(input, context): Promise<SkillManageResult> {
      switch (input.action) {
        case "list":
          return { ok: true, skills: skillLoader.discover() };

        case "activate": {
          if (!input.name) {
            throw new Error('skill_manage "activate" requires "name"');
          }
          return { ok: true, skill: skillLoader.activate(input.name) };
        }

        case "list_resources": {
          if (!input.name) {
            throw new Error('skill_manage "list_resources" requires "name"');
          }
          return { ok: true, resources: skillLoader.listResources(input.name) };
        }

        case "read_resource": {
          if (!input.name || !input.resourcePath) {
            throw new Error(
              'skill_manage "read_resource" requires "name" and "resourcePath"',
            );
          }
          return {
            ok: true,
            content: skillLoader.readResource(input.name, input.resourcePath),
          };
        }

        case "create": {
          if (!input.name || !input.description || !input.body) {
            throw new Error(
              'skill_manage "create" requires "name", "description", and "body"',
            );
          }
          await ensureWriteApproved("create", input.name, input, context);
          const skill = skillLoader.createSkill({
            name: input.name,
            description: input.description,
            body: input.body,
            license: input.license,
          });
          return { ok: true, skill };
        }

        case "update": {
          if (!input.name) {
            throw new Error('skill_manage "update" requires "name"');
          }
          await ensureWriteApproved("update", input.name, input, context);
          const skill = skillLoader.updateSkill({
            name: input.name,
            description: input.description,
            body: input.body,
            license: input.license,
          });
          return { ok: true, skill };
        }

        case "delete": {
          if (!input.name) {
            throw new Error('skill_manage "delete" requires "name"');
          }
          await ensureWriteApproved("delete", input.name, input, context);
          const deleted = skillLoader.deleteSkill(input.name);
          return { ok: true, deleted };
        }
      }
    },
  });
}
