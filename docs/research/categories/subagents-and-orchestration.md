# Subagents & Multi-Agent Orchestration Across Agent Harnesses

> [!NOTE]
> **Scope & Sources:** This synthesis compares subagent architectures, context isolation strategies, orchestration patterns, and safety guardrails across eight agent harnesses—**Pi**, **Claude Code**, **OpenCode**, **OpenClaw**, **Hermes**, **Oh My Pi (OMP)**, **Amp**, and **`fx`**—grounded strictly in the observed repository analyses and foundational literature survey (`research_papers_and_literature.md`).

---

## 1. Subagent Models & Philosophies

Agent harnesses sit along a spectrum from **deliberate core omission** (pushing delegation to shell primitives or user extensions) to **batteries-included, role-specialized, or worktree-isolated swarms**.

| Harness | Primary Primitives | Core Philosophy | Execution & Isolation Model |
| :--- | :--- | :--- | :--- |
| **Pi** (`pi-coding-agent`) | *None in core* (`bash` / `tmux` or TypeScript extensions) | **Radical Minimalism & Malleability:** 4-tool core (`read`, `write`, `edit`, `bash`), sub-1000-token system prompt, zero hidden context injections. | Users spawn external processes via `bash`/`tmux` or implement custom orchestration in hot-reloadable Pi Packages. |
| **Claude Code** | `AgentTool` (`runAgent.ts`), `Task.ts` / `tasks.ts`, `FORK_AGENT`, `coordinatorMode`, `TeamCreateTool`, `SendMessageTool`, `EnterWorktreeTool` | **Typed Unified Task Registry + Cache-Aware Forking:** First-class local, remote, teammate, workflow, and dream tasks with strict concurrency and prompt-cache optimization. | Isolated `ToolUseContext` (`createSubagentContext()`) with sidechain transcripts, or prefix-sharing `FORK_AGENT` (`buildForkedMessages()`). |
| **OpenCode** | `task` tool (`packages/opencode/src/tool/task.ts`), Primary (`plan` / `build`) & Subagent (`@general` / custom) personas | **Dual-Mode Primary Personas + Resumable Child Sessions:** Clean separation between read-only planning (`plan`) and full execution (`build`), plus specialized child delegation. | Dedicated child sessions linked via `parentID` in SQLite; supports foreground blocking, background execution, and `task_id` resumption. |
| **OpenClaw** | `sessions_spawn`, `sessions_send`, multi-agent Gateway bindings | **Always-On Multi-Agent Gateway:** Single Gateway hosts multiple isolated agent brains (`workspace-<agentId>`, `agentDir`) with lane-serialized turns. | Async child sessions (`agent:<agentId>:subagent:<uuid>`) returning `runId` and `childSessionKey`, with hierarchical nesting (`maxSpawnDepth: 2`). |
| **Hermes** | `delegate_task`, `async_delegation` (`spawn`, `check`, `steer`, `collect`, `cancel`, `list`), `advanced-delegation` plugin | **Context-Protected Child `AIAgent`s:** Keep heavy scratchpad reasoning and tool outputs out of the main thread; return only synthesized summaries. | Isolated child `AIAgent` instances with fresh context windows, dedicated terminal sessions, scoped toolsets, and model profile routing. |
| **OMP** (`oh-my-pi`) | `task` (`packages/coding-agent/src/task/`), `packages/thread/`, `parallel.ts` semaphore, Agent Hub UI | **Batteries-Included "Ant Colony":** Direct fork of Pi that reverses Pi's minimalism to pack IDE primitives and parallel worktree subagents into core. | Background worker threads over RPC running in isolated Git worktrees (`~/.omp/`), returning schema-validated JSON. |
| **Amp** | `Task`, `Oracle` (`oracle`), `Librarian` (`librarian`), `Finder`, `Handoff` | **Specialist Routing & Thread Handoff:** Combine general `Task` isolation with read-only frontier specialists and clean thread transitions instead of lossy compaction. | Isolated subagent context windows, read-only specialist roles, isolated Git worktrees per runner thread, and cloud-synced Handoff threads. |
| **`fx`** | Built-in subagent delegation, `permissions.zig`, `@ai-sdk/harness-fx` (`HarnessAgent`) | **Unix Utility & Non-Escalating Safety:** Minimal Zig binary (~7.6–8 MiB) built for scrollback, sandboxes, and fail-closed privilege bounds. | Child agent sessions with per-subagent model/effort settings, shared parent step budgets, and strict non-escalating permissions. |

### Key Philosophical Contrasts
- **Why Pi Omits Built-In Subagents:** Created by Mario Zechner as a transparent alternative to feature-heavy "spaceship" assistants, Pi restricts its core to four tools (`read`, `write`, `edit`, `bash`) and avoids hidden prompt injections or unpredictable background context updates. Subagents, plan modes, and background daemons are intentionally excluded from core; users who want them use `bash`/`tmux` or install TypeScript extensions.
- **OMP's Reversal of Pi:** `oh-my-pi` (`omp`) forks Pi's core loop and dual-queue (`steer`/`followUp`) UX but takes the opposite architectural stance—shipping 31+ tools, LSP/DAP wiring, native MCP, and an "Ant Colony" `task` subsystem with Git worktree workers and an Agent Hub TUI.
- **Amp's Role Specialization & Handoff:** Rather than treating all subagents as generic workers, Amp pairs generic `Task` subagents with distinct built-in specialists: **`Oracle`** (deep-reasoning frontier models such as OpenAI o-series/o3 for architecture and review, read-only), **`Librarian`** (remote repos, public GitHub, external docs, read-only), and **`Finder`** (local workspace search). It also replaces `/compact` summary-stacking with **Handoff**, extracting core state into a fresh thread.
- **OpenCode's Primary vs. Subagent Split:** OpenCode separates top-level conversational modes—**`build`** (full read/write/shell) and **`plan`** (read-only analysis), switchable via `Tab` or `/agents`—from child subagents (`@general` or Markdown/JSON-configured agents) invoked via the `task` tool.

---

## 2. Context Isolation & Prompt-Cache Sharing

As established in *Effective Context Engineering for AI Agents* (Anthropic, 2025), *Context Rot* (Chroma, 2025), and Manus AI's KV-cache engineering guidelines (`research_papers_and_literature.md`), treating the context window as a finite attention budget requires balancing **isolation** (preventing main-thread pollution and attention dilution) against **KV-cache reuse** (preserving an append-only, byte-identical prefix to slash Time-To-First-Token and cost).

### 2.1 Isolated `createSubagentContext` vs. Cache-Sharing `buildForkedMessages` (`Claude Code`)
Claude Code implements both ends of this trade-off explicitly:
1. **Isolated Subagents (`tools/AgentTool/runAgent.ts`):**
   - `runAgent()` constructs an isolated `ToolUseContext` via `createSubagentContext()`.
   - Async subagents receive a no-op `setAppState` (while `setAppStateForTasks` still points to the root store) and isolated `localDenialTracking`.
   - Subagents can attach additive frontmatter `mcpServers` (`initializeAgentMcpServers()`), frontmatter hooks (`registerFrontmatterHooks()`), and separate **sidechain transcripts** (`recordSidechainTranscript()`).
2. **Cache-Sharing Fork Subagents (`tools/AgentTool/forkSubagent.ts`):**
   - When `FORK_SUBAGENT` is enabled and `subagent_type` is omitted, `FORK_AGENT` inherits the parent's `renderedSystemPrompt`, exact tool pool (`useExactTools`), and conversation history.
   - `buildForkedMessages()` replaces parent `tool_use` results with a constant `FORK_PLACEHOLDER_RESULT` so that **all fork children share a byte-identical prompt-cache prefix**, maximizing KV-cache hits across parallel children.
   - Recursion is blocked via `isInForkChild()`.

### 2.2 Summary-Only & Handle-Based Returns (`Hermes`, `Amp`, `fx`)
- **`Hermes` (`delegate_task`):** Intermediate tool outputs, file reads, and scratchpad reasoning remain inside the child `AIAgent`'s fresh context window and dedicated terminal session; **only the final synthesized summary** is returned to the parent context window.
- **`Amp` (`Task`):** Spawns subagents in isolated context windows so heavy search or review output does not pollute the main thread, returning concise summaries. When a main thread itself grows bloated, **Handoff** extracts goals, essential state, and relevant files to initialize a clean new thread.
- **`fx`:** Combines child-session isolation with byte-range tool result handles (`read_tool_result`) so large outputs stay out of the main context window unless explicitly paged in.

### 2.3 Schema-Validated Structured JSON (`OMP`)
- **`OMP` (`packages/coding-agent/src/task/`):** Instead of returning free-form prose summaries that can drift or leak verbose logs, OMP subagents execute in background worker threads (`packages/thread/`) and return **schema-validated JSON** results back to the primary agent loop.

### 2.4 Persistent Child Sessions (`OpenCode`, `OpenClaw`)
- **`OpenCode` (`task` tool):** Spawns a dedicated child session linked to its parent via `parentID` in SQLite. Callers can pass `task_id` to **resume** an existing subagent session with its full prior history rather than re-explaining context.
- **`OpenClaw` (`sessions_spawn`):** Spawns isolated child sessions (`agent:<agentId>:subagent:<uuid>`) with per-agent model assignment (e.g., frontier model for the orchestrator, cheaper/local model for workers) and pipes results back on completion.

---

## 3. Orchestration Patterns

### 3.1 Coordinator-Worker (`Claude Code` `coordinatorMode`)
Activated via `CLAUDE_CODE_COORDINATOR_MODE` (`coordinator/coordinatorMode.ts`), Claude Code replaces the main agent's role with a dedicated orchestrator:
- Uses `AgentTool` (`subagent_type: "worker"`), `SendMessageTool` (to continue existing workers that already have loaded context), and `TaskStopTool`.
- Prohibits lazy delegation and enforces a structured **Research $\rightarrow$ Synthesis $\rightarrow$ Implementation $\rightarrow$ Verification** workflow, optionally coordinated through a shared `scratchpadDir`.
- Every async unit of work is tracked in `AppState` (`Task.ts`, `tasks.ts`) with typed prefix IDs (`a` = `local_agent`, `r` = `remote_agent`, `t` = `in_process_teammate`, `b` = `local_bash`, `w` = `local_workflow`, `m` = `monitor_mcp`, `d` = `dream`) and lifecycle states (`pending` | `running` | `completed` | `failed` | `killed`).

### 3.2 Foundational Multi-Agent & Workflow Patterns (`research_papers_and_literature.md`)
Production harness orchestration maps directly to the taxonomy in Anthropic's *Building Effective Agents* (2024) and multi-agent systems literature:
- **Orchestrator-Workers:** A central LLM dynamically decomposes tasks, delegates to workers, and synthesizes results—exemplified by **Magentic-One** (Fourney et al., 2024, built on **AutoGen**'s conversable agents), where a lead Orchestrator tracks progress and recovers from stalls across **WebSurfer**, **FileSurfer**, **Coder**, and **ComputerTerminal**, and mirrored in **Claude Code** `coordinatorMode` and **OpenClaw** `maxSpawnDepth: 2`.
- **Evaluator-Optimizer:** Iterative feedback loop between a generator LLM and an evaluator LLM against explicit criteria—seen in **Amp**'s `Oracle` review loop and **OMP**'s `Plan -> Inspect -> Edit -> Run -> Debug -> Test -> Verify` loop with live LSP/DAP diagnostics.
- **SOP / Role Assembly Line & Routing:** **MetaGPT** (Hong et al., 2023) encodes Standardized Operating Procedures into specialized roles with structured intermediate artifacts; **Amp** applies runtime routing across `Task`, `Oracle`, `Librarian`, and `Finder`, while **Hermes** (`advanced-delegation`) and **OpenClaw** route subagents to role-specific model profiles.

### 3.3 Async Spawn / Collect / Steer (`Hermes`, `OpenClaw`, `Claude Code`)
- **`Hermes` (`async_delegation`):** Exposes a non-blocking toolset of six primitives—`spawn`, `check`, `steer`, `collect`, `cancel`, and `list`—allowing top-level interactive sessions to fan out parallel research or multi-repo tasks without blocking the primary chat loop. (Conversely, one-shot runs, cron jobs, and inline gateway chats wait synchronously.)
- **`OpenClaw` (`sessions_spawn` & `sessions_send`):** `sessions_spawn` returns `runId` and `childSessionKey` immediately and pipes results back on completion; `sessions_send` delivers messages between known sessions/agents, gated by tool profiles and `tools.sessions.visibility`.
- **`Claude Code` (`isBackgrounded: true`):** Backgrounded agents enqueue `<task-notification>` XML messages into the process-global message queue (`enqueuePendingNotification()`), scoped by `agentId` so `query.ts` drains notifications only for the intended recipient.

### 3.4 Git Worktree Isolation (`OMP`, `Amp`, `Claude Code`)
- **`OMP`:** Spawns autonomous subagents in **isolated Git worktrees** stored under `~/.omp/` (or `$PI_CONFIG_DIR`), coordinated via `packages/thread/` RPC and a concurrency semaphore (`parallel.ts`).
- **`Amp`:** Cloud runners and web composers spin up **isolated Git worktrees / sibling checkouts** per thread so concurrent agent threads never collide on the working tree.
- **`Claude Code`:** Provides `EnterWorktreeTool` and `createAgentWorktree()` (in `bridge/` / `tools/`) for isolated worktree execution across local and remote-control sessions.

### 3.5 Agent2Agent (`A2A`) Protocol (`research_papers_and_literature.md`)
While harness-internal subagents share a runtime or local filesystem, the **Agent2Agent (A2A)** protocol (Google $\rightarrow$ Linux Foundation `a2aproject`) standardizes **cross-runtime, cross-organization** collaboration over JSON-RPC 2.0 / HTTP(S) with SSE streaming and async push notifications:
- **Opacity Preservation:** Peer agents collaborate without sharing memory, internal prompts, or proprietary code.
- **Primitives:** **Agent Cards** (JSON capability/auth discovery), **Tasks**, **Messages**, **Parts**, and **Artifacts** for synchronous, streaming, or long-running human-in-the-loop workflows.

---

## 4. Guardrails: Permissions, Concurrency & Depth/Step Limits

| Harness | Permission Bounding | Concurrency Limits | Step / Depth / Recursion Limits |
| :--- | :--- | :--- | :--- |
| **`fx`** | **Strict Non-Escalation (`permissions.zig`):** Subagents never inherit more authority than their parent; subagents, MCP tools, and dynamic tools fail closed. | Supports parallel subagent delegation and live session tracking (`fx sessions --live`). | **Shared Step Caps:** Safety step caps bound total steps across the parent + nested subagent tree. |
| **`Claude Code`** | `shouldAvoidPermissionPrompts` auto-denies interactive prompts for background agents; `awaitAutomatedChecksBeforeDialog` for coordinator workers; fail-closed `isConcurrencySafe: false`. | `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY` (default `10`) for concurrent tools; `StreamingToolExecutor` isolates sibling `Bash` errors via `siblingAbortController`. | `isInForkChild()` guards against recursive `FORK_AGENT` spawning; `maxBudgetUsd` & `taskBudget` bound cost. |
| **`Hermes`** | Child `AIAgent`s receive scoped toolsets and dedicated terminal sessions; `pre_tool_call` hook fails closed on timeout. | `delegation.max_concurrent_children` (defaulting to ~10 concurrent tasks). | Recursion depth and background pools are capped (forcing inline execution if limits are reached). |
| **`OpenClaw`** | `sessions_send` gated by tool profiles and `tools.sessions.visibility`; non-main/untrusted sessions can be Docker/Podman/OpenShell sandboxed (`workspaceAccess: "none"`). | Per-session lane cap of `1` (FIFO); global `main` and `subagent` lanes bounded by `agents.defaults.maxConcurrent`; foreground turns get 15s/30s head start. | `maxSpawnDepth: 2` bounds hierarchical orchestrator $\rightarrow$ worker nesting. |
| **`OpenCode`** | Subagents declare scoped permissions in Markdown/JSON; `FileTime.assert` (stale-read detection) and `FileTime.withLock` (per-file write serialization). | Session locking prevents colliding turns on the same session; `batch` tool caps payload size and excludes `plan_exit`. | Subagent definitions support explicit per-agent **step limits** alongside temperature and model overrides. |
| **`OMP`** | Inherits Pi's `tool_call` hook for programmatic gating; Rust `crates/iso` isolation PAL (`isoResolve`, `isoStart`, `isoStop`). | Concurrency semaphore (`parallel.ts`) bounds parallel Git worktree workers. | Schema-validated JSON output contracts constrain worker return payloads. |
| **`Amp`** | Read-only specialists (`Oracle`, `Librarian`) cannot mutate files; policy plugins (`tool.call` in `@ampcode/plugin`) and `amp.guardedFiles.allowlist`. | Git worktrees / sibling checkouts isolate concurrent threads on disk. | **Handoff** replaces unbounded context growth by resetting into a clean, focused thread. |
| **`Pi`** | No built-in permission theater ("YOLO mode" by default), relying on `tool_call` extension hooks or Gondolin micro-VM sandboxes. | Dual queues (`steer` / `followUp`) default to `"one-at-a-time"` evaluation boundaries. | No built-in subagent tree; bounded by user/OS `bash` or extension logic. |

---

## 5. Architecture & Sequence Diagrams

### 5.1 Synchronous & Async Subagent Delegation (`spawn` $\rightarrow$ `work` $\rightarrow$ `task-notification` / `collect`)

Illustrates how `Hermes` (`async_delegation`), `Claude Code` (`isBackgrounded: true` + `enqueuePendingNotification()`), and `OpenClaw` (`sessions_spawn`) decouple parent turn loops from child execution while keeping intermediate tool noise out of the parent context.

```mermaid
sequenceDiagram
    autonumber
    participant Parent as "Parent Agent Loop"
    participant Queue as "Task Registry / Notification Queue"
    participant Child as "Isolated Child Agent (Fresh Context)"
    participant Tools as "Scoped Tools / Terminal"

    alt "Synchronous Delegation (e.g., OpenCode task / Hermes inline)"
        Parent->>Child: "spawn(prompt, scopedTools)"
        loop "Child Reasoning Loop"
            Child->>Tools: "Execute read / bash / search"
            Tools-->>Child: "Verbose raw outputs (isolated)"
        end
        Child-->>Parent: "Return synthesized summary or JSON"
    else "Asynchronous Delegation (Hermes async_delegation / Claude Code / OpenClaw)"
        Parent->>Queue: "spawn(task) -> returns taskId / runId"
        Queue->>Child: "Start background child session"
        Parent->>Parent: "Continue primary turn without blocking"
        opt "Mid-flight adjustment (Hermes)"
            Parent->>Child: "steer(taskId, guidance)"
        end
        loop "Background Child Execution"
            Child->>Tools: "Execute isolated work"
            Tools-->>Child: "Intermediate outputs"
        end
        Child->>Queue: "Enqueue task-notification XML / completion event"
        Parent->>Queue: "collect(taskId) or drain pending notifications"
        Queue-->>Parent: "Deliver final result to intended agentId"
    end
```

### 5.2 Coordinator + Parallel Worktree Workers (`Claude Code` / `OMP` Pattern)

Illustrates `Claude Code`'s `coordinatorMode` (`Research -> Synthesis -> Implementation -> Verification`) combined with `OMP`'s parallel Git worktree workers (`parallel.ts` semaphore + schema-validated JSON) and `Claude Code`'s `FORK_AGENT` prefix-sharing option.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Coord as "Coordinator / Primary Loop"
    participant Sem as "Semaphore / Task Registry (parallel.ts)"
    participant W1 as "Worker 1 (Git Worktree A)"
    participant W2 as "Worker 2 (Git Worktree B)"
    participant Store as "Shared Scratchpad / Repo"

    User->>Coord: "Submit complex multi-file task"
    Note over Coord: "Phase 1: Research & Synthesis"
    Coord->>Sem: "Spawn parallel workers (bounded concurrency)"
    par "Isolated Worktree Execution"
        Sem->>W1: "Dispatch subtask A (isolated worktree + context)"
        W1->>W1: "Edit, lint (LSP), and test in Worktree A"
        W1-->>Sem: "Return schema-validated JSON / summary"
    and
        Sem->>W2: "Dispatch subtask B (isolated worktree + context)"
        W2->>W2: "Edit, lint (LSP), and test in Worktree B"
        W2-->>Sem: "Return schema-validated JSON / summary"
    end
    Sem-->>Coord: "Aggregated worker results"
    opt "Follow-up needed on existing worker (Claude Code SendMessageTool)"
        Coord->>W1: "SendMessageTool(workerId, verification task)"
        W1-->>Coord: "Updated verification result"
    end
    Coord->>Store: "Merge / integrate verified changes"
    Coord-->>User: "Final synthesized report"
```

### 5.3 Specialist Routing & Handoff (`Amp` `Oracle` / `Librarian` / `Handoff` Pattern)

Illustrates `Amp`'s routing between local workspace search (`Finder`), read-only deep reasoning (`Oracle`), external repo/doc research (`Librarian`), and clean thread transitions (`Handoff`).

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Main as "Amp Main Thread (smart / deep)"
    participant Finder as "Finder (Local Search)"
    participant Lib as "Librarian (Read-Only External)"
    participant Oracle as "Oracle (Read-Only Frontier Reasoning)"
    participant Cloud as "Amp Cloud Threads"

    User->>Main: "Implement cross-repo feature"
    Main->>Finder: "Locate relevant local symbols & files"
    Finder-->>Main: "File paths & structural matches"
    Main->>Lib: "Research external framework / remote GitHub repo"
    Lib-->>Main: "External API & pattern summary"
    Main->>Main: "Draft plan & apply local edits + tests"
    Main->>Oracle: "Review architecture & diff (no file edits)"
    Oracle-->>Main: "Critique & edge-case findings"
    Main->>Main: "Apply fixes & verify feedback loop"
    opt "Thread context grows bloated"
        User->>Main: "Trigger Handoff"
        Main->>Cloud: "Extract goals, state & key files -> New Thread"
        Cloud-->>User: "Resume in clean, focused thread"
    end
```
