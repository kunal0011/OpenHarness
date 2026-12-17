/** Semantic interpretation of a shell command exit code. */
export interface CommandSemanticResult {
  ok: boolean;
  isError: boolean;
  semanticNote?: string;
}

const SEARCH_COMMANDS = new Set(["grep", "egrep", "fgrep", "rg", "ag"]);
const DIFF_COMMANDS = new Set(["diff", "cmp"]);
const TEST_COMMANDS = new Set(["test", "[", "[["]);
const WRAPPER_COMMANDS = new Set(["command", "env", "time", "nice", "nohup"]);

/**
 * Extracts the trailing pipeline/command segment tokens while ignoring leading
 * environment variable assignments (`FOO=bar`) and thin wrappers (`command`, `env`).
 */
function extractPrimaryCommandTokens(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) {
    return [];
  }

  // Split on top-level command separators (`;`, `&&`, `||`, `|`) outside quotes
  const segments: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      current += ch;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const next = trimmed[i + 1];
      if (ch === ";") {
        segments.push(current);
        current = "";
        continue;
      }
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        segments.push(current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === "|") {
        segments.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    segments.push(current);
  }

  const lastSegment = segments[segments.length - 1]?.trim() ?? "";
  if (!lastSegment) {
    return [];
  }

  const rawTokens = lastSegment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  const tokens: string[] = [];
  let skippingPrefix = true;
  for (const raw of rawTokens) {
    const unquoted = raw.replace(/^(['"])(.*)\1$/, "$2");
    if (skippingPrefix) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(unquoted)) {
        continue;
      }
      const base = unquoted.split("/").pop() ?? unquoted;
      if (WRAPPER_COMMANDS.has(base)) {
        continue;
      }
      skippingPrefix = false;
    }
    tokens.push(unquoted);
  }
  return tokens;
}

/**
 * Classifies common POSIX benign non-zero exit codes (`grep`/`rg` = 1, `diff`/`cmp` = 1,
 * `git diff --exit-code` = 1, `test`/`[` = 1) as neutral outcomes (`ok: true, isError: false`)
 * with an explanatory `semanticNote` rather than hard tool failures.
 */
export function interpretCommandExitCode(
  command: string,
  exitCode: number,
): CommandSemanticResult {
  if (exitCode === 0) {
    return { ok: true, isError: false };
  }

  const tokens = extractPrimaryCommandTokens(command);
  if (tokens.length === 0) {
    return { ok: false, isError: true };
  }

  const bin = (tokens[0]!.split("/").pop() ?? tokens[0]!).toLowerCase();

  if (SEARCH_COMMANDS.has(bin) && exitCode === 1) {
    return {
      ok: true,
      isError: false,
      semanticNote: "No matches found (exit 1)",
    };
  }

  if (DIFF_COMMANDS.has(bin) && exitCode === 1) {
    return {
      ok: true,
      isError: false,
      semanticNote: "Differences found (exit 1)",
    };
  }

  if (bin === "git" && exitCode === 1) {
    const hasDiff = tokens.includes("diff");
    const hasExitCodeFlag =
      tokens.includes("--exit-code") || tokens.includes("--quiet");
    if (hasDiff && hasExitCodeFlag) {
      return {
        ok: true,
        isError: false,
        semanticNote: "Differences found (exit 1)",
      };
    }
  }

  if (TEST_COMMANDS.has(bin) && exitCode === 1) {
    return {
      ok: true,
      isError: false,
      semanticNote: "Condition evaluated false (exit 1)",
    };
  }

  return { ok: false, isError: true };
}
