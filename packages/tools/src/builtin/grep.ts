import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  classifyPath,
  type PathGuardOptions,
} from "@harness/sandbox";
import { z } from "zod";
import { shouldIgnoreDefaultDir } from "../stream-utils";
import { defineTool } from "../tool";
import { assertPathAuthorized, type PathAccessAuthorizer } from "./read";

const DEFAULT_GREP_MAX_RESULTS = 200;
const MAX_LINE_LENGTH = 500;
const MAX_FALLBACK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_FILES = 10_000;
const MAX_JS_REGEX_LENGTH = 512;
const MAX_JS_REGEX_QUANTIFIERS = 20;

/**
 * Heuristic ReDoS guard for JS fallback RegExp compilation: rejects overly long
 * patterns, nested quantifiers such as `(a+)+`, quantified alternations inside
 * quantified groups `(a|a)+`, and excessive wildcard repetitions.
 */
export function isUnsafeRegexPattern(pattern: string): boolean {
  if (pattern.length > MAX_JS_REGEX_LENGTH) {
    return true;
  }

  let escaped = false;
  let inCharClass = false;
  let quantifiers = 0;
  let wildcardDots = 0;
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasAlternation = true;
      }
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const next = pattern[i + 1];
      const nextIsQuantifier =
        next === "+" || next === "*" || next === "{" || next === "?";
      if (closed && nextIsQuantifier && next !== "?") {
        if (closed.hasQuantifier || closed.hasAlternation) {
          return true;
        }
      }
      if (closed && groupStack.length > 0 && (closed.hasQuantifier || nextIsQuantifier)) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "." && (pattern[i + 1] === "*" || pattern[i + 1] === "+")) {
      wildcardDots += 1;
      if (wildcardDots > 2) {
        return true;
      }
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      quantifiers += 1;
      if (quantifiers > MAX_JS_REGEX_QUANTIFIERS) {
        return true;
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifier = true;
      }
    }
  }

  return false;
}

export const grepInputSchema = z.object({
  pattern: z.string().min(1),
  path: z.string().optional(),
  glob: z.string().optional(),
  caseSensitive: z.boolean().optional(),
  literal: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(5_000).optional(),
  includeIgnored: z.boolean().optional(),
});

export interface GrepMatch {
  path: string;
  line: number;
  column: number;
  text: string;
}

export interface GrepToolOutput {
  matches: GrepMatch[];
  count: number;
  truncated: boolean;
  engine?: "rg" | "fallback";
  usedFixedStringsFallback?: boolean;
}

export interface CreateGrepToolOptions {
  /** Override `rg` binary path (`null` forces bounded pure-JS fallback). */
  rgPath?: string | null;
  pathGuardOptions?: PathGuardOptions;
  authorizePath?: PathAccessAuthorizer;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function clampLine(text: string): string {
  const clean = text.replace(/\r?\n$/, "");
  if (clean.length <= MAX_LINE_LENGTH) {
    return clean;
  }
  return `${clean.slice(0, MAX_LINE_LENGTH)}...`;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

async function loadSimpleGitignoreMatchers(rootDir: string): Promise<RegExp[]> {
  const gitignorePath = join(rootDir, ".gitignore");
  try {
    const raw = await readFile(gitignorePath, "utf8");
    const matchers: RegExp[] = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("!")) {
        continue;
      }
      const stripped = line.replace(/^\/+/, "").replace(/\/+$/, "");
      if (!stripped) {
        continue;
      }
      const escaped = stripped
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*/g, "___GLOBSTAR___")
        .replace(/\*/g, "[^/]*")
        .replace(/___GLOBSTAR___/g, ".*");
      const anchored = line.startsWith("/");
      const prefix = anchored ? "^" : "(^|/)";
      matchers.push(new RegExp(`${prefix}${escaped}(/|$)`));
    }
    return matchers;
  } catch {
    return [];
  }
}

interface RgJsonMatchMessage {
  type: "match";
  data: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: Array<{ start?: number }>;
  };
}

interface RgExecResult {
  matches: GrepMatch[];
  truncated: boolean;
  exitCode: number;
  stderr: string;
}

async function runRipgrep(params: {
  rgBin: string;
  workspaceDir: string;
  targetRoot: string;
  pattern: string;
  glob?: string;
  caseSensitive: boolean;
  fixedStrings: boolean;
  includeIgnored: boolean;
  maxResults: number;
  abortSignal: AbortSignal;
  isSafePath: (absPath: string) => boolean;
}): Promise<RgExecResult> {
  const args: string[] = [
    params.rgBin,
    "--json",
    "--max-filesize",
    "2M",
    "--max-columns",
    String(MAX_LINE_LENGTH),
    "--max-columns-preview",
  ];

  if (params.includeIgnored) {
    args.push("--no-ignore");
  } else {
    args.push("--no-require-git");
  }
  if (!params.caseSensitive) {
    args.push("-i");
  }
  if (params.fixedStrings) {
    args.push("--fixed-strings");
  }
  if (!params.glob?.includes(".git")) {
    args.push("--glob", "!.git/**");
  }
  if (params.glob) {
    args.push("--glob", params.glob);
  }
  args.push("--", params.pattern, params.targetRoot);

  const proc = Bun.spawn(args, {
    cwd: params.workspaceDir,
    stdout: "pipe",
    stderr: "pipe",
  });

  const onAbort = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited
    }
  };
  params.abortSignal.addEventListener("abort", onAbort, { once: true });

  const matches: GrepMatch[] = [];
  let truncated = false;
  let killedEarly = false;

  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const processLine = (line: string) => {
    if (!line.trim() || truncated) {
      return;
    }
    let parsed: RgJsonMatchMessage | { type?: string };
    try {
      parsed = JSON.parse(line) as RgJsonMatchMessage | { type?: string };
    } catch {
      return;
    }
    if (parsed.type !== "match") {
      return;
    }
    const data = (parsed as RgJsonMatchMessage).data;
    const rawPath = data.path?.text;
    const lineNum = data.line_number;
    if (!rawPath || typeof lineNum !== "number") {
      return;
    }
    const absPath = isAbsolute(rawPath)
      ? rawPath
      : resolve(params.workspaceDir, rawPath);
    if (!params.isSafePath(absPath)) {
      return;
    }
    const displayPath = relative(params.workspaceDir, absPath) || absPath;
    if (shouldIgnoreDefaultDir(displayPath, params.glob ?? "")) {
      return;
    }
    const lineText = clampLine(data.lines?.text ?? "");
    const col = (data.submatches?.[0]?.start ?? 0) + 1;

    if (matches.length >= params.maxResults) {
      truncated = true;
      killedEarly = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore
      }
      return;
    }

    matches.push({
      path: displayPath,
      line: lineNum,
      column: col,
      text: lineText,
    });
  };

  try {
    const stderrPromise = new Response(proc.stderr).text();
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        if (killedEarly) {
          break;
        }
        newlineIdx = buffer.indexOf("\n");
      }
      if (killedEarly) {
        break;
      }
    }
    buffer += decoder.decode();
    if (!killedEarly && buffer.trim().length > 0) {
      processLine(buffer);
    }

    try {
      await reader.cancel();
    } catch {
      // Already closed
    }

    const [stderr, exitCode] = await Promise.all([stderrPromise, proc.exited]);
    if (params.abortSignal.aborted) {
      throw new Error("grep aborted");
    }

    return {
      matches,
      truncated,
      exitCode: killedEarly ? 0 : exitCode,
      stderr,
    };
  } finally {
    reader.releaseLock();
    params.abortSignal.removeEventListener("abort", onAbort);
  }
}

export function createGrepTool(options?: CreateGrepToolOptions) {
  return defineTool({
    name: "grep",
    description:
      "Search text files in the workspace using ripgrep (`rg --json`) honoring `.gitignore` and PathGuard boundaries, with automatic `--fixed-strings` fallback for invalid regexes.",
    inputSchema: grepInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<GrepToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("grep aborted");
      }

      const targetRoot = input.path
        ? resolve(context.workspaceDir, input.path)
        : context.workspaceDir;

      const rootCheck = classifyPath(
        targetRoot,
        context.workspaceDir,
        options?.pathGuardOptions,
      );
      await assertPathAuthorized(
        rootCheck,
        "search",
        context,
        options?.authorizePath,
      );

      const maxResults = input.maxResults ?? DEFAULT_GREP_MAX_RESULTS;
      const caseSensitive = input.caseSensitive ?? true;
      const includeIgnored = input.includeIgnored ?? false;
      const isSafePath = (absPath: string): boolean => {
        if (absPath === targetRoot && rootCheck.zone !== "workspace") {
          // Target root itself was explicitly authorized above
          return true;
        }
        return (
          classifyPath(
            absPath,
            context.workspaceDir,
            options?.pathGuardOptions,
          ).zone === "workspace"
        );
      };

      const rgBin =
        options?.rgPath !== undefined ? options.rgPath : Bun.which("rg");

      if (rgBin) {
        const firstTry = await runRipgrep({
          rgBin,
          workspaceDir: context.workspaceDir,
          targetRoot,
          pattern: input.pattern,
          glob: input.glob,
          caseSensitive,
          fixedStrings: input.literal ?? false,
          includeIgnored,
          maxResults,
          abortSignal: context.abortSignal,
          isSafePath,
        });

        // Automatic --fixed-strings fallback on regex compilation error (rg exit code 2).
        if (!input.literal && firstTry.exitCode === 2) {
          const retry = await runRipgrep({
            rgBin,
            workspaceDir: context.workspaceDir,
            targetRoot,
            pattern: input.pattern,
            glob: input.glob,
            caseSensitive,
            fixedStrings: true,
            includeIgnored,
            maxResults,
            abortSignal: context.abortSignal,
            isSafePath,
          });
          return {
            matches: retry.matches,
            count: retry.matches.length,
            truncated: retry.truncated,
            engine: "rg",
            usedFixedStringsFallback: true,
          };
        }

        return {
          matches: firstTry.matches,
          count: firstTry.matches.length,
          truncated: firstTry.truncated,
          engine: "rg",
          usedFixedStringsFallback: false,
        };
      }

      // Bounded pure-JS fallback when `rg` binary is unavailable.
      const flags = caseSensitive ? "" : "i";
      let usedFixedStringsFallback = false;
      let regex: RegExp;
      if (input.literal) {
        regex = new RegExp(escapeRegExp(input.pattern), flags);
      } else if (isUnsafeRegexPattern(input.pattern)) {
        usedFixedStringsFallback = true;
        regex = new RegExp(escapeRegExp(input.pattern), flags);
      } else {
        try {
          regex = new RegExp(input.pattern, flags);
        } catch {
          usedFixedStringsFallback = true;
          regex = new RegExp(escapeRegExp(input.pattern), flags);
        }
      }

      const targetStat = await stat(targetRoot);
      const fileEntries: Array<{ absPath: string; displayPath: string }> = [];

      if (targetStat.isFile()) {
        if (isSafePath(targetRoot)) {
          fileEntries.push({
            absPath: targetRoot,
            displayPath:
              relative(context.workspaceDir, targetRoot) || targetRoot,
          });
        }
      } else {
        const ignoreMatchers = includeIgnored
          ? []
          : await loadSimpleGitignoreMatchers(targetRoot);
        const globPattern = input.glob ?? "**/*";
        const scanner = new Bun.Glob(globPattern);
        for await (const rel of scanner.scan({
          cwd: targetRoot,
          dot: false,
          onlyFiles: true,
        })) {
          if (context.abortSignal.aborted) {
            throw new Error("grep aborted");
          }
          if (fileEntries.length >= MAX_FALLBACK_FILES) {
            break;
          }
          if (shouldIgnoreDefaultDir(rel, globPattern)) {
            continue;
          }
          const posixRel = rel.replace(/\\/g, "/");
          if (ignoreMatchers.some((re) => re.test(posixRel))) {
            continue;
          }
          const absPath = join(targetRoot, rel);
          if (!isSafePath(absPath)) {
            continue;
          }
          fileEntries.push({
            absPath,
            displayPath: relative(context.workspaceDir, absPath),
          });
        }
        fileEntries.sort((a, b) => a.displayPath.localeCompare(b.displayPath));
      }

      const matches: GrepMatch[] = [];
      let truncated = false;

      for (const entry of fileEntries) {
        if (context.abortSignal.aborted) {
          throw new Error("grep aborted");
        }
        try {
          const st = await stat(entry.absPath);
          if (st.size > MAX_FALLBACK_FILE_BYTES) {
            continue;
          }
        } catch {
          continue;
        }
        const raw = await readFile(entry.absPath);
        if (isBinaryBuffer(raw)) {
          continue;
        }
        const lines = raw.toString("utf8").split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx += 1) {
          const lineText = lines[idx]!;
          const m = regex.exec(lineText);
          if (m) {
            matches.push({
              path: entry.displayPath,
              line: idx + 1,
              column: m.index + 1,
              text: clampLine(lineText),
            });
            if (matches.length >= maxResults) {
              truncated = true;
              break;
            }
          }
        }
        if (truncated) {
          break;
        }
      }

      return {
        matches,
        count: matches.length,
        truncated,
        engine: "fallback",
        usedFixedStringsFallback,
      };
    },
  });
}
