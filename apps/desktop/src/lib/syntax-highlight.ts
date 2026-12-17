/**
 * Fast, offline-safe, zero-CDN syntax tokenizer for fenced Markdown code blocks (E09-S03).
 *
 * Works deterministically in SSR (`renderToStaticMarkup`), Vite dev, and packaged
 * Electron `file://` builds without external WASM/CDN fetches. Uses CSS token
 * classes (`.tok-keyword`, `.tok-string`, `.tok-comment`, `.tok-number`,
 * `.tok-type`, `.tok-fn`, `.tok-op`) styled from our OKLCH palette in `styles.css`.
 */

export type SyntaxTokenType =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "type"
  | "fn"
  | "punctuation";

export interface SyntaxToken {
  type: SyntaxTokenType;
  value: string;
}

const LANGUAGE_KEYWORDS: Record<string, ReadonlySet<string>> = {
  ts: new Set([
    "import", "export", "from", "const", "let", "var", "function", "return",
    "if", "else", "for", "while", "switch", "case", "default", "break", "continue",
    "try", "catch", "finally", "throw", "new", "async", "await", "class", "extends",
    "implements", "interface", "type", "enum", "public", "private", "protected",
    "readonly", "as", "typeof", "keyof", "in", "of", "true", "false", "null", "undefined",
  ]),
  py: new Set([
    "import", "from", "as", "def", "class", "return", "if", "elif", "else", "for",
    "while", "in", "not", "and", "or", "try", "except", "finally", "raise", "with",
    "yield", "async", "await", "lambda", "pass", "break", "continue", "True", "False", "None",
  ]),
  rs: new Set([
    "use", "mod", "pub", "fn", "let", "mut", "const", "struct", "enum", "impl",
    "trait", "for", "while", "loop", "if", "else", "match", "return", "async",
    "await", "move", "ref", "where", "type", "true", "false", "Self", "self",
  ]),
  go: new Set([
    "package", "import", "func", "var", "const", "type", "struct", "interface",
    "return", "if", "else", "for", "range", "switch", "case", "default", "go",
    "defer", "select", "chan", "map", "true", "false", "nil",
  ]),
  sh: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while",
    "case", "esac", "function", "export", "local", "return", "exit", "echo",
    "cd", "pwd", "ls", "rg", "git", "bun", "bunx", "curl", "mkdir", "rm", "cp", "mv",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
    "DELETE", "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT",
    "INNER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "AS", "AND", "OR", "NOT", "NULL",
  ]),
};

function canonicalLanguage(raw?: string): string {
  const lang = (raw ?? "").trim().toLowerCase();
  if (["ts", "tsx", "typescript", "js", "jsx", "javascript", "mjs", "cjs"].includes(lang)) {
    return "ts";
  }
  if (["py", "python"].includes(lang)) return "py";
  if (["rs", "rust"].includes(lang)) return "rs";
  if (["go", "golang"].includes(lang)) return "go";
  if (["sh", "bash", "zsh", "shell"].includes(lang)) return "sh";
  if (["json", "jsonc"].includes(lang)) return "json";
  if (["sql", "sqlite", "postgres"].includes(lang)) return "sql";
  return lang || "plain";
}

export function tokenizeCode(code: string, language?: string): SyntaxToken[] {
  const lang = canonicalLanguage(language);
  const keywords = LANGUAGE_KEYWORDS[lang];
  const hashComment = lang === "py" || lang === "sh";
  const tokens: SyntaxToken[] = [];

  let i = 0;
  const n = code.length;
  const push = (type: SyntaxTokenType, value: string) => {
    if (!value) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === type) {
      prev.value += value;
    } else {
      tokens.push({ type, value });
    }
  };

  while (i < n) {
    const ch = code[i]!;
    const next = code[i + 1];

    // Line comments
    if (
      (ch === "/" && next === "/" && !hashComment) ||
      (ch === "#" && hashComment) ||
      (ch === "-" && next === "-" && lang === "sql")
    ) {
      let end = code.indexOf("\n", i);
      if (end === -1) end = n;
      push("comment", code.slice(i, end));
      i = end;
      continue;
    }

    // Block comments /* ... */
    if (ch === "/" && next === "*" && !hashComment) {
      const end = code.indexOf("*/", i + 2);
      const sliceEnd = end === -1 ? n : end + 2;
      push("comment", code.slice(i, sliceEnd));
      i = sliceEnd;
      continue;
    }

    // Strings ("...", '...', `...`)
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      push("string", code.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]!))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObB._]/.test(code[j]!)) {
        j += 1;
      }
      push("number", code.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords / types / functions
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$-]/.test(code[j]!) && (lang === "sh" || code[j] !== "-")) {
        j += 1;
      }
      const word = code.slice(i, j);
      if (
        keywords &&
        (keywords.has(word) || (lang === "sql" && keywords.has(word.toUpperCase())))
      ) {
        push("keyword", word);
      } else if (lang === "json" && (word === "true" || word === "false" || word === "null")) {
        push("keyword", word);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        push("type", word);
      } else if (code[j] === "(") {
        push("fn", word);
      } else {
        push("plain", word);
      }
      i = j;
      continue;
    }

    // Punctuation
    if (/[{}()[\].,;:?<>!=+\-*/%&|^~]/.test(ch)) {
      push("punctuation", ch);
      i += 1;
      continue;
    }

    push("plain", ch);
    i += 1;
  }

  return tokens;
}

type ShikiHighlighter = import("shiki").HighlighterGeneric<any, any>;

let shikiHighlighterPromise: Promise<ShikiHighlighter> | null = null;
const loadedShikiLangs = new Set<string>(["typescript", "javascript", "json", "bash", "python", "markdown"]);

async function getShikiHighlighter(): Promise<ShikiHighlighter> {
  if (!shikiHighlighterPromise) {
    shikiHighlighterPromise = import("shiki/bundle/web").then((shiki) =>
      shiki.createHighlighter({
        themes: ["github-dark", "github-light"],
        langs: Array.from(loadedShikiLangs),
      }),
    );
  }
  return shikiHighlighterPromise;
}

/**
 * Lazy-loads Shiki on demand in renderer environments (`V4-E07-S03`), falling back
 * cleanly to deterministic CSS-class tokenization if Shiki is unavailable or in SSR.
 */
export async function highlightCodeAsync(
  code: string,
  language?: string,
  appearance: "dark" | "light" = "dark",
): Promise<string | null> {
  if (typeof window === "undefined") {
    return null;
  }
  const lang = canonicalLanguage(language);
  const shikiLang =
    lang === "ts"
      ? "typescript"
      : lang === "py"
        ? "python"
        : lang === "sh"
          ? "bash"
          : lang === "rs"
            ? "rust"
            : lang;

  try {
    const highlighter = await getShikiHighlighter();
    if (shikiLang && shikiLang !== "plain" && !loadedShikiLangs.has(shikiLang)) {
      try {
        await highlighter.loadLanguage(shikiLang as Parameters<ShikiHighlighter["loadLanguage"]>[0]);
        loadedShikiLangs.add(shikiLang);
      } catch {
        // Unsupported language falls back to text
      }
    }
    const effectiveLang = loadedShikiLangs.has(shikiLang) ? shikiLang : "text";
    return highlighter.codeToHtml(code, {
      lang: effectiveLang,
      theme: appearance === "light" ? "github-light" : "github-dark",
    });
  } catch {
    return null;
  }
}
