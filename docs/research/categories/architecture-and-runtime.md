# Category Deep Dive: Architecture, Runtime, Persistence & Context Engineering

This synthesis compares the core runtime architectures, turn-execution loops, persistence models, and context-management strategies across eight AI agent harnesses—**OpenCode**, **OpenClaw**, **Pi**, **Oh My Pi (OMP)**, **Hermes Agent**, **Amp**, **`fx`**, and **Claude Code**—alongside foundational research from [research_papers_and_literature.md](research-papers-and-literature.md).

---

## 1. Runtime & Process Models

Across the eight harnesses, runtime topologies cluster into five distinct architectural patterns:

| Pattern | Harnesses | Language & Runtime | Primary Process Topology | Secondary / Embedded Surfaces |
| :--- | :--- | :--- | :--- | :--- |
| **Monolithic CLI** | **Claude Code**, **`fx`**, **Pi** | TypeScript/Bun + React/Ink (`Claude Code`), **Zig** (`fx`), TypeScript/Node.js (`Pi`) | Single local process owning prompt assembly, LLM streaming, tool execution, and terminal rendering. | **Claude Code:** Headless SDK (`QueryEngine`), CCR `bridge`, `DirectConnectSessionManager` WS.<br>**`fx`:** `libfx` (Node N-API & WASM/JSPI), `@ai-sdk/harness-fx`, `fx acp` (`stdio`), `fx ask --json`.<br>**Pi:** Print/JSON, JSON-line RPC (`stdin`/`stdout`), TypeScript SDK, `pi-web-ui`, `pi-mom` (Slack). |
| **Client-Server HTTP/SSE** | **OpenCode** | TypeScript (Strict) on **Bun** + Zig (`OpenTUI`) | **Hono** HTTP + SSE server (`4096`) decoupled from thin UI clients via a Zod-typed `Bus` and OpenAPI 3.1 spec (`GET /doc`). | In-process host mode (zero network serialization), `opencode attach`, Electron Desktop sidecar, Web UI, `opencode acp` (`stdio`), `@opencode-ai/sdk`. |
| **Gateway Daemon** | **OpenClaw**, **Hermes Agent** | TypeScript/Node.js v22+ (`OpenClaw`), Python 3.11 via `uv` (`Hermes`) | Always-on background daemon (`launchd`/`systemd` for OpenClaw on `127.0.0.1:18789`; `hermes gateway` for Hermes) multiplexing 7–20+ chat channels and cron/heartbeat events into a shared agent runtime. | **OpenClaw:** Embeds `@mariozechner/pi-agent-core` & `pi-coding-agent` in-process (`createAgentSession`); native macOS/iOS/Android companion nodes.<br>**Hermes:** Interactive CLI/TUI (`cli.py`), Desktop UI, and pluggable remote sandboxes (Docker, Singularity, SSH, Modal, Daytona, Vercel Sandbox). |
| **Hybrid TS + Rust** | **OMP** | TypeScript/Bun + ~80k lines of **Rust** (N-API) | Bun-hosted TypeScript agent loop (`@oh-my-pi/pi-agent-core`) calling native Rust crates (`omp-natives`, `omp-ast`, `omp-edit`, `crates/iso`) via N-API, plus worker threads (`packages/thread/`). | RPC mode, VS Code companion extension, `@oh-my-pi/pi-coding-agent` SDK, persistent Python & Bun execution kernels with loopback bridges. |
| **Cloud-Synced Threads** | **Amp** | Proprietary SaaS + TypeScript/Node.js (`@ampcode/cli`, `@ampcode/sdk`) & Python (`amp-sdk`) | Local CLI/IDE surfaces synchronized with server-side **Cloud Threads** (`ampcode.com/threads/<id>`) and optional remote execution runners ("orbs"). | VS Code / Cursor extensions, `amp.nvim`, Web & Mobile composer, `--remote-control-terminal` (`tmux`), External API (`/api/v2`). |

### Architectural Trade-Offs
* **Cold Start vs. Richness:** `fx` compiles to a ~7.6–8 MiB dependency-free Zig binary with ~10 microsecond cold start and scrollback-native output, making it ideal for ephemeral sandboxes and WASM. By contrast, `OMP` trades binary minimalism for an ~80k-line Rust N-API core + persistent Python/Bun kernels + live LSP/DAP servers.
* **Decoupling UI from State:** `OpenCode` (Hono HTTP/SSE), `OpenClaw` (typed WebSocket + HTTP Gateway), and `Amp` (cloud threads) isolate agent execution from the presentation layer, allowing sessions to survive UI disconnects or fan out across desktop, web, mobile, and chat surfaces. `Claude Code` achieves remote decoupling via `bridge/bridgeMain.ts` (`HybridTransport` over HTTP/SSE/WS) and `DirectConnectSessionManager` while keeping its primary CLI monolithic.

```mermaid
flowchart LR
    subgraph Mono["Monolithic CLI & Embeddable"]
        CC["Claude Code (Bun + Ink TUI / QueryEngine)"]
        PI["Pi (Node.js / pi-agent-core / pi-tui)"]
        FX["fx (Zig Binary / libfx WASM & N-API)"]
    end

    subgraph Hybrid["Hybrid TS + Rust"]
        OMP["OMP (Bun TS Loop + 80k LOC Rust N-API + Kernels)"]
    end

    subgraph CS["Client-Server HTTP/SSE"]
        OC_UI["Clients (OpenTUI / Electron / Web / ACP)"] -->|"HTTP + SSE / In-Process"| OC_SRV["OpenCode Hono Server (:4096 + Bus)"]
    end

    subgraph GW["Always-On Gateway Daemon"]
        CH["Chat Platforms (Telegram / Slack / WhatsApp / Discord)"] -->|"Normalize"| GWD["OpenClaw (:18789) / Hermes Gateway"]
        GWD -->|"Lane Queue / AIAgent"| EMB["Embedded Pi / conversation_loop.py"]
    end

    subgraph Cloud["Cloud-Synced Threads"]
        AMP_UI["Amp CLI / IDE / Web"] <-->|"Sync & Remote Orbs"| AMP_CLD["Amp Cloud Threads (ampcode.com)"]
    end
```

---

## 2. Core Agent Loop & Turn Lifecycle

Every harness implements a variant of the **ReAct** (*Thought → Action → Observation*) loop, but they diverge sharply on **streaming concurrency**, **mid-turn steering**, **fallback routing**, and **error recovery**.

### 2.1 Turn Loop Structures
* **Claude Code (`queryLoop` in `query.ts`):** A `while (true)` generator with immutable `QueryParams` and per-iteration `State`, owned by `QueryEngine.submitMessage()`. Each iteration runs an ordered pre-API compaction pipeline, calls `deps.callModel()`, streams chunks, executes tools, drains `queuedCommandsSnapshot` via `getAttachmentMessages()` *strictly after* tools complete (preventing `tool_result` and user message interleaving), consumes prefetched memory/skill attachments, calls `refreshTools()`, and checks `maxTurns` / `handleStopHooks()` / `checkTokenBudget()`.
* **Pi (`pi-agent-core`) & OMP:** Deterministic event-driven `while` loop emitting `agent_start`, `turn_start`, `tool_execution_start`, and `agent_end`. After each tool batch finishes—before the next LLM call—the loop polls `getSteeringMessages()` (`Enter`, mode `"one-at-a-time"` or `"all"`) for mid-flight course correction. When the model finishes with no tool calls, it polls `getFollowUpMessages()` (`Alt+Enter`) to chain sequential tasks. `OMP` extends this with `Escape` abort/restore and `Alt+Up` to pull queued items back into the editor.
* **OpenCode (`SessionPrompt` / `SessionProcessor`):** Executes `streamText()` via Vercel AI SDK inside an `AbortController`-scoped loop, publishing `message.part.delta` and `session.status` events to the internal `Bus` (forwarded over SSE).
* **OpenClaw (`run.ts` + Embedded Pi):** Serializes turns per session using a **lane-aware FIFO queue** (`session:<key>`, concurrency cap `1`) and global lane caps (`main` scaling with `max(8, CPU * 4)` with 15s–30s foreground priority over cron/heartbeat). Supports `messages.queue.mode`: `steer` (default, injects at model/tool boundaries), `followup`, `collect` (batches queued messages), `steer-backlog`, and `interrupt`, with `debounceMs` (500ms–1000ms) and queue cap `20`.
* **Hermes (`AIAgent.run_conversation()` / `agent/conversation_loop.py`):** Iterative ReAct loop with `pre_tool_call` (fail-closed on timeout) and `post_tool_call` plugin hooks. Supports **programmatic tool calling (`execute_code`)**, executing a Python script in a child process that invokes Hermes tools over a **Unix domain socket (UDS) RPC** channel in a single zero-context-cost turn (analogous to **CodeAct**).
* **Amp:** Assembles `AGENTS.md` / `CLAUDE.md`, mode routing (`smart`, `rush`, `deep`), and thread history; executes parallel tool calls and feedback loops (tests, compilers) locally or on cloud orbs.
* **`fx`:** Native Zig reasoning → tool → observation loop enforcing **safety step caps** across the parent and any nested subagents to bound budget and prevent infinite retry loops.

### 2.2 Streaming vs. Non-Streaming Tool Execution
* **Interleaved Streaming Execution (`Claude Code`):** `StreamingToolExecutor` (`services/tools/StreamingToolExecutor.ts`) receives `tool_use` blocks *as the model streams* and starts `isConcurrencySafe` tools immediately in parallel (provided all currently executing tools are also `isConcurrencySafe`). Non-concurrent tools act as a barrier. Results are buffered in `TrackedTool[]` and yielded in original `tool_use` order (`getCompletedResults()`). When streaming execution is disabled, `toolOrchestration.ts` (`partitionToolCalls()`) groups consecutive safe tools into parallel batches (`CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY = 10`) and runs mutating tools serially.
* **Post-Turn Batching (`Pi`, `OMP`, `OpenCode`, `Hermes`, `Amp`, `fx`):** Stream text and tool-call deltas to the UI/bus during model generation, then execute requested tools (with `OpenCode` offering an explicit `batch` tool and `FileTime.withLock` per-file serialization, and `OpenClaw` running a `Stream & Block Chunker` to strip thinking tags and split code fences safely for chat platforms).

### 2.3 Fallback Model Routing & Error Recovery
| Harness | Fallback Model Routing | Error Withholding & Recovery |
| :--- | :--- | :--- |
| **Claude Code** | `deps.callModel()` wrapped in a `FallbackTriggeredError` retry loop; on streaming fallback, emits `tombstone` messages for partial assistant blocks, discards `StreamingToolExecutor`, strips thinking signatures (`stripSignatureBlocks()`), and retries with `fallbackModel`. | Withholds `prompt_too_long` (413), media-size errors, and `max_output_tokens` during streaming. On 413: tries `contextCollapse.recoverFromOverflow()` then `reactiveCompact.tryReactiveCompact()`. On `max_output_tokens`: escalates once to `ESCALATED_MAX_TOKENS` (64k), then injects up to `MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3` continuation prompts. |
| **OpenCode** | Multi-provider routing (`provider/model-id`) via Vercel AI SDK + `models.dev` capability/pricing catalog. | Distinguishes user cancellation (`input.abort.aborted === true`, halts immediately) from provider timeout/stream drops (`input.abort.aborted === false`, routed through retry/backoff in `SessionProcessor`). Enforces `FileTime.assert()` stale-read checks before writes. |
| **OpenClaw** | Resilient attempt loop (`run.ts`) performs API key / auth-profile rotation and per-agent model assignment. | Handles context-overflow compaction safeguards inside `run.ts` without dropping the session lane. |
| **OMP** | Per-role model routing (primary reasoning, secondary "advisor", fast helper) across 60+ providers with automatic fallback chains. | `Escape` aborts and restores editor state; `hashline` / `ast-edit` prevent line-drift edit failures. |
| **Hermes** | Provider runtime resolution across Nous Portal, OpenRouter, Anthropic, OpenAI-compatible, and local `base_url`; `advanced-delegation` routes subagents to named model profiles. | `_early_recovery.restore_interrupted_pull()` recovers from interrupted Git/CLI updates on startup; `pre_tool_call` fails closed on timeout. |
| **Amp** | Intent/effort modes (`smart`, `rush`, `deep`; dials `low`–`ultra`) + specialist `Oracle` (frontier reasoning models e.g. o3). | Relies on test/compiler feedback loops and isolated Git worktrees per thread. |
| **`fx`** | Vercel AI Gateway, OAuth (ChatGPT/Codex, Grok), OpenRouter, Ollama; per-subagent model/effort overrides. | Secondary safety review model in `auto` mode holds risky dynamic shell/MCP calls and asks the agent to try another approach or prompts the user; safety step caps halt runaway loops. |

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Loop as "Agent Turn Loop (queryLoop / SessionProcessor / pi-agent-core)"
    participant Pre as "Pre-API Context & Compaction"
    participant LLM as "LLM Provider Stream"
    participant Exec as "Tool Executor & Permission Gate"

    User->>Loop: Submit prompt
    loop while (true) Turn Iteration
        Loop->>Pre: Check token budget & run compaction if needed
        Pre-->>Loop: Assembled messages + static prefix
        Loop->>LLM: Stream completion (with AbortSignal)

        alt Stream Error / Fallback
            LLM-->>Loop: 413 Overflow / max_output_tokens / Timeout
            Loop->>Loop: Withhold error: reactive compact, escalate 64k, or tombstone + fallbackModel
        else Normal Stream
            LLM-->>Loop: Text deltas + tool_use blocks
            opt Tool Calls Requested
                Loop->>Exec: Validate schema, run hooks & permissions
                Exec-->>Loop: Return ordered tool_result (parallel if safe)
                opt Mid-Turn Steering (Pi / OMP / OpenClaw)
                    Loop->>Loop: Poll steering queue before next LLM call
                end
            end
        end
    end
    Loop-->>User: Final response / Stop hooks / Follow-up queue check
```

---

## 3. Persistence & State Management

Harnesses balance **concurrent multi-surface access**, **instant rollback**, **branching exploration**, and **cross-device sync** using four storage architectures:

1. **SQLite in WAL Mode (`OpenCode`, `OpenClaw`, `Hermes`, `fx`):**
   * **OpenCode:** Migrated from flat-file JSON to `~/.local/share/opencode/opencode.db` (Drizzle ORM on `bun:sqlite` / `node:sqlite`) with `journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`, and `foreign_keys = ON`. Stores `sessions` (with `parentID` for subagent trees), `messages`, and granular `parts`.
   * **OpenClaw:** `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` (`better-sqlite3`), storing session history alongside **FTS5** (BM25) + **`sqlite-vec`** (vector similarity) indexes over chunked Markdown workspace files (`SOUL.md`, `AGENTS.md`, `USER.md`, `MEMORY.md`, `memory/YYYY-MM-DD.md`).
   * **Hermes:** `~/.hermes/state.db` (or `$HERMES_HOME/profiles/<profile_name>/state.db`) in **WAL** mode with **FTS5** indexing (`session_search` tool for discovery, sliding-window scrolling, and direct reads), paired with size-capped Markdown (`MEMORY.md` ~2,200 chars, `USER.md` ~1,375 chars) and optional external memory plugins (e.g., **Honcho** dialectic reasoning).
   * **`fx`:** Local SQLite + structured directories under `~/.fx/sessions/` plus JSONL usage/trace logs (`~/.fx/usage.jsonl`), supporting durable `libfx` resume (`-r`, `-c`) and `fx session fork`.
2. **JSONL Tree-Structured Sessions (`Pi`, `OMP`, `Claude Code`):**
   * **Pi & OMP:** Append-only **JSONL** files where every entry carries an `id` and `parentId`. `SessionManager` reconstructs active LLM context by walking backward from the current leaf node to the root. Users can branch or time-travel in place (`/tree`, `/branch-here`) without duplicating files. `OMP` adds configurable long-term memory (`off`, `local` rollout summaries, or **Hindsight** `retain`/`recall`/`reflect`).
   * **Claude Code:** `QueryEngine` persists user, assistant, progress, attachment, and `compact_boundary` records via `recordTranscript()` and `flushSessionStorage()` (enabling `--resume` even after mid-turn termination), alongside subagent sidechains (`recordSidechainTranscript()`), `FileStateCache`, and `memdir/` (`MEMORY.md` capped at `MAX_ENTRYPOINT_LINES = 200` and `MAX_ENTRYPOINT_BYTES = 25_000`).
3. **Shadow Git Repositories (`OpenCode`):**
   * Initializes an isolated shadow Git repository in `~/.local/share/opencode/snapshot/<project-id>`. Before tool execution steps, OpenCode stages and captures tree snapshots (`git add --all`, `git write-tree`), enabling deterministic diff computation and atomic `/undo` (`<Leader> u`) / `/redo` (`<Leader> r`) of both conversation turns and workspace files without polluting the user's Git history.
4. **Cloud-Synced Threads (`Amp`):**
   * Conversation state, tool calls, and file edits are persisted server-side as permanent URLs (`ampcode.com/threads/<id>`) with visibility tiers (*Private*, *Unlisted*, *Workspace-shared*, *Enterprise Group-shared*), allowing seamless continuation across CLI, IDE, web, and remote runners (which isolate concurrent threads in separate Git worktrees).

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Harness as "Harness Runtime"
    participant DB as "SQLite WAL / JSONL / Cloud"
    participant Snap as "Shadow Git / Worktree"

    rect rgb(235, 245, 255)
        Note over User,Snap: Normal Turn Persistence & Snapshot
        User->>Harness: Submit prompt
        Harness->>DB: Append user record (SQLite WAL / JSONL id+parentId / Cloud Thread)
        Harness->>Snap: Capture pre-step tree (OpenCode git write-tree) or isolate worktree (Amp/OMP)
        Harness->>DB: Persist tool_call, tool_result, & assistant parts
    end

    rect rgb(255, 245, 235)
        Note over User,Snap: Recovery, Undo, or Branching
        alt OpenCode /undo
            User->>Harness: Trigger /undo
            Harness->>Snap: Restore pre-step Git tree snapshot
            Harness->>DB: Revert turn messages in opencode.db
        else Pi / OMP /tree Branch
            User->>Harness: Pivot via /tree
            Harness->>DB: Walk JSONL parentId chain to new leaf & inject BranchSummaryEntry
        else Crash / Resume (Claude Code / fx / Hermes)
            User->>Harness: Resume (--resume / -r / session_search)
            Harness->>DB: Reload transcript or query FTS5 state.db
        end
    end
```

---

## 4. Context Engineering, Compaction & KV-Cache

As demonstrated by Chroma's *Context Rot* study (July 2025, evaluating 18 frontier models across ~195,000 calls) and Anthropic's *Effective Context Engineering* (September 2025), model accuracy degrades non-uniformly long before advertised context limits due to attention dilution. Harnesses combat this through tiered compaction, external memory, and KV-cache discipline:

* **Multi-Tier Compaction (`Claude Code`):** `queryLoop()` runs an ordered pipeline designed to defer lossy summarization as long as possible:
  1. `getMessagesAfterCompactBoundary(messages)`
  2. `applyToolResultBudget()` — offloads oversized tool outputs to disk.
  3. `snipCompactIfNeeded()` (`HISTORY_SNIP`) — lightweight history snipping.
  4. `microcompact()` — clears old tool-result contents for `COMPACTABLE_TOOLS` (or uses `CACHED_MICROCOMPACT` cache edits).
  5. `contextCollapse.applyCollapsesIfNeeded()` (`CONTEXT_COLLAPSE`) — projects collapsed views without destroying granular history.
  6. `autocompact()` — triggers `compactConversation()` or `trySessionMemoryCompaction()` at `effectiveContextWindow - AUTOCOMPACT_BUFFER_TOKENS`, guarded by a `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` circuit breaker.
  If a 413 overflow still occurs, `queryLoop()` falls back to `contextCollapse.recoverFromOverflow()` and `reactiveCompact.tryReactiveCompact()`.
* **In-Place Compaction (`Hermes`):** Triggered at ~50% of the model's context window (or `threshold_tokens`, or `/compress`), Hermes prunes/summarizes older conversation heads **in place**—recording boundaries in `state.db` and rejoining the recent live tail in memory rather than splitting into parent/child session chains. Pruned details remain searchable via `session_search` (FTS5).
* **Handoff Replacing Compaction (`Amp`):** Amp explicitly removed lossy `/compact` summary-stacking. Instead, **Handoff** extracts essential state, goals, and relevant files from a bloated thread to initialize a clean, focused new thread (e.g., *"Handoff to implement the plan"*).
* **Tree Branch Summaries (`Pi` & `OMP`):** `Pi` appends a `CompactionEntry` storing a summary, token metrics, and `firstKeptEntryId` to clip older nodes from active context while keeping full history on disk. When pivoting branches via `/tree`, it generates a `BranchSummaryEntry` (`branch_summary`) with `readFiles` / `modifiedFiles` metadata so abandoned-branch findings are preserved. `OMP` inherits this model and triggers automatic compaction at user-message boundaries.
* **Background Pruning & Hooks (`OpenCode`):** `compaction.ts` (`compaction.auto: true`, `prune: true`) prunes stale/repetitive tool outputs against `models.dev` context ceilings and runs background summarization preserving recent turns verbatim, allowing plugins to inject persistent strings or override prompts via `experimental.session.compacting`.
* **Byte-Range Result Handles (`fx`):** `read_tool_result` keeps large tool outputs out of the main context window by returning byte-range handles that the agent reads selectively on demand—mirroring Manus's *Filesystem as External Memory* pattern and Claude Code's `applyToolResultBudget()`.
* **KV-Cache Prefix Stability & Tool Masking (`Manus` & `Claude Code`):**
  * *Manus Production Patterns:* Keep system prompts and tool definitions static at the prefix with an append-only history to maximize KV-cache hit rates (slashing TTFT and cost), and **mask/disable tools via state or prompt instructions rather than mutating or deleting tool schemas mid-session** (which invalidates the KV-cache). Also preserve raw errors in context (*Keep Mistakes Visible*) so the model can self-correct.
  * *Claude Code Fork Prefix Sharing:* `buildForkedMessages()` (`tools/AgentTool/forkSubagent.ts`) substitutes a constant `FORK_PLACEHOLDER_RESULT` for all parent `tool_use` blocks so every forked subagent shares a **byte-identical prompt-cache prefix** with the parent and sibling forks.
  * *Progressive Skill Disclosure:* `OpenCode`, `Claude Code`, `Hermes`, `Amp`, `fx`, and `OMP` all adopt `SKILL.md` progressive disclosure—loading only skill names/descriptions at startup and injecting full instructions lazily upon invocation.
