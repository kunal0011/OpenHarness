# Tool Calling, Concurrency, Race Conditions & Sandboxing Across 8 Agent Harnesses

This comparative analysis synthesizes how eight production AI agent harnesses—**OpenCode**, **OpenClaw**, **Pi**, **Oh My Pi (`omp`)**, **Hermes Agent**, **Amp**, **`fx`**, and **Claude Code**—design their tool schemas, schedule parallel vs. serial tool execution, prevent file/session/abort race conditions, and enforce permission and sandbox boundaries.

---

## Cross-Harness Comparison Matrix

| Harness | Tool Count & Execution Model | Parallel vs. Serial Execution | File-Level Race Prevention | Session / Message Serialization | Abort & Sibling Isolation | Permission & Sandbox Model |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Pi** (`pi-coding-agent`) | **4-tool core** (`read`, `write`, `edit`, `bash`); sub-1000 token prompt; no native MCP | Sequential tool-batch loop; polls steering after batch | Extension `tool_call` hooks only (no built-in file lock) | Dual queues: `steer` (`Enter`, post-batch) & `followUp` (`Alt+Enter`, post-run); `one-at-a-time` / `all` | `Escape` / UI abort; JSONL tree preserves history | "YOLO mode" by default; `tool_call` hooks & optional Gondolin micro-VM extensions |
| **OMP** (`oh-my-pi`) | **31+ IDE tools** (`hashline`, `ast-edit`, 14+ LSP ops, 28+ DAP ops, persistent Python/Bun kernels + loopback, native MCP) | Concurrent LSP diagnostics on read/write; parallel `task` subagents via semaphore (`parallel.ts`) | `hashline` content-hash anchoring + Tree-sitter `ast-edit`; isolated Git worktrees for subagents | Inherits Pi `steer`/`followUp` queues + `Escape` abort/restore & `Alt+Up` dequeue | Agent Hub UI for monitoring, steering, and killing background subagents | Pi `tool_call` hooks + TUI dialogs + Rust `crates/iso` (`isoResolve`/`isoStart`/`isoStop`) |
| **Claude Code** | **~40+ typed tools** (`Tool.ts` fail-closed defaults, Zod `inputSchema`, `ToolSearchTool` deferred schemas, MCP) | `StreamingToolExecutor` + `partitionToolCalls()` (`isConcurrencySafe`, cap `10`) | `FileStateCache` / `readFileState`; fail-closed serial barrier on `FileEditTool`/`FileWriteTool`; worktrees | `QueryEngine` drains `queuedCommandsSnapshot` strictly *after* tool execution; `FlushGate` on bridge | `abortController` -> `siblingAbortController` (`'sibling_error'`) -> `toolAbortController`; `interruptBehavior` (`cancel`/`block`) | 6-stage pipeline (`PreToolUse`, speculative Bash classifier, `canUseTool`, `PermissionDenied`); `@anthropic-ai/sandbox-runtime` (`sandbox-exec` / `bwrap`) |
| **OpenCode** | Zod-validated built-ins (`read`, `edit`, `shell`, `glob`, `grep`, `subagent`, `skill`, `webfetch`, `batch`, `task`), MCP, optional LSP | `batch` tool (bounded size, excludes `plan_exit`); parallel background `task` child sessions | `FileTime.assert` (read-before-write `mtime` check) + `FileTime.withLock` + shadow Git snapshots | Session locking + SQLite `opencode.db` (`WAL`, `busy_timeout = 5000`, `synchronous = NORMAL`) | `SessionProcessor` checks `input.abort.aborted`: `true` halts immediately, `false` triggers retry/backoff | Ordered `allow`/`ask`/`deny` rules (last-match-wins) + `permission.ask` hook; `packages/codemode` primitives |
| **OpenClaw** | Typed tool groups (`group:fs`, `group:runtime`, `memory_search`, browser, Canvas `A2UI`, device nodes `camera.*`/`system.run`), MCP | Global lane caps (`main`: `max(8, CPU * 4)`); foreground turns get 15s/30s head start over background/cron | Containerized `workspaceAccess` (`none`/`ro`/`rw`); `sessions_spawn` isolation | Per-session FIFO lane (`session:<key>`, cap `1`); `steer`/`followup`/`collect`/`interrupt`; debounce & overflow drop | Non-preemptive per-session lane; `interrupt` queue mode | `dmPolicy` (`pairing`/`allowlist`), cryptographic node approvals, Docker/Podman/OpenShell/SSH sandboxes |
| **Hermes Agent** | **60+ tools** in toolsets + **Programmatic Tool Calling** (`execute_code` Python script over UDS RPC), MCP | `execute_code` loops in 1 turn (zero context cost); `async_delegation` (~10 concurrent children) | Isolated terminal sessions per `delegate_task`; SQLite `state.db` in `WAL` mode | SQLite `WAL` for reads; lacks granular per-session turn lock (known race on concurrent webhooks/callbacks, e.g. `#1468`) | `async_delegation` exposes `cancel` primitive; `pre_tool_call` fails closed on timeout | Gateway pairing/allowlists; `pre_tool_call` hook; `write_approval` for skills; Bubblewrap, Docker, Singularity, SSH, Modal, Daytona, Vercel Sandbox |
| **Amp** | Built-ins (`Finder`, `Painter`, `Task`, `Oracle`, `Librarian`, `sg_find_references`), `AMP_TOOLBOX` scripts, MCP | Parallel tool calls by frontier models; parallel cloud threads | Isolated Git worktrees / sibling checkouts per thread; read-only `Oracle`/`Librarian` | Server-synced cloud threads; Handoff replaces compaction | Remote runners ("orbs") survive local disconnects; `tmux` attach | No default prompts (relies on Git/tests); `@ampcode/plugin` `tool.call` hooks, `amp.permissions`, `guardedFiles.allowlist` |
| **`fx`** | Batteries-included Zig native tools (FS, login-shell with `AI_AGENT=fx`, web, byte-range `read_tool_result`), `libfx` custom tools, MCP | Concurrent background watchers & parallel subagents | Local SQLite + JSONL state; native execution inside sandbox boundary | SQLite + structured `~/.fx/sessions/` directories | Bounded **safety step caps** across parent + subagent trees | Fail-closed `permissions.zig`: `auto` triggers **secondary safety review model** (prompt injection / harm); `ask`/`yolo`; `/trust`; `@ai-sdk/sandbox-vercel` |

---

## 1. Tool Schema & Execution Models

Harnesses diverge sharply on how many tools they expose to the model and how tool calls are represented:

### 1.1 Minimalist Core vs. Batteries-Included IDE
* **Radical Minimalism (`Pi`):** Ships with only **4 built-in tools** (`read`, `write`, `edit`, `bash`) and a sub-1000-token (~150-word) system prompt. `Pi` deliberately omits native MCP support from core to prevent context-window bloat from large tool schemas and unpredictable prompt injections, relying on standard CLI composability (`bash` + `read`) and optional TypeScript extensions (`pi.setActiveTools`).
* **IDE-in-the-Terminal (`OMP`):** Forks `Pi` in the opposite direction, packing **31+ built-in tools** (`read`, `write`, `edit`/`hashline`, `ast-edit`, `ast-grep`, `grep`, `glob`, `bash`, `eval`, `wait`, `task`, `web_search`, `browser`, `github`, `todo`, `ask`), **14+ LSP operations** (TypeScript, Biome, Pyright, `rust-analyzer`), **28+ DAP operations** (`lldb`, `dlv`, `debugpy`), native MCP discovery (`discoverMCPServers`), and persistent Python/Bun execution kernels with a loopback bridge (`read`, `search`, `task` callable from inside REPL cells).
* **Schema-Validated & Deferred Tooling (`Claude Code`, `OpenCode`, `fx`, `Amp`, `OpenClaw`):**
  * **Claude Code** defines ~40+ tools via `buildTool()` (`Tool.ts`) with Zod `inputSchema` validation, semantic `validateInput()`, and `ToolSearchTool` so deferred tool schemas are not loaded until requested (returning `buildSchemaNotSentHint()` if a model calls an unloaded deferred tool).
  * **OpenCode** enforces end-to-end Zod schemas across built-in tools, plugins, and Hono REST/OpenAPI routes.
  * **`fx`** keeps large outputs out of context using byte-range tool result handles (`read_tool_result`) and signals child processes with `AI_AGENT=fx`.
  * **Amp** pairs built-ins (`Finder`, `Painter`, `Task`, `Oracle`, `Librarian`, Sourcegraph `sg_find_references`) with Unix-executable custom toolboxes (`AMP_TOOLBOX` / `.amp/tools/`).
  * **OpenClaw** groups typed tools (`group:fs`, `group:runtime`, `memory_search`) alongside browser CDP, Canvas (`A2UI`), and WebSocket device nodes (`camera.*`, `screen.record`, `location.get`, `system.run`).

### 1.2 Programmatic Tool Calling & CodeAct
* **CodeAct (Wang et al., ICML 2024, arXiv:2402.01030):** Replaces single-turn JSON tool calls with **executable Python code** in an interactive interpreter/sandbox, achieving up to **20% higher success rates** than JSON/text formats across 17 LLMs by leveraging native control flow (loops, conditionals, variable composition).
* **Hermes `execute_code`:** Operationalizes programmatic tool calling in production. Instead of burning multiple LLM inference turns for mechanical loops or batch data processing, `execute_code` runs a Python script in a child process on the agent host that invokes Hermes tools over a **Unix domain socket (UDS) RPC** channel—executing multi-step logic in a single zero-context-cost turn.
* **ACI & Schema-as-Prompt Principles:** Academic and production literature (`SWE-agent`, Anthropic's *Writing effective tools for AI agents*, BFCL) highlights that embedding worked examples in schemas lifts complex parameter accuracy from ~72% to ~90%, while consolidating micro-endpoints into cohesive workflow tools (typically keeping active tools under ~30) avoids selection degradation and parallel argument-mixing.

---

## 2. Parallel vs. Serial Tool Execution

When an LLM emits multiple tool calls in a single turn, harnesses must balance throughput against shared-state corruption and LLM protocol constraints (every `tool_call_id` must receive a matching result in order):

* **Claude Code (`StreamingToolExecutor` & `partitionToolCalls`):**
  * Every tool declares `isConcurrencySafe` and `isReadOnly`, both defaulting to `false` (fail-closed) in `Tool.ts`. Read-only tools (`FileReadTool`, `GrepTool`, `GlobTool`) opt into `isConcurrencySafe: () => true`. If `inputSchema.safeParse` or `isConcurrencySafe()` throws, both executors fall back to `false`.
  * **Non-streaming (`services/tools/toolOrchestration.ts`):** `partitionToolCalls()` groups consecutive concurrency-safe tools into parallel batches (`runToolsConcurrently()`, capped at `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY`, default `10`) and isolates each non-concurrency-safe tool into a singleton serial batch (`runToolsSerially()`). State mutations (`contextModifier`) from concurrent tools are queued by `toolUseID` and applied deterministically in block order after the batch completes.
  * **Streaming (`services/tools/StreamingToolExecutor.ts`):** Begins executing `tool_use` blocks as soon as they arrive in the stream. `canExecuteTool()` starts a tool only if no tools are currently executing, or if the new tool *and all currently executing tools* are `isConcurrencySafe`. Any non-concurrent tool acts as a serial barrier (`if (!tool.isConcurrencySafe) break`). Results are buffered in `tools: TrackedTool[]` and yielded in original `tool_use` order via `getCompletedResults()`, while `pendingProgress` streams immediately.
* **OpenCode (`batch` tool):** Provides an explicit `batch` tool (`packages/opencode/src/tool/batch.ts`) allowing the model to bundle independent tool calls with built-in guardrails: upper bounds on batch size (slicing oversized payloads) and explicit exclusion of control-flow or unsafe nested tools (such as `plan_exit`).
* **OMP:** Runs 14+ LSP operations concurrently on code reads/writes to surface compiler/type diagnostics immediately, and fans out parallel subagents in isolated Git worktrees bounded by a concurrency semaphore (`parallel.ts`) and `packages/thread/` RPC synchronization.
* **Hermes, Amp, `fx`, OpenClaw & Pi:**
  * **Hermes** fans out parallel research/multi-repo work via `async_delegation` (`spawn`/`check`/`steer`/`collect`/`cancel`/`list`, bounded by `delegation.max_concurrent_children` ~10).
  * **Amp** executes parallel tool calls from frontier models and runs concurrent threads in separate cloud runners/worktrees.
  * **`fx`** supports concurrent background dev servers/watchers and parallel subagents bounded by global step caps.
  * **OpenClaw** bounds cross-session concurrency via global lanes (`main` scaling with `max(8, CPU * 4)`) and gives foreground user turns a bounded head start (15s over normal work, 30s over cron/heartbeat).
  * **Pi** iterates sequentially over each tool call in a turn before polling `getSteeringMessages()`.

---

## 3. Race Condition Prevention

### 3.1 File-Level Race Prevention
* **Stale-Read Detection & Per-File Locks (`OpenCode`):**
  * `FileTime.assert(sessionID, filepath)` (`packages/opencode/src/file/time.ts`) enforces a strict *read-before-write* invariant by recording the `mtime` of every file read in a session. Before mutating a file, it checks `stats.mtime > recordedTime`; if an IDE formatter, user, or another process modified the file on disk since the read, the write aborts with an error.
  * `FileTime.withLock()` serializes concurrent write operations targeting the same file path so parallel tool calls cannot interleave bytes or overwrite each other.
  * A hidden **shadow Git repository** (`~/.local/share/opencode/snapshot/<project-id>`) captures `git write-tree` snapshots before tool steps for deterministic `/undo` and `/redo`.
* **Content-Hash & AST Anchoring (`OMP`):** `hashline` binds code chunks to cryptographic/structural hashes and `ast-edit` binds edits to Tree-sitter AST nodes, allowing patches to succeed even when line numbers shift or concurrent edits occur.
* **Fail-Closed Serial Barriers & Cache Tracking (`Claude Code`):** `FileEditTool` and `FileWriteTool` keep `isConcurrencySafe: false` so `StreamingToolExecutor` and `partitionToolCalls()` never run concurrent writes. `QueryEngine` maintains `FileStateCache` / `readFileState` (also used to deduplicate prefetched memory attachments).
* **Git Worktree Isolation (`Amp`, `OMP`, `Claude Code`):** `Amp` threads, `OMP` `task` subagents, and `Claude Code` bridge/worktree tools (`EnterWorktreeTool`, `createAgentWorktree()`) isolate concurrent agent branches into separate Git worktrees so working trees cannot collide.

### 3.2 Session, Message & Storage Serialization
* **Per-Session FIFO Lanes (`OpenClaw`):** Every session (`session:<key>`) runs inside a lane-aware FIFO queue with a strict concurrency cap of `1`—turns never preempt an active run. Inbound bursts are managed via configurable `messages.queue.mode` (`steer`, `followup`, `collect`, `steer-backlog`, `interrupt`), quiet-window debouncing (`debounceMs`, 500–1000ms), capacity caps (`messages.queue.cap`, default 20), and overflow drop policies (`summarize` | `old` | `new`).
* **Dual-Queue Steering (`Pi` & `OMP`):** Sending a plain prompt mid-run errors (`Agent is already processing`) unless routed to one of two queues:
  * **`steer` (`Enter`):** Polled via `getSteeringMessages()` *after* the current tool execution batch finishes and *before* the next LLM call.
  * **`followUp` (`Alt+Enter`):** Polled via `getFollowUpMessages()` *only after* `agent_end`.
  * Both support `"one-at-a-time"` (default) or `"all"` modes. `OMP` adds `Escape` abort/restore and `Alt+Up` to pull queued items back into the editor.
* **Turn-Boundary Draining (`Claude Code`):** `queryLoop()` drains `queuedCommandsSnapshot` via `getAttachmentMessages()` strictly *after* tool execution completes so `tool_result` and user messages never interleave in API history, and uses `FlushGate` in `bridge/` for remote message ordering.
* **SQLite WAL + `busy_timeout` (`OpenCode`, `Hermes`, `OpenClaw`, `fx`):**
  * **OpenCode** (`opencode.db` via Drizzle ORM) sets `journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`, and `foreign_keys = ON`.
  * **Hermes** (`state.db`) uses SQLite WAL mode so CLI, TUI, gateway, and workers do not block each other on reads—though the Hermes analysis notes that without a granular per-session turn lock, overlapping webhook wake-ups or async delegation callbacks can still race on the same active session (e.g., issue `#1468`).

### 3.3 Abort & Sibling Isolation
* **Hierarchical `AbortController`s (`Claude Code`):** `StreamingToolExecutor` structures cancellation as `toolUseContext.abortController` $\rightarrow$ `siblingAbortController` $\rightarrow$ `toolAbortController`.
  * If a `Bash` tool fails, `StreamingToolExecutor` aborts `siblingAbortController` with `'sibling_error'`, killing dependent sibling shell commands without aborting the parent query.
  * Conversely, if a user rejects a permission dialog, `toolAbortController` bubbles up to `toolUseContext.abortController` to end the turn cleanly.
  * Tools declare `interruptBehavior(): 'cancel' | 'block'` so mid-turn user interrupts (`signal.reason === 'interrupt'`) abort only `'cancel'` tools while letting `'block'` tools finish.
* **User Cancel vs. Timeout Differentiation (`OpenCode`):** `SessionProcessor` inspects `input.abort.aborted`: when `true` (user cancellation), execution halts immediately without retries; when `false` (provider timeout or unexpected `AbortError` / stream drop), it routes through retry/backoff logic instead of freezing the session.

---

## 4. Permissions & Sandboxing

### 4.1 Permission Architectures
* **Fail-Closed + Secondary Safety Review Model (`fx`):** `src/core/permissions/permissions.zig` defaults to `auto`, running routine read/search/local dev commands directly while routing dynamic shell commands, out-of-workspace writes, or MCP calls through a **secondary safety review model** that checks for *prompt injection* and *machine harm*. Supports `ask`, `full-access` (`yolo`), `.fx.json` allow/deny rules, directory-scoped `/trust` for MCP, strict subagent non-escalation (subagents never exceed parent permissions), and host-only credential isolation.
* **Multi-Stage Pipeline (`Claude Code`):** `ToolPermissionContext` (`default`, `plan`, `auto`, `bypassPermissions`, `bubble`) drives a 6-stage pipeline: (1) Zod schema validation, (2) `tool.validateInput()`, (3) speculative Bash allow-classifier (`startSpeculativeClassifierCheck()`), (4) `PreToolUse` hooks, (5) `resolveHookPermissionDecision()` + rule checks + `canUseTool()`, and (6) `PermissionDenied` hooks for classifier denials. Background agents set `shouldAvoidPermissionPrompts` to auto-deny interactive prompts.
* **Rule-Based Last-Match-Wins (`OpenCode`):** Evaluates ordered `allow` / `ask` / `deny` rules in `opencode.json` / agent frontmatter across `read`, `edit`, `shell`, `glob`, `grep`, `subagent`, `skill`, and `webfetch`, extensible via `permission.ask` plugin hooks.
* **Zero-Trust Messaging & Node Approvals (`OpenClaw` & `Hermes`):** Both default to blocking unknown DM senders via `allowlist` / pairing codes (`OpenClaw` 8-char `dmPolicy: "pairing"`; `Hermes` `hermes pairing approve`), with `OpenClaw` additionally requiring cryptographic device pairing + local node exec approvals before `system.run` executes, and `Hermes` failing closed on `pre_tool_call` hook timeouts and gating `skill_manage` with `write_approval`.
* **Hook-Driven / Minimalist (`Pi`, `OMP`, `Amp`):** `Pi` ("YOLO mode") and `Amp` omit interactive approval prompts by default, relying on `tool_call` extension/plugin hooks (`pi.on('tool_call')`, `@ampcode/plugin`, `amp.guardedFiles.allowlist`) and Git/test feedback loops; `OMP` adds TUI permission dialogs on top of Pi's hooks.

### 4.2 Sandbox & Isolation Backends

| Sandbox Mechanism | Isolation Boundary | Cold Start | Harnesses Using It |
| :--- | :--- | :--- | :--- |
| **Seatbelt (`sandbox-exec`) / Bubblewrap (`bwrap`)** | macOS MAC profiles & Linux user/network namespaces | Instant (<50ms) | **Claude Code** (`@anthropic-ai/sandbox-runtime` / `srt`), **Hermes** (Bubblewrap backend) |
| **Docker / Podman** | Linux namespaces, cgroups, seccomp (shared host kernel) | ~1–3s | **OpenClaw** (`docker`/`podman`), **Hermes** (`docker`) |
| **Singularity** | HPC / scientific container runtime | Container | **Hermes** |
| **gVisor / Cloud Hypervisor (`Modal`)** | User-space kernel intercepting syscalls (or VM) | ~1–2s | **Hermes** (`modal` backend) |
| **MicroVMs (`Vercel Sandbox`, `Daytona`, `Gondolin`, `Firecracker`)** | Hardware virtualization / dedicated guest kernel or ephemeral cloud workspace | <500ms–1s (snapshots) | **`fx`** (`@ai-sdk/sandbox-vercel`), **Hermes** (`vercel-sandbox`, `daytona`), **Pi** (Gondolin extensions) |
| **SSH / Remote Orbs / Native Isolation** | Remote VM execution or Rust PAL (`crates/iso`) | Variable | **OpenClaw** (`ssh`/`openshell`), **Hermes** (`ssh`), **Amp** (remote orbs), **OMP** (`crates/iso`) |

---

## 5. Architectural Sequence Diagrams

### 5.1 Streaming Parallel Tool Execution + Serial Barrier (`Claude Code` Pattern)

```mermaid
sequenceDiagram
    autonumber
    participant API as "LLM Stream (callModel)"
    participant STE as "StreamingToolExecutor"
    participant Read1 as "FileReadTool (isConcurrencySafe: true)"
    participant Read2 as "GrepTool (isConcurrencySafe: true)"
    participant Edit as "FileEditTool (isConcurrencySafe: false)"
    participant QL as "queryLoop"

    API-->>STE: "tool_use #1 (FileReadTool)"
    STE->>STE: "canExecuteTool() -> true (queue empty)"
    STE->>Read1: "Start parallel execution"

    API-->>STE: "tool_use #2 (GrepTool)"
    STE->>STE: "canExecuteTool() -> true (all active are safe)"
    STE->>Read2: "Start parallel execution"

    API-->>STE: "tool_use #3 (FileEditTool)"
    STE->>STE: "canExecuteTool() -> false (barrier: wait for Read1 & Read2)"

    Read2-->>STE: "Complete #2 (buffered in TrackedTool[])"
    Note right of STE: "Wait for #1 before yielding #2 to preserve tool_use order"
    Read1-->>STE: "Complete #1 (siblingAbortController unaffected)"
    STE-->>QL: "getCompletedResults() yields #1, then #2"

    STE->>STE: "All active finished -> release serial barrier"
    STE->>Edit: "Execute #3 exclusively (toolAbortController)"
    Edit-->>STE: "Complete #3"
    STE-->>QL: "getRemainingResults() yields #3 + apply contextModifiers"
```

### 5.2 Per-Session Lane Serialization + Mid-Run Steering (`OpenClaw` / `Pi` Pattern)

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Lane as "OpenClaw Session Lane (session:<key>, cap: 1)"
    participant Loop as "Embedded Pi Agent Loop"
    participant Tools as "Tool Execution Batch"
    participant Q as "Dual Queue (steer / followUp)"

    User->>Lane: "Message A"
    Lane->>Loop: "Acquire lock (cap 1) & start Turn 1"
    Loop->>Tools: "Execute tool batch"

    par "User sends messages mid-run"
        User->>Q: "Enter -> steer('Check auth.ts instead')"
        User->>Q: "Alt+Enter -> followUp('Write summary')"
    end

    Tools-->>Loop: "Tool batch finishes"
    Loop->>Q: "Poll getSteeringMessages() (before next LLM call)"
    Q-->>Loop: "Pop 'Check auth.ts instead' (one-at-a-time)"
    Loop->>Loop: "Inject steering node & run Turn 2"

    Loop->>Loop: "No more tool_calls -> agent_end"
    Loop->>Q: "Poll getFollowUpMessages() (only after agent_end)"
    Q-->>Loop: "Pop 'Write summary' -> start chained turn"
    Loop-->>Lane: "Release session lock when queues empty"
```

### 5.3 Stale-Read / File-Lock Race Prevention (`OpenCode` / `OMP` Pattern)

```mermaid
sequenceDiagram
    autonumber
    participant Agent as "Agent Tool Runtime"
    participant FT as "OpenCode FileTime / OMP Hashline"
    participant Snap as "Shadow Git Snapshot / Worktree"
    participant Disk as "Workspace File (auth.ts)"
    participant Ext as "External IDE / Formatter"

    Agent->>FT: "read(auth.ts)"
    FT->>Disk: "Read content + record mtime (or line hashes)"
    Disk-->>Agent: "File contents + mtime / hash anchors"

    opt "External process mutates file concurrently"
        Ext->>Disk: "Auto-format / save (updates mtime & lines)"
    end

    Agent->>Snap: "Capture pre-edit tree (git write-tree)"
    Agent->>FT: "edit(auth.ts) -> FileTime.withLock(filepath)"
    FT->>Disk: "FileTime.assert(): check stats.mtime > recordedTime"

    alt "mtime changed (OpenCode stale-read)"
        FT-->>Agent: "Abort write: stale-read error (require fresh read)"
    else "mtime unchanged (or OMP hashline anchor matches)"
        FT->>Disk: "Apply serialized write / hash-anchored patch"
        Disk-->>FT: "Write complete"
        FT-->>Agent: "Release lock & return diff / LSP diagnostics"
    end
```
