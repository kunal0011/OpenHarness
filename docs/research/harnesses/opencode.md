# OpenCode (`anomalyco/opencode`) — Technical Architecture & Harness Analysis

## 1. Overview & Repository Details

**OpenCode** (originally developed under `sst/opencode` and now maintained under `anomalyco/opencode`) is an open-source, local-first, model-agnostic AI coding agent harness. Rather than being built as a monolithic CLI script, OpenCode is architected as a decoupled **client-server execution runtime** designed to power terminal, desktop, web, IDE, and programmatic workflows from a single core engine.

* **Repository:** `anomalyco/opencode` (transferred from `sst/opencode`)
* **License:** MIT License
* **Primary Language & Runtime:** **TypeScript** (Strict Mode) running on **Bun** (with Node.js compatibility in database/SDK layers where needed)
* **Monorepo Structure:** Managed with Bun workspaces and centralized dependency catalogs (`workspaces.catalog` in root `package.json`). Key packages include:
  * `packages/opencode`: Core server, session engine, tool runtime, providers, storage, and CLI/TUI (`packages/opencode/src/`).
  * `packages/desktop`: Cross-platform Electron desktop application wrapping a SolidJS frontend and local OpenCode CLI sidecar.
  * `packages/app`: Shared web/UI frontend layer.
  * `packages/plugin` (`@opencode-ai/plugin`): Plugin SDK, lifecycle hook types, and extension interfaces.
  * `packages/sdk` / `@opencode-ai/sdk`: Auto-generated, type-safe TypeScript/JS client SDK derived from the server's OpenAPI specification.
  * `packages/schema`, `packages/protocol`, `packages/util`, `packages/codemode`: Canonical Zod schemas, protocol types, utilities, and sandboxed code execution primitives.

### Core Design Philosophy
1. **Client-Server Decoupling:** All agentic state, LLM streaming, tool execution, and file safety live in the backend server (`OpenCode Server`), while UIs (TUI, Desktop, Web, IDEs) act as thin presentation layers communicating over HTTP + Server-Sent Events (SSE) or an in-process host bridge.
2. **Schema-First End-to-End Type Safety:** Runtime boundaries (tool arguments, config files, bus events, API routes) are validated with **Zod**. Server routes compile into an **OpenAPI 3.1** specification (`GET /doc`), which in turn drives the `@opencode-ai/sdk`.
3. **Provider Agnosticism:** Built on the **Vercel AI SDK** and backed by **Models.dev** (an open-source model/pricing/capability catalog created by the same team), allowing users to switch between 25+ cloud and local LLM providers without vendor lock-in.
4. **Non-Destructive Local Safety:** Every agent mutation is guarded by read-before-write timestamp checks (`FileTime`), rule-based permission gates, and an isolated **shadow Git repository** for instant `/undo` and `/redo`.

---

## 2. Functional Requirements

| Capability Area | Core User Stories & Functional Behavior |
| :--- | :--- |
| **Interactive Coding & Planning** | Developers can switch between primary agent personas (e.g., `build` with full edit/shell access vs. read-only `plan` for architecture and exploration) using `Tab` or `/agents`. |
| **Session Management** | Users can create, resume, fork, list, and inspect persistent coding sessions. Child sessions (`parentID`) track delegated subagent work independently while reporting results back to the parent session. |
| **Multi-Provider LLM Routing** | Users can route different agents or turns to different models (`provider/model-id`) using API keys, OAuth/env vars, `auth.json`, or custom OpenAI-compatible/local endpoints (Ollama, vLLM, OpenRouter, Anthropic, OpenAI, Google, etc.). |
| **Granular Permissions** | Users configure ordered permission rules (`allow`, `ask`, `deny`) in `opencode.json` / `opencode.jsonc` or agent frontmatter across actions (`read`, `edit`, `shell`, `glob`, `grep`, `subagent`, `skill`, `webfetch`). |
| **Undo / Redo / Snapshots** | Users can revert the last turn's conversation messages *and* filesystem edits atomically via `/undo` (`<Leader> u`) and restore them via `/redo` (`<Leader> r`), without polluting the project's own Git commit history. |
| **Session Sharing** | Users can publish a session transcript and trajectory to a shareable web URL via `/share` (`<Leader> s`) and revoke access via `/unshare`. |
| **Context & Compaction** | Users can initialize project instructions (`AGENTS.md` via `/init`), monitor token usage, and trigger manual compaction (`/compact` or `/summarize`) or rely on automatic background compaction when approaching context limits. |

---

## 3. System Architecture

### 3.1 Process Model & Server/Client Split
OpenCode separates the **Execution Engine** (`packages/opencode/src/server`) from **Client Surfaces**:

* **Local HTTP + SSE Server:** Built with **Hono**, typically listening on port `4096` (via `opencode serve` or `opencode web`).
  * **REST Endpoints:** Manage sessions, prompts, permissions, files, MCP servers, and configuration (`routes/session.ts`, `routes/project.ts`, etc.).
  * **OpenAPI Spec (`GET /doc`):** Automatically compiled from Hono + Zod route definitions into OpenAPI 3.1.1.
  * **SSE Event Streams (`GET /event`, `GET /global/event`):** Broadcast real-time events from the internal event bus (`packages/opencode/src/bus`)—including `message.part.delta` token streams, `session.status`, `file.watcher.updated`, and pending permission requests.
* **In-Process Host Mode:** When running the CLI/TUI directly or embedding via the SDK, OpenCode can run the server logic in-process with zero network serialization overhead, or attach a TUI client to an already-running remote/background server (`opencode attach`).
* **Event Bus (`packages/opencode/src/bus`):** A Zod-typed pub/sub backbone (`Bus.event()`, `Bus.publish()`, `Bus.subscribe()`) decoupling `SessionProcessor`, `Permission`, `FileWatcher` (`@parcel/watcher`), `Server` SSE emitters, and plugins.

### 3.2 Storage & Persistence (`packages/opencode/src/storage`)
OpenCode evolved from a legacy flat-file JSON directory hierarchy (which suffered from filesystem bottlenecks and lacked atomic transactions) to a consolidated **SQLite** database (`opencode.db`, introduced in v1.1.53+ / OpenCode 2) managed with **Drizzle ORM**:

* **Database Location:** `~/.local/share/opencode/opencode.db` on macOS/Linux (respecting `XDG_DATA_HOME`), `%LOCALAPPDATA%\opencode\opencode.db` on Windows, or overridden via `OPENCODE_DATA`.
* **Runtime Driver & Pragmas:** Uses native `bun:sqlite` (with `node:sqlite` fallback) configured for concurrent agent throughput:
  * `journal_mode = WAL` (Write-Ahead Logging for concurrent reads/writes)
  * `synchronous = NORMAL`
  * `busy_timeout = 5000` (prevents immediate lock failures across concurrent instances)
  * `foreign_keys = ON`
* **Relational Model:**
  * `sessions`: Session IDs, titles, `parentID` (for subagent trees), project scopes, timestamps.
  * `messages`: User/assistant turn boundaries, model/provider metadata, token counts, costs.
  * `parts`: Granular message parts (text, reasoning, tool calls/results, file patches, step markers).

### 3.3 Provider Abstraction (`packages/opencode/src/provider`)
* **Vercel AI SDK:** All LLM streaming (`streamText`), tool calling, and structured outputs run through Vercel AI SDK provider adapters (`@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/openai-compatible`, etc.).
* **Models.dev Integration:** Dynamically fetches model specifications (context windows, output limits, pricing, tool/reasoning capabilities) from `models.dev`, merging them with local `opencode.json` overrides (custom `baseURL`, headers, model options) and credentials from `auth.json` or environment variables.

### 3.4 Shadow Git Snapshot Engine (`packages/opencode/src/snapshot`)
* Instead of creating temporary commits in the user's repository, OpenCode initializes a hidden **shadow Git repository** in `~/.local/share/opencode/snapshot/<project-id>`.
* Before tool execution steps, OpenCode stages and captures tree snapshots (`git add --all`, `git write-tree`), enabling deterministic diff computation and instant `/undo` / `/redo` rollbacks of workspace files.

### 3.5 LSP & ACP Integrations
* **LSP (Language Server Protocol):** Disabled by default to avoid memory overhead; when enabled (`"lsp": true` or per-language config in `opencode.json`), OpenCode spawns standard language servers (e.g., `typescript-language-server`, `yaml-language-server`, `zls`) matched by file extension to feed real-time compiler diagnostics and symbol feedback back to the agent after edits.
* **ACP (Agent Client Protocol):** `opencode acp` launches OpenCode as an ACP-compliant subprocess communicating via **JSON-RPC over `stdio`**. This allows editors like **Zed**, **Neovim** (`avante.nvim`, `codecompanion.nvim`), and **JetBrains IDEs** to embed OpenCode natively with full session and tool parity without building custom UIs.

---

## 4. End-to-End (E2E) User Flow

The following sequence traces a user prompt from any client (TUI, Desktop, Web, or IDE) through the OpenCode Hono server, agent loop, permission gate, tool execution, SSE streaming, and SQLite/Snapshot persistence.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Client as "Client (TUI / Desktop / Web / IDE)"
    participant Server as "Hono HTTP/SSE Server"
    participant Bus as "Event Bus (Pub/Sub)"
    participant Prompt as "SessionPrompt / Processor"
    participant DB as "SQLite (opencode.db)"
    participant Snap as "Shadow Git Snapshot"
    participant LLM as "LLM Provider (AI SDK)"
    participant Perm as "Permission Engine"
    participant Tool as "Tool Runtime (FileTime / Shell / MCP)"

    User->>Client: Submit prompt (e.g. "Refactor auth.ts")
    Client->>Server: POST /session/:id/prompt (HTTP)
    Client-->>Server: Subscribed to GET /event (SSE)
    Server->>Prompt: Dispatch prompt with AbortController
    Prompt->>DB: Persist user message & parts
    Prompt->>Snap: Capture pre-step workspace tree
    Prompt->>Prompt: Resolve system prompt, AGENTS.md, skills, tools

    loop Agent Turn Loop
        Prompt->>LLM: streamText(messages, tools, AbortSignal)
        LLM-->>Prompt: Stream text deltas & tool_call requests
        Prompt->>Bus: Publish message.part.delta
        Bus-->>Client: Push delta over SSE

        opt Tool Call Requested
            Prompt->>Perm: Evaluate rules (last-matching-rule-wins)
            alt Effect == "deny"
                Perm-->>Prompt: Reject tool call with policy error
            else Effect == "ask"
                Perm->>Bus: Publish permission.asked (pending Promise)
                Bus-->>Client: Render approval modal
                User->>Client: Approve / Reject
                Client->>Server: POST /permission/:id/reply
                Server->>Perm: Resolve pending Promise
            end

            Perm-->>Prompt: Allowed
            Prompt->>Tool: Run plugin hook tool.execute.before
            Tool->>Tool: FileTime.assert() & FileTime.withLock()
            Tool->>Tool: Execute edit / shell / MCP / subagent
            Tool->>Tool: Run plugin hook tool.execute.after
            Tool-->>Prompt: Return tool output
            Prompt->>DB: Persist tool call & result parts
        end
    end

    Prompt->>DB: Persist final assistant message & token/cost metadata
    Prompt->>Bus: Publish session.status (idle)
    Bus-->>Client: Render final response & diff
```

---

## 5. Key Capabilities Deep Dive

### 5.1 Tool Calling, Concurrency & Race Condition Handling
OpenCode employs multiple layers of concurrency and safety guards to prevent corrupted files and runaway loops:
* **Stale-Read Detection (`FileTime.assert` in `packages/opencode/src/file/time.ts`):** Enforces a strict *read-before-write* invariant. `FileTime` records the `mtime` of every file read within a session. Before an edit/write tool mutates a file, `FileTime.assert(sessionID, filepath)` checks if `stats.mtime > recordedTime`. If the user, an IDE formatter, or another process modified the file on disk since the agent read it, the write is aborted with an error.
* **Write Serialization (`FileTime.withLock`):** Concurrent write operations targeting the same file path are serialized through per-file locks so parallel tool calls cannot interleave bytes or overwrite each other.
* **Batch Tool (`packages/opencode/src/tool/batch.ts`):** Enables the model to bundle multiple independent tool calls into a single batch execution with built-in guardrails: upper bounds on batch size (slicing oversized payloads) and explicit exclusion of control-flow or unsafe nested tools (such as `plan_exit`).
* **Session Locking & Concurrency Caps:** Prevents colliding turns on the same session and supports background/parallel subagent execution with isolated child sessions.
* **Cancellation & Timeout Differentiation (`SessionProcessor` & `AbortController`):** Each active turn carries an `AbortController` / `AbortSignal`. When a user cancels (`input.abort.aborted === true`), execution halts immediately without retries. When an unexpected `AbortError` or stream drop occurs from a provider timeout (`input.abort.aborted === false`), `SessionProcessor` routes it through retry/backoff logic rather than freezing the session.

### 5.2 Subagents & Orchestration
* **Primary vs. Subagent Personas:**
  * **Primary Agents:** Top-level conversational modes (`build` for full read/write/shell development, `plan` for read-only analysis and planning), switchable via `Tab` or `/agents`.
  * **Subagents:** Specialized agents (such as the built-in `@general` subagent or user-defined agents in Markdown/JSON with custom system prompts, model overrides, temperature, step limits, and scoped permissions).
* **`task` Tool (`packages/opencode/src/tool/task.ts`):** Primary agents delegate isolated, multi-step work to subagents via the `task` tool.
  * **Child Sessions:** Spawns a dedicated child session linked via `parentID` in SQLite, keeping the parent's context window clean.
  * **Resumability:** Supports an optional `task_id` parameter to resume an existing subagent session with its full prior history.
  * **Foreground & Background Modes:** Can block the parent turn until completion or run asynchronously in the background and report back when idle.

### 5.3 Extensibility (MCP, Skills, Plugins/Hooks, Custom Commands)
1. **Model Context Protocol (`packages/opencode/src/mcp`):**
   * **Local Servers (`type: "local"`):** Spawned via `stdio` commands declared in `opencode.json`.
   * **Remote Servers (`type: "remote"`):** Supports both modern **Streamable HTTP** and legacy **SSE** transports (attempting Streamable HTTP cleanly to avoid `405 Method Not Allowed` errors on HTTP-only endpoints), plus **OAuth** discovery/authorization flows (`opencode mcp auth [name]`).
2. **Agent Skills:** Native support for the open **Agent Skills** standard with **progressive loading**—OpenCode exposes only skill names and descriptions at startup, loading full `SKILL.md` instructions on demand when the model invokes the skill tool, avoiding context bloat.
3. **Plugins & Lifecycle Hooks (`@opencode-ai/plugin`):** TypeScript/JS modules placed in `.opencode/plugin/` (or `.opencode/plugins/`) or `~/.config/opencode/plugin/` can register hooks into the core loop:
   * `tool.execute.before`: Inspect/mutate `output.args` or throw to block built-in or MCP tool calls.
   * `tool.execute.after`: Inspect/enrich `output.title`, `output.output`, and `output.metadata` (e.g., auto-formatting, audit logging).
   * `permission.ask`: Programmatically pre-approve or deny `"ask"` permission checks (`out.status = 'allow' | 'deny'`).
   * `chat.params`: Mutate LLM request parameters (`temperature`, `topP`, `topK`, `maxOutputTokens`, provider `options`).
   * `chat.message`: Inspect or mutate user/assistant messages and parts in the pipeline.
   * `experimental.session.compacting`: Push persistent context strings (`output.context.push(...)`) or override `output.prompt` before summarization runs.
4. **Custom Slash Commands:** Markdown prompt templates stored in `~/.config/opencode/commands/<namespace>/<name>.md` (e.g., `git/commit.md`), exposed in the TUI command palette (`Ctrl+K`) as `user:git:commit`, alongside built-ins (`/init`, `/compact`, `/models`, `/agents`, `/undo`, `/redo`, `/share`).

### 5.4 Multi-Channel Distribution
* **TUI (`packages/opencode/src/cli/cmd/tui`):** Built with **SolidJS** (`@opentui/solid`) on top of **OpenTUI** (`@opentui/core`), a native terminal rendering engine written in **Zig** using Yoga Flexbox layouts and differential cell updates for flicker-free reactivity.
* **Desktop (`packages/desktop`):** Originally prototyped in Tauri, OpenCode Desktop was rebuilt on **Electron** to unify the TypeScript stack, bundling the SolidJS UI (`packages/app`) with the local OpenCode CLI server as a managed sidecar.
* **Web UI (`opencode web` / `opencode serve`):** Serves the browser interface directly from the local Hono server.
* **IDE Extensions:** Official VS Code / Cursor / Windsurf / VSCodium extension providing integrated split-terminal launch shortcuts (`Cmd/Ctrl+Esc`, `Cmd/Ctrl+Shift+Esc`) and instant editor selection/tab context injection (`Cmd+Option+K` / `Alt+Ctrl+K` -> `@File#L37-42`).
* **ACP (`opencode acp`):** JSON-RPC over `stdio` bridge for Zed, Neovim, and JetBrains IDEs.
* **Programmatic SDK (`@opencode-ai/sdk`):** OpenAPI-generated client for CI/CD, automation scripts, and custom harnesses.

### 5.5 Context Management & Compaction (`packages/opencode/src/session/prompt.ts`, `compaction.ts`)
* **Structured Prompt Assembly:** `prompt.ts` (`resolveSystemPrompt`) dynamically composes system instructions, `AGENTS.md` project memory, active file/LSP context, skill summaries, and tool schemas per agent and provider.
* **Pruning & Auto-Compaction:** Enabled by default (`compaction.auto: true` in `opencode.json`), `compaction.ts` monitors token usage against the model's context ceiling (sourced from `models.dev`). It can prune stale/repetitive tool outputs (`prune: true`) and trigger background summarization passes that condense older turns into an anchor summary while preserving recent turns verbatim and honoring plugin-injected context from `experimental.session.compacting`.
