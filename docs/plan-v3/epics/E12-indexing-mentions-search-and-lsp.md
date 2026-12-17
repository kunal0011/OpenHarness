# Epic E12 — Ripgrep Codebase Indexing, Real `web_search`, Rich `@` Mentions & LSP Diagnostics

> **Phase:** Phase 5 — Codebase Indexing, Non-Destructive Time-Travel & Worktree Subagents  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 3 (`V3-E12-S01` .. `V3-E12-S03`)  
> **Estimated Effort:** 3× `M`  
> **Prerequisites:** `E02` (`PathGuard`), `E04` (`TurnItem`), `E11` (tail `<system-reminder>` KV-cache hygiene)  
> **Exit Gate:** `grep` & `glob` execute `rg --json` / `rg --files` respecting `.gitignore` with automatic `--fixed-strings` fallback on invalid regexes; `web_search` queries real configurable search providers (Brave / Tavily / Exa / SearXNG); Desktop & Engine support unlimited workspace `@file#L-`, `@folder`, `@symbol`, `@git`, `@diagnostics`, and `@url` server-side mentions; lazy `LspClient` powers `harness acp` and returns post-edit compiler errors cleanly without busting KV-cache prefixes.

---

## 1. Objective & Out-of-Scope

### Objective
Eliminate slow pure-JS file scanning, useless DuckDuckGo instant-answer search, crippled 200-file `@` mentions, and disconnected LSP tooling so Braid locates symbols, diffs, web docs, and type errors at IDE speed.

### Out-of-Scope
- Non-destructive `FileHistory` rewind & git worktrees (`E13`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `ARCH-P0-04`, `AUD-P1-04` | `P0`/`P1` | `grep.ts` crashes on unescaped regexes (`new RegExp` at `L64`), sequentially reads every file via `fs.readFile` (`L88`), ignores `.gitignore`, and lacks line-length caps; `glob.ts` uses slow JS `Bun.Glob`; `web-search.ts` queries DuckDuckGo disambiguation API (`[]` for dev queries). | `packages/tools/src/builtin/grep.ts:60-137`; `packages/tools/src/builtin/glob.ts:30-90`; `packages/tools/src/builtin/web-search.ts:60-128` | `V3-E12-S01` |
| `ARCH-P1-04` | `P1` | Desktop `@` mentions cap at 200 files in `SmartComposer`, prepend only path strings instead of bounded server-side file content, and lack `@folder`, `@symbol`, `@git`, `@diagnostics`, and `@url`. | `apps/desktop/src/components/SmartComposer.tsx:48-61, 140-163`; `apps/desktop/src/App.tsx:473, 1509-1513`; `packages/gateway/src/workspace-api.ts` | `V3-E12-S02` |
| `ARCH-P1-05`, `AUD-P2-04` (LSP part) | `P1`/`P2` | `LspClient` exists with unit tests but is unwired in `harness acp` (`cli/index.ts:1506-1536`) and post-edit diagnostics after `write`/`edit`/`hashline_edit`. | `packages/channels/src/acp/lsp-client.ts:1-220`; `packages/cli/src/index.ts:1506-1536`; `packages/tools/src/builtin/hashline-edit.ts`, `write.ts` | `V3-E12-S03` |

---

## 3. Atomic Stories

### `V3-E12-S01`: Ripgrep (`rg`) `grep`/`glob` with `.gitignore` + Fixed-String Fallback & Multi-Provider `web_search`
- **User Story:** As a developer or agent searching large repositories or looking up live docs, I want `grep` and `glob` to run fast `rg` searches honoring `.gitignore` without crashing on parentheses, and `web_search` to return real search results.
- **Severity & Size:** `P0`/`P1` | `M`
- **Source Gap IDs:** `ARCH-P0-04`, `AUD-P1-04`
- **Dependencies:** `V3-E02-S01` (`PathGuard`)
- **Exact Files Touched:**
  - `packages/tools/src/builtin/grep.ts` `[EXISTING]`
  - `packages/tools/src/builtin/glob.ts` `[EXISTING]`
  - `packages/tools/src/builtin/web-search.ts` `[EXISTING]`
  - `packages/tools/src/process/process-manager.ts` `[NEW in V3-E06-S01]`
- **Step-by-Step Code Changes:**
  1. Rewrite `grep.ts` (`L60-137`) to spawn `rg --json --max-filesize 2M --max-columns 500 --max-columns-preview` (honoring `.gitignore` unless `includeIgnored: true`, validated via `PathGuard`); catch regex compile errors (exit code `2` from `rg` / `SyntaxError`) and automatically retry with `rg --fixed-strings`, keeping pure-JS bounded fallback only if `rg` binary is unavailable.
  2. Rewrite `glob.ts` (`L30-90`) to use `rg --files --glob <pattern>` sorted by mtime/relevance with bounded pagination (`limit`, `offset`) and `.gitignore` compliance.
  3. Upgrade `web-search.ts` (`L60-128`) with provider auto-selection: `TAVILY_API_KEY` (Tavily Search REST), `BRAVE_API_KEY` (Brave Web Search), `EXA_API_KEY` (Exa), configurable `HARNESS_SEARXNG_URL` / HTML DuckDuckGo fallback (returning real organic URLs + snippets wrapped in `<untrusted_external_content>` tags per `V3-E02-S05`).
- **Pitfalls & Invariants:** Clamp output line length (`500` chars) so minified `.js`/`.css` bundles never blow tool output limits.
- **Testable Acceptance Criteria:**
  - Calling `grep({ pattern: "foo(bar" })` (invalid regex) falls back to literal match cleanly instead of throwing `SyntaxError`.
  - `.gitignore`d files (`node_modules/`, `dist-electron/`, ignored logs) are skipped by both `grep` and `glob`.
  - Mocked Brave/Tavily provider responses return structured `{ title, url, snippet }[]` wrapped in `<untrusted_external_content>` tags.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/tools`

### `V3-E12-S02`: Workspace Search/Symbol API & Rich `@` Mention Resolvers (`@file`, `@folder`, `@symbol`, `@git`, `@diagnostics`, `@url`)
- **User Story:** As a user composing prompts in Desktop or TUI, I want instant fuzzy `@` autocomplete across repositories of any size supporting line ranges (`@file#L10-40`), symbols, git diffs, LSP errors, and URLs resolved cleanly on the server.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `ARCH-P1-04`
- **Dependencies:** `V3-E12-S01`, `V3-E02-S01`
- **Exact Files Touched:**
  - `packages/gateway/src/workspace-api.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/core/src/mention-resolver.ts` `[NEW]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `apps/desktop/src/components/SmartComposer.tsx` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `GET /api/workspace/search?sessionId=&q=&kind=files|symbols` (`packages/gateway/src/workspace-api.ts` & `server.ts`) backed by `rg --files` + regex/CTags/TS-AST symbol extraction (respecting session `workspaceDir` for worktrees! No 200-file cap!).
  2. Create `packages/core/src/mention-resolver.ts` resolving structured mentions server-side into bounded `<context_attachment type="..." ref="...">...</context_attachment>` tail blocks inside the turn's user message:
     - `@file` (`path` or `path#Lstart-end`) — validated via `PathGuard`
     - `@folder` — bounded tree listing
     - `@symbol` — symbol definition snippet
     - `@git` (`diff` / `staged` / `HEAD~1`) — bounded git diff/status in session workspace
     - `@diagnostics` — active errors from `LspClient` (`V3-E12-S03`)
     - `@url` — fetched + sanitized markdown excerpt wrapped in `<untrusted_external_content>` (gated by approval/domain policy)
  3. Upgrade `SmartComposer.tsx:48-61, 140-163` and `App.tsx:1509-1513` to query `/api/workspace/search` debounced and display rich typed mention pills (`@file`, `@folder`, `@symbol`, `@git`, `@diagnostics`, `@url`).
- **Pitfalls & Invariants:** Cap total resolved `@` attachment size per turn (e.g., `<= 25%` of session `contextBudgetTokens`) with clear truncation notice so mentioning a giant folder never overflows small-model prompts! Never inject `@` attachments into frozen `systemPrompt` (`AGENTS.md`).
- **Testable Acceptance Criteria:**
  - Searching `/api/workspace/search?q=AgentEngine` in a 5,000-file mock repo returns matching paths & symbols in `< 150ms` with no 200-file cutoff.
  - `@file#L10-20` resolves lines `10..20` server-side inside `<context_attachment>`; outside-workspace paths are rejected by `PathGuard`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway packages/core`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E12-S03`: Wire Lazy `LspClient` into `AcpAdapter`, Diagnostics Queries & Post-Edit Compiler Feedback
- **User Story:** As a developer letting Braid edit TypeScript or Rust code, I want the agent to receive newly introduced type/syntax errors automatically right after editing a file so it self-fixes in the next step without waiting for a full manual build.
- **Severity & Size:** `P1`/`P2` | `M`
- **Source Gap IDs:** `ARCH-P1-05`, `AUD-P2-04` (LSP part)
- **Dependencies:** `V3-E11-S01`, `V3-E12-S02`
- **Exact Files Touched:**
  - `packages/channels/src/acp/lsp-client.ts` `[EXISTING]`
  - `packages/channels/src/acp/acp-adapter.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `packages/tools/src/builtin/write.ts` `[EXISTING]`
  - `packages/tools/src/builtin/edit.ts` `[NEW in V3-E11-S04]`
  - `packages/tools/src/builtin/hashline-edit.ts` `[EXISTING]`
  - `packages/tools/src/builtin/lsp-diagnostics.ts` `[NEW]`
- **Step-by-Step Code Changes:**
  1. Wire lazy per-language/per-workspace `LspClient` lifecycle (`typescript-language-server`, `rust-analyzer`, `pyright` when detected on PATH; clean idle shutdown & no-op degrade when absent) inside `createRuntime()` and `harness acp` (`cli/index.ts:1506-1536`, `acp-adapter.ts`).
  2. Hook post-edit notification into `write`, `edit`, and `hashline_edit` (`LspClient.didChange` -> bounded `750ms` diagnostics wait): append newly introduced error-severity diagnostics (`path:line:col message`) directly into the tool result / tail `<system-reminder>` so the KV-cache prefix stays untouched.
  3. Add optional read-only `lsp_diagnostics` tool (`packages/tools/src/builtin/lsp-diagnostics.ts`) + `@diagnostics` mention feeder (`V3-E12-S02`).
- **Pitfalls & Invariants:** Timeout LSP waits aggressively (`<= 750ms` post-edit) and cap diagnostic counts (`<= 20` errors) so slow or missing language servers never stall file edits!
- **Testable Acceptance Criteria:**
  - Editing a `.ts` file with a mock `LspClient` producing a type error appends `<new_diagnostics>` inline to the tool response without mutating `systemPrompt`.
  - When no language server binary exists on PATH, edits complete in normal time with zero errors/crashes.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/channels packages/tools packages/cli`

---

## 5. Epic Exit Gate Checklist
- [ ] `grep` & `glob` backed by `rg`, honoring `.gitignore`, with invalid-regex `--fixed-strings` fallback.
- [ ] `web_search` supports Brave/Tavily/Exa/SearXNG with `<untrusted_external_content>` isolation.
- [ ] Rich `@` mentions & `/api/workspace/search` resolve server-side without 200-file truncation.
- [ ] Lazy `LspClient` wired into `harness acp` and post-edit diagnostics.
