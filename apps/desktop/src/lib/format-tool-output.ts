export interface FormattedToolOutput {
  /** Human-readable multi-line text ready for display (never raw escaped JSON blobs). */
  text: string;
  /** Optional subtle metadata header (e.g. "18 files", "mcp:oss-memory", "3/3 steps"). */
  meta?: string;
}

function unescapeJsonStringFragment(raw: string): string {
  return raw
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/\\\\/g, "\\");
}

function unwrapExternalContent(raw: string): {
  inner: string;
  source?: string;
} {
  const match = raw
    .trim()
    .match(
      /^<untrusted_external_content(?:\s+source="([^"]+)")?\s*>([\s\S]*?)<\/untrusted_external_content>$/i,
    );
  if (!match) {
    return { inner: raw };
  }
  return {
    source: match[1],
    inner: (match[2] ?? "").trim(),
  };
}

/**
 * Formats raw tool output into clean, human-readable text modeled after
 * Claude Code / Codex / OpenCode tool renderers:
 * - Unwraps `<untrusted_external_content>` tags into a clean metadata badge.
 * - Extracts unescaped `stdout`/`stderr`, file `content`, `grep` matches, `glob` files,
 *   `update_plan` checklists, `ToolSearch` results, and `skill_manage`/`activate_skill` bodies.
 * - Pretty-prints generic JSON payloads (`JSON.stringify(..., null, 2)`) and gracefully
 *   unescapes truncated JSON fragments so users never see ugly `\n` / `\"` / `\/` blobs.
 */
export function formatToolOutputForDisplay(
  toolName: string,
  rawOutput: string,
): FormattedToolOutput {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return { text: "" };
  }

  const { inner, source } = unwrapExternalContent(trimmed);
  const lower = toolName.toLowerCase();

  if (inner.startsWith("{") || inner.startsWith("[")) {
    try {
      const parsed = JSON.parse(inner) as unknown;

      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;

        // 1. Shell / exec output ({ stdout, stderr, exitCode })
        if (
          typeof obj.stdout === "string" ||
          typeof obj.stderr === "string"
        ) {
          const parts: string[] = [];
          if (typeof obj.stdout === "string" && obj.stdout.length > 0) {
            parts.push(obj.stdout.replace(/\r\n/g, "\n").trimEnd());
          }
          if (typeof obj.stderr === "string" && obj.stderr.length > 0) {
            parts.push(
              `[stderr]\n${obj.stderr.replace(/\r\n/g, "\n").trimEnd()}`,
            );
          }
          const exitCode =
            typeof obj.exitCode === "number" ? obj.exitCode : undefined;
          const metaParts: string[] = [];
          if (source) metaParts.push(source);
          if (exitCode !== undefined) metaParts.push(`exit ${exitCode}`);
          if (obj.timedOut === true) metaParts.push("timed out");
          return {
            text:
              parts.join("\n\n") ||
              (exitCode !== undefined
                ? `Command finished (exit code ${exitCode})`
                : "(no output)"),
            meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
          };
        }

        // 2. File read / read_tool_result / activate_skill ({ content / body })
        if (
          typeof obj.content === "string" ||
          typeof obj.body === "string"
        ) {
          const body = (
            typeof obj.content === "string" ? obj.content : (obj.body as string)
          ).replace(/\r\n/g, "\n");
          const metaParts: string[] = [];
          if (source) metaParts.push(source);
          if (typeof obj.path === "string") metaParts.push(obj.path);
          if (typeof obj.name === "string") metaParts.push(obj.name);
          if (typeof obj.totalLines === "number") {
            metaParts.push(`${obj.totalLines} lines`);
          } else if (typeof obj.totalBytes === "number") {
            metaParts.push(`${obj.totalBytes.toLocaleString()} bytes`);
          }
          if (obj.truncated === true || obj.hasMore === true) {
            metaParts.push("truncated");
          }
          return {
            text: body,
            meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
          };
        }

        // 3. Grep matches ({ matches: [{ path, line, text }] })
        if (Array.isArray(obj.matches)) {
          const lines: string[] = [];
          for (const m of obj.matches) {
            if (m && typeof m === "object") {
              const rec = m as Record<string, unknown>;
              const p = typeof rec.path === "string" ? rec.path : "";
              const ln =
                typeof rec.line === "number" ? `:${rec.line}` : "";
              const txt =
                typeof rec.text === "string"
                  ? rec.text.trim()
                  : typeof rec.lineText === "string"
                    ? rec.lineText.trim()
                    : "";
              lines.push(p ? `${p}${ln}  ${txt}` : txt);
            } else if (typeof m === "string") {
              lines.push(m);
            }
          }
          const total =
            typeof obj.totalMatched === "number"
              ? obj.totalMatched
              : lines.length;
          return {
            text: lines.length > 0 ? lines.join("\n") : "No matches found.",
            meta: `${total} match${total === 1 ? "" : "es"}${
              obj.truncated ? " · truncated" : ""
            }`,
          };
        }

        // 4. Glob / file listing ({ files: string[] })
        if (Array.isArray(obj.files)) {
          const files = obj.files.filter((f): f is string => typeof f === "string");
          const total =
            typeof obj.totalMatched === "number"
              ? obj.totalMatched
              : typeof obj.count === "number"
                ? obj.count
                : files.length;
          return {
            text: files.length > 0 ? files.join("\n") : "No files matched.",
            meta: `${total} file${total === 1 ? "" : "s"}${
              obj.truncated ? " · truncated" : ""
            }`,
          };
        }

        // 5. Plan updates ({ steps: [{ title, status }] })
        if (
          (lower === "update_plan" || Array.isArray(obj.steps)) &&
          Array.isArray(obj.steps)
        ) {
          const lines: string[] = [];
          let doneCount = 0;
          for (const step of obj.steps) {
            if (step && typeof step === "object") {
              const rec = step as Record<string, unknown>;
              const st = String(rec.status ?? "pending");
              const title = String(rec.title ?? "");
              if (st === "done") doneCount += 1;
              const mark =
                st === "done"
                  ? "[x]"
                  : st === "in_progress"
                    ? "[~]"
                    : st === "failed"
                      ? "[!]"
                      : st === "skipped"
                        ? "[-]"
                        : "[ ]";
              lines.push(`${mark} ${title}`);
            }
          }
          return {
            text: lines.join("\n"),
            meta: `${doneCount}/${obj.steps.length} done`,
          };
        }

        // 6. Skill list ({ skills: [{ name, description }] })
        if (Array.isArray(obj.skills)) {
          const lines = obj.skills
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
            .map((s) =>
              s.description
                ? `${String(s.name)} — ${String(s.description)}`
                : String(s.name),
            );
          return {
            text: lines.join("\n") || "No skills found.",
            meta: `${lines.length} skill${lines.length === 1 ? "" : "s"}`,
          };
        }

        // 7. ToolSearch ({ tools / activated / matches })
        if (
          lower === "toolsearch" ||
          lower === "tool_search"
        ) {
          const list = Array.isArray(obj.tools)
            ? obj.tools
            : Array.isArray(obj.activated)
              ? obj.activated
              : [];
          if (list.length > 0) {
            const lines = list.map((t) => {
              if (typeof t === "string") return t;
              if (t && typeof t === "object") {
                const rec = t as Record<string, unknown>;
                return rec.description
                  ? `${String(rec.name)} — ${String(rec.description)}`
                  : String(rec.name ?? "");
              }
              return String(t);
            });
            return {
              text: lines.join("\n"),
              meta: `${lines.length} tool${lines.length === 1 ? "" : "s"}`,
            };
          }
        }

        // 8. MCP content array ({ content: [{ type: "text", text: "..." }] })
        if (Array.isArray(obj.content)) {
          const textParts = obj.content
            .filter(
              (p): p is Record<string, unknown> =>
                Boolean(p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string"),
            )
            .map((p) => String(p.text));
          if (textParts.length > 0) {
            const joined = textParts.join("\n");
            // Recursively format if the inner MCP text is itself JSON
            if (joined.trim().startsWith("{") || joined.trim().startsWith("[")) {
              try {
                const innerParsed = JSON.parse(joined);
                return {
                  text: JSON.stringify(innerParsed, null, 2),
                  meta: source,
                };
              } catch {
                // Fall through to plain text
              }
            }
            return { text: joined, meta: source };
          }
        }
      }

      // Generic valid JSON: pretty-print cleanly with 2-space indent
      return {
        text: JSON.stringify(parsed, null, 2),
        meta: source,
      };
    } catch {
      // Truncated / partial JSON fallback: extract common fields & unescape \n, \", \/
      const stdoutMatch = inner.match(/"stdout"\s*:\s*"([\s\S]*?)(?:"\s*[,}]|$)/);
      if (stdoutMatch?.[1]) {
        return {
          text: unescapeJsonStringFragment(stdoutMatch[1]).trimEnd(),
          meta: source ? `${source} · truncated` : "truncated",
        };
      }
      const contentMatch = inner.match(/"content"\s*:\s*"([\s\S]*?)(?:"\s*[,}]|$)/);
      if (contentMatch?.[1]) {
        return {
          text: unescapeJsonStringFragment(contentMatch[1]).trimEnd(),
          meta: source ? `${source} · truncated` : "truncated",
        };
      }
      return {
        text: unescapeJsonStringFragment(inner),
        meta: source,
      };
    }
  }

  return {
    text: inner,
    meta: source,
  };
}
