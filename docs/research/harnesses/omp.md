# Oh My Pi (`can1357/oh-my-pi` / `omp`) — Technical Architecture & E2E Analysis

## 1. Overview & Repo Details

- **Repository & Package:** `can1357/oh-my-pi` on GitHub (CLI command: `omp`), built by **can1357** / Stencil Labs; published on npm as `@oh-my-pi/pi-coding-agent` and `@oh-my-pi/pi-agent-core`. (Distinct from `oh-my-opencode`—`oh-my-pi` is a direct fork of Mario Zechner's `pi` coding agent.)
- **Language & Runtime:** Hybrid monorepo combining **TypeScript / JavaScript running on Bun** (managed via Bun/Yarn workspaces) with a substantial **Rust core** (~80k lines of Rust) compiled to native N-API addons.
- **Philosophy ("Batteries-Included IDE in the Terminal"):**
  - Where upstream Pi prioritizes radical minimalism (4 tools, no MCP, no built-in subagents), `oh-my-pi` takes the opposite stance: packing full IDE primitives directly into the agent's core harness so the model can inspect, edit, lint, debug, and verify code with structured tooling.
  - **Agentic Loop:** `Plan -> Inspect -> Edit -> Run -> Debug -> Test -> Verify`.

---

## 2. Functional Requirements

| Capability | Details |
| :--- | :--- |
| **Interactive TUI** | Rich terminal UI inherited and extended from Pi's TUI, with live steering/follow-up queues, `Escape` abort/restore, `Alt+Up` to pull queued items back into the editor, and an Agent Hub UI for monitoring/steering/killing background subagents. |
| **RPC & Headless Modes** | Machine-readable RPC mode for CI/CD pipelines, containerized workflows, automated enterprise scripts, and IDE companion extensions (including a VS Code companion extension). |
| **SDK Embedding** | Direct Bun/TS embedding via `@oh-my-pi/pi-coding-agent`, exporting `createAgentSession`, `SessionManager`, `AuthStorage`, `ModelRegistry`, and discovery modules for extensions, skills, prompts, and MCP servers. |
| **Session Tree & Branching** | Inherits Pi's tree-structured session model (`/tree` time-travel and branching) with branch summarization to carry context across abandoned paths. |
| **Compaction** | Automatic and manual context compaction summarizing older transcript blocks and tool outputs (typically at user-message boundaries) to stay within token limits. |
| **Long-Term Memory** | Configurable memory backends (`off`, `local` rollout summaries, or external servers like **Hindsight** via `retain`, `recall`, and `reflect`). |

---

## 3. Architecture

### Hybrid Monorepo Structure (`packages/` & `crates/`)
1. **TypeScript / Bun Packages (`packages/`):**
   - `@oh-my-pi/pi-agent-core`: Core agent loop, message queues, and runtime state.
   - `@oh-my-pi/pi-coding-agent`: Main CLI, TUI, `SessionManager`, 31+ built-in tools, LSP/DAP wiring, subagent orchestration (`packages/coding-agent/src/task/`), and discovery modules.
   - `packages/thread/`: Background worker thread and RPC synchronization for subagents.
2. **Rust Native Crates (`crates/`):**
   - Prefixed with `omp-*` (e.g., `omp-natives`, `omp-builtins`, `omp-ast`, `omp-edit`) and `crates/iso` (`@oh-my-pi/pi-natives`), exposed to Bun/Node via N-API.
   - Handles low-level OS operations, isolation/sandboxing Platform Abstraction Layer (`isoResolve`, `isoStart`, `isoStop`), embedded PTY/shell management, fast search/grep, and Tree-sitter AST parsing/summarization.

### Key Architectural Subsystems
- **Per-Role Model Routing & Fallback Chains:** Supports 60+ LLM providers with role-based model assignment (e.g., primary reasoning model, secondary "advisor" model, fast helper model) and automatic fallback chains.
- **LSP & DAP Wiring:** 14+ LSP operations (TypeScript, Biome, Pyright, `rust-analyzer`) run concurrently on code reads/writes to feed real-time diagnostics and symbol/reference updates back into the loop. 28+ DAP operations hook into `lldb`, `dlv`, and `debugpy` for live stack inspection and expression evaluation.
- **Persistent Execution Kernels:** Runs a persistent Python kernel and JavaScript/Bun worker equipped with a loopback bridge so code inside REPL cells can call back into native agent tools (`read`, `search`, `task`).
- **State Directory:** Configuration, profiles, logs, skills (`~/.omp/agent/skills`), and git worktrees live under `~/.omp/` (or `$PI_CONFIG_DIR`).

---

## 4. User Flow (E2E)

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant TUI as "OMP TUI / RPC / VS Code"
    participant Core as "Agent Loop & Model Router"
    participant LLM as "Role-Routed LLM (60+ Providers)"
    participant Tools as "31+ Tools (hashline / ast-edit / bash / python)"
    participant Native as "Rust N-API & LSP / DAP"
    participant Sub as "Subagents (task / Git Worktrees)"

    User->>TUI: Submit prompt
    TUI->>Core: Start or queue (steer: Enter / followUp: Alt+Enter)

    loop Plan -> Inspect -> Edit -> Run -> Debug -> Verify
        Core->>LLM: Send context + active tools + MCP schemas
        LLM-->>TUI: Stream response & tool calls

        alt File Edit (hashline / ast-edit)
            Core->>Tools: Apply hash-anchored or Tree-sitter AST edit
            Tools->>Native: Execute Rust edit + trigger LSP diagnostics
            Native-->>Core: Updated file + compiler/type diagnostics
        else Persistent Python / Bash / DAP
            Core->>Tools: Run python cell, bash PTY, or debugpy/lldb/dlv
            opt Python loopback
                Tools->>Core: Call read / search / task from kernel
            end
            Tools-->>Core: Execution output / stack trace
        else Parallel Subagents (task)
            Core->>Sub: Spawn worker threads in isolated git worktrees
            Note right of Sub: Concurrency semaphore (parallel.ts)
            Sub-->>Core: Schema-validated JSON results
        end

        Core->>Core: Check steering queue (Enter) before next LLM call
    end

    Core->>Core: Check follow-up queue (Alt+Enter) on completion
    Core-->>TUI: Emit final response / RPC events
```

---

## 5. Key Capabilities

### Tool Calling, Editing & Queue Handling
- **31+ Built-in Tools:** Includes `read`, `write`, `edit` (`hashline`), `ast-edit`, `ast-grep`, `grep`, `glob`, `bash`, `eval`, `wait`, `task`, `web_search`, `browser`, `github`, `todo`, and `ask`.
- **Hashline (`hash-anchored edits`) & AST Edits:** Binds code chunks to cryptographic/structural hashes and Tree-sitter AST nodes so patches succeed even when line numbers shift or concurrent edits occur.
- **Steering & Follow-Up Queues:** Preserves Pi's dual-queue design (`Enter` for mid-run `steer` at the next safe boundary; `Alt+Enter` for post-run `followUp`), plus `Escape` to abort/restore and `Alt+Up` to pull queued items back into the editor.

### Subagents & Orchestration ("Ant Colony")
- First-class `task` subsystem (`packages/coding-agent/src/task/`) with `packages/thread/` RPC synchronization and a concurrency semaphore (`parallel.ts`).
- Spawns autonomous subagents in **isolated Git worktrees**, each configurable with its own system prompt, model role, and tool constraints, returning **schema-validated JSON** results to keep the primary context window clean.
- Companion automation service `robomp` (Python/FastAPI) supports automated GitHub issue triage and PR generation.

### Extensibility: Extensions, Skills, Prompts & MCP
- **TypeScript Extensions:** Inherits Pi's `pi.on(...)` lifecycle hooks (`session_start`, `tool_call`, `pi.setActiveTools`), custom slash commands, and TUI permission dialogs.
- **Skills & Prompts:** Loaded from `~/.omp/agent/skills` and discovered via SDK discovery modules.
- **Native MCP Support:** Unlike upstream Pi, `omp` natively supports the Model Context Protocol (`discoverMCPServers`), connecting to stdio/HTTP MCP servers to dynamically discover and invoke external tools alongside built-in ones.

### Multi-Channel & Embedding
- **Terminal:** `omp` CLI / TUI on Bun + Rust N-API.
- **IDE & CI/CD:** Machine-readable RPC mode and VS Code companion extension.
- **Programmatic SDK:** `@oh-my-pi/pi-coding-agent` (`createAgentSession`, `SessionManager`, `ModelRegistry`).
