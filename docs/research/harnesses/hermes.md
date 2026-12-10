# Hermes Agent (`NousResearch/hermes-agent`) — Technical Architecture & E2E Analysis

## 1. Overview & Repository Details

**Hermes Agent** is an open-source, model-agnostic autonomous AI agent harness developed by **Nous Research** ([`NousResearch/hermes-agent`](https://github.com/NousResearch/hermes-agent)). It is designed to overcome the stateless "cold-start" limitation of traditional LLM assistants by combining a persistent, multi-tiered memory system with an autonomous procedural skill-learning loop and a unified multi-platform gateway.

### Key Metadata & Runtime
- **Repository:** `NousResearch/hermes-agent`
- **License:** MIT License
- **Primary Language & Runtime:** **Python 3.11** (bootstrapped via `uv`, with Node.js dependencies for auxiliary tooling/desktop integrations)
- **Installation:**
  - Linux / macOS / WSL2: `curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash` (or via `scripts/install.sh` on `main`)
  - Windows (PowerShell): `iex (irm https://hermes-agent.nousresearch.com/install.ps1)`
  - Package install: `pipx install hermes-agent`
- **Model & Provider Agnostic:** Supports Nous Portal (OAuth), OpenRouter, OpenAI-compatible endpoints, Anthropic models, and local/custom inference servers via `base_url` configuration.

### Design Philosophy
1. **Self-Improving Closed Learning Loop:** Rather than re-deriving solutions from scratch every session, Hermes observes multi-step workflows, distills recurring patterns into portable `SKILL.md` procedures, reuses them in future tasks, and refines/patches them when errors or edge cases occur.
2. **Decoupled, Always-On Runtime:** Engineered to run anywhere—from a local laptop CLI/Desktop app to a \$5 VPS, GPU cluster, or serverless cloud sandboxes (Modal, Daytona)—with state decoupled from the client interface.
3. **Unified Multi-Platform Presence:** A single agent identity, memory store, and skill library can be accessed seamlessly across a local Terminal UI (TUI), desktop app, scheduled cron jobs, and external messaging platforms.

---

## 2. Functional Requirements

| Capability Area | Functional Details & Entrypoints |
| :--- | :--- |
| **CLI & Interactive TUI** | Primary `hermes` CLI (`hermes_cli`) provides `hermes` (interactive chat/TUI), `hermes setup` / `hermes setup --portal` (OAuth + Tool Gateway wizard), `hermes model` (provider/model switching), `hermes doctor` (dependency/key diagnostics), `hermes desktop` (Desktop UI), and `hermes dump` (diagnostic config summary). |
| **Messaging Gateway** | Single background daemon (`hermes gateway`, `hermes gateway setup`, `hermes gateway install`, `hermes gateway ensure`) acting as a unified fan-out layer across **Telegram, Discord, Slack, WhatsApp (`wacli`/Business API), Signal (`signal-cli`), Email, and Microsoft Teams**. Supports native attachments/media, cross-channel session continuity, `allowed_users` allowlists, and time-sensitive pairing codes (`hermes pairing approve <platform> <code>`). |
| **Scheduled Tasks & Cron** | Built-in `cronjob` tool allows creating, listing, updating, pausing, resuming, running, and removing scheduled tasks. Supports pre-check scripts, URL monitors, and `no_agent: true` flags to execute deterministic checks without waking the LLM unless an anomaly or update occurs. Results can be pushed proactively to messaging channels. |
| **Persistent Cross-Session Memory** | Combines local curated markdown files (`~/.hermes/memories/MEMORY.md` and `USER.md`), SQLite-backed conversation/session history (`~/.hermes/state.db` with FTS5 full-text search via `session_search`), and optional external memory provider plugins (e.g., **Honcho**). |
| **Autonomous Skill Creation** | Uses the `skill_manage` tool to create, update, and patch `SKILL.md` files under `~/.hermes/skills/` following the `agentskills.io` standard. Supports a `write_approval` human-in-the-loop gate to stage autonomous skill mutations for review before committing. |

---

## 3. System Architecture

Hermes Agent is organized into modular subsystems separating the orchestration loop, tool registry, persistence layer, execution sandboxes, and external gateways.

```
+-----------------------------------------------------------------------+
|                        Client & Event Surfaces                        |
|  CLI / TUI (cli.py)  |  Desktop  |  Messaging Gateway  |  Cron Daemon |
+----------------------------------+------------------------------------+
                                   |
                                   v
+-----------------------------------------------------------------------+
|                    Core Agent Facade (run_agent.py)                   |
|  - hermes_bootstrap (UTF-8 stdio) & _early_recovery                   |
|  - AIAgent class & _launch_cwd_for_session                            |
|  - agent/conversation_loop.py & turn_*.py (ReAct / Tool-Call Loop)    |
+----------+-----------------------+-----------------------+------------+
           |                       |                       |
           v                       v                       v
+--------------------+  +---------------------+  +----------------------+
| Tools & Extensions |  | Persistence & Memory|  | Terminal / Sandboxes |
| - model_tools.py   |  | - state.db (WAL)    |  | - Local / Bubblewrap |
| - toolsets.py /    |  | - FTS5 session_     |  | - Docker             |
|   tools/toolsets   |  |   search            |  | - Singularity (HPC)  |
| - MCP servers      |  | - MEMORY.md/USER.md |  | - SSH (Remote VM)    |
| - Plugins & Hooks  |  | - Honcho / Providers|  | - Modal / Daytona    |
| - SKILL.md         |  | - In-place compact. |  | - Vercel Sandbox     |
+--------------------+  +---------------------+  +----------------------+
```

### 3.1 Agent Loop (`run_agent.py` & `AIAgent`)
- **`run_agent.py` (Facade & Bootstrap):** Imports `hermes_bootstrap` (cross-platform UTF-8 stdio setup) and runs `_early_recovery.restore_interrupted_pull()` to recover from interrupted Git updates or CLI states. Exposes the `AIAgent` class for programmatic and CLI execution (`agent.run_conversation(...)`).
- **`agent/conversation_loop.py` & `turn_*.py`:** Executes the iterative reasoning-and-action (tool-calling) loop, managing system prompt assembly, provider runtime resolution, context compaction checks, and tool-call interception.
- **Session Context (`_launch_cwd_for_session`):** Maintains stable working directories across local and remote/containerized terminal backends.
- **Tool Dispatch (`model_tools.py` & `toolsets.py` / `tools/toolsets`):** Organizes 60+ built-in tools into configurable toolsets (Web/Search, Terminal/Files, Browser CDP, Media, Memory/Recall, Cron, Orchestration). Routes calls through `model_tools.handle_function_call` after running plugin `pre_tool_call` hooks.

### 3.2 Gateway & Daemon
- Implemented as a persistent background service (`hermes gateway`) that multiplexes incoming events from messaging platforms into the shared `AIAgent` runtime, memory store, and skill library.
- **Security Model:** Defaults to blocking unknown senders. Unauthenticated messages trigger a time-sensitive pairing code approved locally via `hermes pairing approve <platform> <code>`, supplemented by static `allowed_users` allowlists.
- **Tool Gateway:** A single Nous Portal OAuth setup (`hermes setup --portal`) provisions both LLM access and core Tool Gateway capabilities (web search, image generation, text-to-speech, browser automation).

### 3.3 Terminal & Sandbox Backends
To prevent destructive host-level mistakes (`rm -rf`) or prompt-injection escalation, Hermes abstracts shell and code execution behind pluggable terminal backends:
- **Local / Bubblewrap:** Direct host execution or lightweight Linux namespace sandboxing.
- **Docker:** Ephemeral or persistent container isolation for the filesystem and process tree.
- **Singularity:** Container runtime tailored for High-Performance Computing (HPC) and scientific environments.
- **SSH:** Remote command execution delegated to a dedicated sandbox VM.
- **Modal:** Serverless CPU/GPU cloud sandboxes that hibernate when idle to minimize cost.
- **Daytona:** Ephemeral, isolated developer workspaces provisioned per task.
- **Vercel Sandbox:** Cloud microVM sandbox support.

### 3.4 Memory & FTS5 Session Search (`state.db`)
- **SQLite Backbone (`~/.hermes/state.db`):** Replaces fragmented JSONL logs with a unified SQLite database storing conversation histories, structured session metadata, token counts, and system prompt snapshots. Multi-profile setups isolate databases under `$HERMES_HOME/profiles/<profile_name>/state.db`.
- **WAL Mode:** Configured in Write-Ahead Logging (WAL) mode to support concurrent reads/writes across CLI, TUI, gateway, and background worker processes.
- **FTS5 Indexing & `session_search`:** Uses SQLite's FTS5 full-text search extension to index historical turns without requiring external vector embeddings. The `session_search` tool supports discovery queries, sliding-window scrolling around anchor messages, and direct reads so the agent can retrieve exact past snippets, errors, or file paths after context compression.

---

## 4. End-to-End User Flow

The following sequence diagram traces a complete request from either the CLI or Messaging Gateway through context assembly, the LLM tool loop, sandboxed execution, autonomous learning, and response delivery.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Surface as CLI / Messaging Gateway
    participant Agent as AIAgent (run_agent.py)
    participant Memory as state.db & Memory (MEMORY.md / Honcho)
    participant LLM as LLM Provider
    participant Hooks as Plugin Hooks (pre/post_tool_call)
    participant Sandbox as Toolset / Sandbox Backend
    participant Skills as skill_manage (SKILL.md)

    User->>Surface: Send prompt (Terminal or Telegram/Discord/Slack)
    Surface->>Surface: Verify pairing / allowlist (if Gateway)
    Surface->>Agent: Route normalized message + session_id

    Note over Agent,Memory: Context & Session Assembly
    Agent->>Memory: Load session history (state.db) & check compaction threshold
    Agent->>Memory: Inject frozen MEMORY.md, USER.md & Honcho conclusions
    Agent->>Skills: Load progressive SKILL.md metadata (names/descriptions)

    loop Conversation Turn (agent/conversation_loop.py)
        Agent->>LLM: Send assembled prompt, tools & history
        LLM-->>Agent: Return tool_call(s) or final text

        alt Tool Call Requested
            Agent->>Hooks: Run pre_tool_call (policy/guardrail, fail-closed)
            Hooks-->>Agent: Allow (or Block)
            alt Sandboxed / Terminal / Code Exec
                Agent->>Sandbox: Execute via Docker/Modal/Daytona/SSH/Local or execute_code (UDS RPC)
                Sandbox-->>Agent: Return stdout/stderr/result
            else Subagent Delegation
                Agent->>Sandbox: delegate_task -> spawn isolated child AIAgent
                Sandbox-->>Agent: Return synthesized summary only
            end
            Agent->>Hooks: Run post_tool_call (audit/telemetry/sync)
        end
    end

    Note over Agent,Skills: Memory & Skill Learning
    Agent->>Memory: Persist turns to state.db; trigger Honcho dialectic analysis
    opt Repeated or Refined Workflow
        Agent->>Skills: skill_manage creates/patches SKILL.md (gated by write_approval if enabled)
    end

    Agent-->>Surface: Deliver final response
    Surface-->>User: Render in TUI or reply natively on chat platform
```

---

## 5. Key Capabilities Deep Dive

### 5.1 Tool Calling, Parallel/Async Execution & Session Locking
- **Programmatic Tool Calling (`execute_code`):** Instead of burning multiple LLM inference turns for mechanical loops or batch data processing, `execute_code` runs a Python script in a child process on the agent host. The script invokes Hermes tools directly over a **Unix domain socket (UDS) RPC** channel, executing multi-step logic in a single zero-context-cost turn.
- **Asynchronous Subagent Delegation (`async_delegation`):** A non-blocking toolset providing `spawn`, `check`, `steer`, `collect`, `cancel`, and `list` primitives. Parent agents can fan out parallel research or multi-repo tasks without blocking the primary chat loop, bounded by `delegation.max_concurrent_children` (defaulting to ~10 concurrent tasks).
- **Concurrency, Session Locking & Race Conditions:**
  - At the storage layer, `state.db` uses **SQLite WAL mode** so CLI, gateway, and background workers do not block each other on reads.
  - At the turn/session layer, concurrent incoming user messages or overlapping server-side webhook wake-ups and asynchronous delegation callbacks on the same active session can introduce race conditions (e.g., duplicate concurrent turns or overwritten context state, tracked in repository issues such as `#1468` and server-side wake-up edge cases) when granular per-session locking is absent.

### 5.2 Subagents & Delegation (`delegate_task`)
- **Isolated Child `AIAgent`s:** `delegate_task` spawns child `AIAgent` instances with fresh context windows, dedicated terminal sessions, and scoped toolsets.
- **Context Protection:** Intermediate tool outputs, file reads, and scratchpad reasoning stay inside the child agent; only the final synthesized summary is returned to the parent context window.
- **Execution Modes & Depth Limits:** Top-level interactive sessions can delegate asynchronously, whereas one-shot runs, cron jobs, and inline gateway chats wait synchronously for completion. Recursion depth and background pools are capped (forcing inline execution if limits are reached).
- **Model Profile Routing:** The `advanced-delegation` plugin enables routing subagents to specific named model profiles or distinct endpoints (e.g., smaller/faster models for research, larger models for synthesis).

### 5.3 Extensibility: MCP, `SKILL.md`, Plugins & Connectors
- **Model Context Protocol (MCP):** Configured under `mcp_servers` in `~/.hermes/config.yaml`. Supplies live external tools and SaaS/database/browser capabilities alongside Hermes's 60+ built-in tools.
- **`SKILL.md` (`agentskills.io` Standard):** Skills are portable folders containing a `SKILL.md` file (YAML frontmatter + Markdown instructions) and optional scripts/templates under `~/.hermes/skills/`. Hermes uses **progressive disclosure**—loading only metadata at startup and injecting full instructions on demand—ensuring compatibility with skills authored for Claude Code, Cursor, or Codex (`hermes skills install`).
- **Autonomous Skill Lifecycle:** Follows an **Observe $\rightarrow$ Distill $\rightarrow$ Reuse $\rightarrow$ Refine** loop. After successfully completing a recurring multi-step workflow (typically 3+ times), Hermes distills it via `skill_manage`, reuses it on future prompts, and patches it when errors arise. An automated background **Curator** prunes stale or failed skills.
- **Plugins & Lifecycle Hooks:** Plugins register via `register(ctx)` to add tools, config wrappers, single-select **Context Engines** / **Memory Providers**, and lifecycle hooks:
  - `pre_tool_call`: Policy/guardrail hook (fails closed on timeout) that can inspect arguments or block dangerous calls (e.g., credential leaks or destructive commands).
  - `post_tool_call`: Observer hook receiving tool name, arguments, result, duration, and status for JSONL auditing, telemetry, or external sync.
- **Third-Party Connectors:** Built-in integrations for messaging platforms, Chromium browser automation over CDP (`browser_exec` + Camofox plugin), `x_search` (X/Twitter), and OAuth via Nous Portal.

### 5.4 Context Compression & Memory Architecture
Hermes separates **working context**, **durable curated facts**, **episodic session recall**, and **dialectic user modeling**:

1. **In-Place Context Compression (Compaction):**
   - Triggered automatically when a session hits a context ratio threshold (defaulting to ~50% of the model's window) or `threshold_tokens`, or manually via `/compress`.
   - Uses **in-place compaction** (pruning/summarizing older conversation heads, recording boundaries/metadata in `state.db`, and rejoining the recent live tail in memory) rather than splitting into fragmented parent/child session chains.
2. **Curated Durable Markdown (`~/.hermes/memories/`):**
   - **`MEMORY.md`** (~2,200-character limit): Agent's operational notes, project conventions, environment facts, and tool quirks.
   - **`USER.md`** (~1,375-character limit): User profile, preferences, communication style, and workflow expectations.
   - Both are injected as a **frozen snapshot** into the system prompt at session start and updated via built-in memory tools.
3. **Episodic Recall (`state.db` + FTS5):**
   - `session_search` queries FTS5-indexed history across current and archived sessions to recover details pruned during compaction.
4. **External Memory Providers (Honcho & Catalog Plugins):**
   - **Honcho (`hermes-plugin-honcho`):** Maintained by Plastic Labs; runs background **dialectic reasoning** after turns to synthesize conclusions and an evolving cognitive model of the user, injecting relevant awareness at turn start across CLI and messaging platforms (`hermes plugins install honcho && hermes memory setup honcho`).
   - Other supported catalog memory providers include **Supermemory, Mem0, Hindsight, OpenViking, Holographic, ByteRover, and RetainDB**, which hook into pre-compaction, session-end, and context-injection lifecycles.
