# 05 — Architecture, Scaling & User-Centric Capabilities: Cross-Harness Benchmark & v2 Gap Analysis

> **Research-only deliverable** (no source changes). Owner: `arch-2`.  
> **Scope:** Deep architectural, scaling, reliability, security, and user-centric benchmark of **Braid** (`/Users/kunalkumar/Desktop/harness`) against 10 open-source and commercial agent harnesses:
> - **Open-source / CLI harnesses:** **Hermes** (`NousResearch/hermes-agent`), **`fx`** (`vercel-labs/fx`), **Amp** (Sourcegraph), **`pi`** (`@mariozechner/pi-coding-agent`), **oh-my-pi (`omp`)** (`can1357/oh-my-pi`), **`opencode`** (`anomalyco/opencode` / SST).
> - **Flagship coding apps & harnesses:** **OpenAI Codex** (`codex-rs` CLI + `codex app-server` JSON-RPC + Desktop + Cloud), **Google Antigravity (`agy`)** (Antigravity 2.0 Desktop + IDE + CLI + Python SDK), **GitHub Copilot Agent** (VS Code Agent HQ + ACP + Checkpoints + Coding Agent), and **Claude Code** (verified against read-only source at `/Users/kunalkumar/Desktop/src`).
>
> **Companion v2 Research Cross-References (Non-Duplication Boundary):**
> - Low-level turn-item streaming schemas (`item.started` / `item.delta` / `item.completed`) and interleaved UI rendering → [`02-turn-streaming-events.md`](./02-turn-streaming-events.md)
> - Shell process group management (`pgid`), PTY lifecycle, and background shell tasks → [`03-terminal-background-tasks.md`](./03-terminal-background-tasks.md)
> - Visual hierarchy, OKLCH color tokens, typography scale, and pane chrome simplification → [`04-design-system-ux.md`](./04-design-system-ux.md)
> - Exhaustive file-by-file current-state inventory → [`01-current-state-audit.md`](./01-current-state-audit.md)

---

## 1. Executive Summary

Braid (`packages/*`, `apps/desktop`, `apps/web`, `apps/envd`, `deploy/*`) already contains an unusually complete set of **foundational building blocks**: a Hono/Bun HTTP+SSE+WS gateway (`packages/gateway/src/server.ts`), a SQLite WAL metadata & FTS5 store (`packages/storage/src/sqlite-store.ts`), an append-only DAG transcript (`packages/storage/src/jsonl-tree.ts`), an external shadow-git snapshotter (`packages/storage/src/shadow-git.ts`), a 4-mode `ApprovalPolicyEngine` (`packages/sandbox/src/permission-engine.ts`), a multi-provider `ModelRegistry` with Ollama loopback discovery (`packages/core/src/model-registry.ts`), a Marketplace/Plugin reconciler (`packages/extensibility/src/marketplace-manager.ts`), a Yjs CRDT `RoomActor` (`packages/gateway/src/room-actor.ts`), an in-sandbox daemon (`apps/envd/src/index.ts`), and a 3-tier GCP `<$40/mo` budget guard (`deploy/budget-guard/index.ts`).

However, **code-level inspection reveals critical "last-mile" architectural fractures** where subsystems look complete in unit isolation but fail under concurrent multi-client load, real monorepo scale, small local models (`ollama/inkling-2-mini`), or end-to-end user workflows:

1. **No Shared Local Daemon & Global Singleton State Clobbering (`P0`):** `harness tui`, `harness acp`, `harness ask`, and Electron Desktop (`DaemonSupervisor`) each boot isolated in-process runtimes rather than attaching to one shared local daemon (`~/.harness/daemon.json`). Inside the daemon, `AgentEngine` (`packages/core/src/agent-engine.ts:1313-1341`) and `ApprovalPolicyEngine` (`packages/sandbox/src/permission-engine.ts:382-383`) store `currentModel`, `effortLevel`, `planMode`, and `mode` as **process-global scalar fields**, causing concurrent sessions/channels to overwrite each other's model and safety posture. Meanwhile, `createGatewayRuntime()` (`packages/cli/src/index.ts:1056-1085`) omits `storageAdapter`, leaving `seq` replay strictly in a 500-event volatile RAM ring buffer (`server.ts:99,3445`), and `DaemonClient` (`apps/desktop/src/lib/daemon-client.ts:254-345`) neither tracks `Last-Event-ID` nor auto-reconnects on socket drop.
2. **KV-Cache Prefix Poisoning & Deterministic Non-LLM Compaction (`P0`):** `AgentEngine` passes **zero** Anthropic `cacheControl` breakpoints (`agent-engine.ts:2179-2189`), mutates `systemPrompt` whenever `planMode` toggles (`agent-engine.ts:1694-1697`), mutates `tools` mid-turn via `syncActivatedTools` (`agent-engine.ts:1796`), and runs `CompactionPipeline` without an LLM `summarize` callback (`packages/cli/src/index.ts:837-845`, `compaction.ts:206-209`), causing Tier-2/3 compaction to silently truncate history to 10×160-char snippets (`deterministicSummary`).
3. **Pure-JS Full-Repo `grep` & Prompt-Only `@file` Mentions (`P0`/`P1`):** `grep` (`packages/tools/src/builtin/grep.ts:64,75-128`) throws unhandled `SyntaxError` on unescaped regexes and reads every file in the workspace sequentially into JS memory via `fs.readFile` (ignoring `.gitignore`) instead of spawning `rg`. Desktop `@` mentions (`SmartComposer.tsx:58`, `App.tsx:1509-1513`) cap discovery at 200 DFS files, support zero `@symbol`/`@folder`/`@git`/`@diagnostics`/`@url` providers, and prepend only a `[Attached workspace files: ...]` string without reading content.
4. **Small Local Model (`inkling-2-mini` / Ollama) Overflow, Tool-Leak & Loop Failures (`P0`):** `discoverOllamaModels()` hardcodes `contextWindow: 128_000` (`model-registry.ts:502`) without querying `/api/show` (`num_ctx` is often 2K–8K), `contextBudget` has an 8,192-token floor that is never recomputed on `setModel()` (`cli/index.ts:843`, `agent-engine.ts:1390`), `extractLeadingLeakedToolCall()` (`agent-engine.ts:739-882`) misses fenced JSON, `<tool_call>` XML, prose-prefixed JSON, and mutating tools, `repairToolCallArgs()` (`agent-engine.ts:424`) only repairs `glob`, and there is **zero loop detection**.
5. **MCP Input Schema Erasure & Unwired `SKILL.md` / Subagent Worktrees / `envd` Cloud Spaces (`P0`/`P1`):** `McpManager.connect()` (`packages/extensibility/src/mcp-manager.ts:1024`) replaces every MCP tool's JSON Schema with `z.record(z.unknown())`, blinding models to tool arguments; `SkillLoader` is never injected into `AgentEngine` or `ToolRegistry` (`cli/index.ts:728-736`); `spawn_subagent` runs synchronously in the parent's `workspaceDir` without `WorktreeManager` or `AgentRegistry` (`cli/index.ts:918-940`); `ShadowGit.checkoutSnapshot()` runs `git reset --hard` + `git clean -fd` across the user's live working tree while Desktop `handleRewind`/`handleRedo` (`App.tsx:1898-1919`) fails to reload chat messages and rewinds instead of redoing; and `environment: "cloud"` sessions (`server.ts:1645-1673`) fall through to local folders without provisioning `EnvdServer` or `GceSpotGvisorProvider`.

---

## 2. Cross-Harness Architecture & Capability Matrix (11 Harnesses)

| Dimension | Hermes (`hermes-agent`) | `fx` (`vercel-labs/fx`) | Amp (Sourcegraph) | `pi` (`pi-mono`) | `oh-my-pi` (`omp`) | `opencode` (SST) | OpenAI Codex | Google Antigravity (`agy`) | GitHub Copilot Agent | Claude Code (`~/Desktop/src`) | **Braid (Current State)** |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Daemon & Multi-Client Protocol** | Python `AIAgent` + `hermes gateway` daemon; SQLite WAL (`state.db`); 7+ chat platforms | Native Zig (~8MB) + `libfx` (Node/WASM) + `fx acp` stdio; SQLite + JSONL | CLI/IDE/Web backed by cloud-synced threads & remote orbs; `@ampcode/sdk` | In-process `pi-agent-core` + stdio JSON-line RPC; JSONL DAG tree | Bun + ~80k LOC Rust N-API + worker RPC (`packages/thread`) | Hono HTTP + SSE (`:4096`), OpenAPI 3.1 SDK, Drizzle SQLite WAL, `opencode acp` | Rust `codex app-server` bidirectional JSON-RPC 2.0 (`Thread/Turn/Item`) over stdio/UDS/WS | Local Connect/gRPC `LanguageServerService` (CSRF-gated) serving App, IDE, `agy` CLI, SDK | VS Code Ext Host + out-of-process Copilot CLI daemon + ACP + GitHub Cloud | `QueryEngine` + NDJSON SDK + `bridge/` CCR + `DirectConnect` WS + 18 IDE lock bridges | **Partial:** Hono HTTP/SSE/WS `:18789` + SQLite WAL, but CLI/ACP/Desktop spawn separate processes; singleton state clobbering; volatile 500-event replay |
| **2. Context, KV-Cache & Compaction** | Frozen `MEMORY.md` (2.2k ch) + `USER.md` (1.3k ch); in-place 50% ratio LLM compaction + FTS5 recall | Frozen `AGENTS.md`; byte-range `read_tool_result` offloading; bounded step caps | `AGENTS.md`; **Handoff** replaces lossy `/compact` by seeding focused new thread | <1k-token prompt; `CompactionEntry` (`firstKeptEntryId`) + `BranchSummaryEntry` | User-boundary auto-compaction + local/Hindsight (`retain`/`recall`/`reflect`) memory | `models.dev` ceilings; tool pruning (`prune: true`) + auto LLM compaction + `session.compacting` hook | Explicit prefix caching on Responses API + `thread/compact/start` local/remote compaction | Hierarchical `GEMINI.md`/`AGENTS.md` deduplicated; progressive skills/rules; `/compact` | Turn-level history summarization + sliding working-set budget | `CacheSafeParams` + `cache_control` + `promptCacheBreakDetection.ts`; 5-stage pipeline (`toolBudget`→`snip`→`micro`→`collapse`→`autoCompact` w/ 3-fail breaker) | **Broken/Partial:** `MemoryManager` freezes 3 root files, but ` zero` `cacheControl` tags, `planMode`/`ToolSearch` bust prefix, `CompactionPipeline` lacks LLM summarizer |
| **3. Indexing & `@` Mentions** | `ripgrep` search + FTS5 `session_search`; no AST/LSP index | Fast native Zig FS/search + web fetch | `Finder` + Sourcegraph code intel (`sg_find_references`) + Neovim/VS Code LSP | Deliberate 4-tool minimalism (`bash` + `rg` via shell) | Rust grep + Tree-sitter `ast-grep`/`ast-edit` + **14+ LSP & 28+ DAP** ops | `@file` (`#L37-42`), `@agent`, Tree-sitter syntax + auto-spawned per-ext LSP diagnostics | Ripgrep (`rg`) + git-aware repo traversal + `@file` mentions in TUI/App | Rich `@` menu (files, folders, convs, terminals, rules, MCP) + IDE semantic index & Code Lenses | Remote + local semantic index (`#codebase`) + `#file`, `#sym`, `#problems`, `@workspace` | Native `rg` (`GrepTool`), `@file`/`@folder`/`@mcp` attachments inlined, `services/lsp/` diagnostics | **Weak:** Pure-JS `fs.readFile` `grep.ts` (no `rg`, crashes on bad regex); `@` capped at 200 files & only prepends path string; `LspClient` unwired |
| **4. Local / Small-Model Reliability** | XML `<tool_call>` protocol tuned for Hermes-3/4 + open-weight local endpoints | Ollama / OpenAI-compat via `libfx` with strict step caps | Frontier-routed (`smart`/`rush`/`deep`); not targeted at <=14B local | Works with Ollama via `pi-ai`, minimal 4-tool schema fits 8K ctx | 60+ providers; role-based routing (small helper vs frontier advisor) | `models.dev` + `opencode.json` custom `num_ctx`/options for Ollama/vLLM | Primarily frontier OpenAI models; OSS local via `--oss` Ollama profile with tuned prompts | Managed Gemini Flash/Pro/Next + `mumo` partner plugin | Multi-vendor cloud + BYOK local/OpenAI-compat | Frontier Claude models (Haiku/Sonnet/Opus) | **Fragile:** Hardcodes Ollama `128_000` ctx; 8K budget floor; narrow JSON-only leak parser at idx 0; `glob`-only arg repair; zero loop detector |
| **5. Subagents, Swarms & Worktrees** | `delegate_task` + `async_delegation` (`spawn/steer/collect/cancel`), model profiles | Bounded child sessions (`<=` parent perms, shared step cap) | `Task` + read-only `Oracle` (o3) + `Librarian` + per-thread Git worktrees | Omitted from core (done via `tmux`/extensions) | `task` "Ant Colony" in **Git worktrees** w/ semaphore & schema-validated JSON | `@general`/custom subagents (`parentID`), sync/async resumable `task_id` | Parallel Desktop **Git worktree** threads + `spawn_agent` (`worker`/`explorer`) | **`/swarm` board** (`inherit`/`share`/`branch` workspaces, `swarm_wait`, live model swap) + `invoke_subagent` + `run_workflow` | **Agent HQ**: Local + Background (**Git worktrees**) + Cloud (Actions Draft PRs) + `.agent.md` `handoffs:` | `AgentTool` + `forkedAgent` (`CacheSafeParams`) + `EnterWorktree` + `TeamCreate`/Mailboxes + `coordinatorMode` | **Partial:** `WorktreeManager`, `ForkAgent`, `Mailbox`, `AgentRegistry` exist, but `spawn_subagent` blocks synchronously in parent `cwd` & ignores `.agent.md` |
| **6. Checkpoints & Time-Travel Undo** | Git/sandbox-level only; no per-turn UI time-travel | `fx session fork`; no shadow-git FS undo | Git + thread fork/handoff | `/tree` & `/branch-here` JSONL DAG (conversation only) | `/tree` branching + branch summaries | Shadow Git (`git write-tree`) atomic `/undo` & `/redo` | Retired `.git` ghost commits; uses Git worktrees + Desktop diff discard | Artifact versioning + IDE visual diff undo + isolated `share`/`branch` | **`ChatEditingSession`**: non-Git transactional snapshots (`Restore Checkpoint` + Redo + Fork + hunk Keep/Undo) | **`utils/fileHistory.ts`**: pre-edit `@vN` backups + `/rewind` (`both`/`code`/`conv`/`summarize`) | **Buggy:** Whole-repo `git add -A` + destructive `git clean -fd` on rewind; RAM-only redo stack; Desktop `handleRewind` keeps old chat & `handleRedo` is broken; turn dots don't rewind |
| **7. Extensibility (MCP, Skills, Marketplaces, Canvas)** | MCP + `agentskills.io` `SKILL.md` + autonomous `skill_manage` learning + `pre/post_tool_call` | MCP (`/trust`), `SKILL.md` (`.fx`/`.agents`), `libfx` host tools | `SKILL.md` (w/ bundled `mcp.json`), `@ampcode/plugin`, `AMP_TOOLBOX` | Hot-reload TS `pi.on(...)` extensions & `npm`/`git:` Pi Packages (no core MCP) | TS extensions + `SKILL.md` + native MCP discovery + persistent Python/JS kernels | `@opencode-ai/plugin` (6 hooks), MCP (Streamable HTTP + OAuth), `SKILL.md`, Markdown commands | `config.toml` MCP, `.agents/skills/*/SKILL.md` | **Agent Marketplace** (`<plugin-card>`), `plugin.json`, **SEP-1865 MCP Apps** (`ui://`), **Generative UI**, **UI Sidecars** | **MCP Registry** (`@mcp`), `.vscode/mcp.json`, `.github/agents/*.agent.md` | `ToolSearchTool` lazy MCP, 9-source `MarketplaceReconciler`, 27 lifecycle hooks, `.mcpb`, `SkillTool` | **Broken Wiring:** `McpManager` erases `inputSchema` to `z.record(z.unknown())`; no `.mcp.json` boot load or `POST /api/mcp`; `SkillLoader` & `PluginHost` unwired from LLM/plugins |
| **8. Remote Sandboxes & Multiplayer** | Docker, Singularity, SSH, **Modal**, **Daytona**, Vercel Sandbox | `@ai-sdk/sandbox-vercel` running `fx` natively inside microVM | Cloud **orbs** / shared workspace runners + shareable thread URLs | `pi-pods` (remote GPU vLLM) + `pi-mom` (Slack) | `crates/iso` PAL + `robomp` FastAPI service | `opencode serve` / `attach` + `/share` public trajectory URLs | **Codex Cloud** ephemeral containers (2-phase setup online → agent offline network) | Remote/background sessions + Workspace Google Cloud / partner plugins | **Copilot Coding Agent** (ephemeral GitHub Actions + Firewall + human-gated CI Draft PRs) | CCR `bridge/` + `RemoteSessionManager` + `UpstreamProxy` zero-trust credential MITM + `teamMemorySync` | **Unconnected:** `EnvdServer`, `GceSpotGvisorProvider`, `CloudRunJobProvider`, `EgressProxy`, `RoomActor` Yjs, & `budget-guard` exist in code, but `cloud` threads run locally & `Y.Doc` isn't persisted |
| **9. Security & Approval Modes** | Pairing codes, `pre_tool_call` fail-closed hooks, container backends | `permissions.zig` (`auto` w/ LLM safety review, `ask`, `full-access`), `/trust` | Trust-by-default + `@ampcode/plugin` `tool.call` policy + `guardedFiles` | YOLO-by-default; optional extension hooks (`tool_call`) | `crates/iso` isolation + TUI permission dialogs | Ordered `allow/ask/deny` rules in `opencode.json` + `permission.ask` hook | `approval_policy` (`on-request`/`on-failure`/`never`) × OS kernel `sandbox_mode` + `requirements.toml` | `Deny > Ask > Allow` global/project policies, Terminal & Browser Sandboxes, subprocess mutation block | `chat.tools.terminal.autoApprove` regex map + Cloud human CI gate | 6 modes + **2-stage prompt-cached XML classifier** (no assistant prose) + `3`/`20` denial breaker + AST bash parser | **Partial:** 4 modes + Seatbelt/bwrap + `TokenVault`, but `TwoStageXmlSafetyClassifier` unwired (`classifier_auto` = 10 regexes only), global mode clobber, no local tool `audit_log` |
| **10. Onboarding, Observability & Keyboard UX** | `hermes setup --portal`, `hermes doctor`, `/compress`, token tracking | Zero-config single binary, `/trace`, `usage.jsonl` | Zero-config SaaS login, `smart/rush/deep` dial, `amp.nvim` | Flicker-free `pi-tui`, `Enter` steer vs `Alt+Enter` followUp | Agent Hub TUI, `Alt+Up` unqueue, cost/token HUD | `Ctrl+K` palette, `<Leader>` chords, OpenAPI `/doc`, `/init` | `codex login` OAuth/API key, composer env/effort pills, ⌘K | First-run auth, ⌘K, `/` workflows, quota warnings, customizable shortcuts | Zero-config GitHub login, Problems/Diagnostics badge, VS Code keymap JSON | Project onboarding wizard, `/doctor`, `/cost`, `/context`, hot-reload `~/.claude/keybindings.json`, cache-break diffs | **Partial:** `cmdk` `⌘K` palette, OS keychain vault, & context ring exist, but no first-run wizard, no `harness doctor`, hardcoded shortcuts, only 6 Desktop slash commands |

---

## 3. Deep-Dive Analysis Across All 10 Dimensions

### 3.1 Dimension 1: Daemon / App-Server Protocol & Multi-Client Scaling

#### What Reference Harnesses Do
- **OpenAI Codex (`codex app-server`):** Runs a single stateful Rust daemon speaking bidirectional **JSON-RPC 2.0** (`Thread` → `Turn` → `Item`) over `stdio`, Unix domain sockets, or WebSockets. Every surface (CLI, macOS Desktop App, VS Code/JetBrains) attaches to the same thread store, receives monotonic item notifications, and answers server-initiated approval RPCs (`item/commandExecution/requestApproval`).
- **OpenCode (`anomalyco/opencode`):** Exposes a Hono HTTP + SSE daemon (`opencode serve`) backed by `bun:sqlite` in WAL mode (`busy_timeout = 5000`, `synchronous = NORMAL`) with normalized `sessions`, `messages`, and `parts` tables. `opencode attach` connects the TUI to a running daemon so Desktop, Web, and CLI share live state.
- **Google Antigravity (`agy`) & Hermes:** Antigravity multiplexes Desktop, IDE, CLI, and Python SDK through a single local `LanguageServerService` daemon secured by a per-instance CSRF token discovery file; Hermes runs `hermes gateway` over a shared WAL `state.db` feeding Telegram, Slack, Discord, and TUI concurrently.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - `SqliteStore` (`packages/storage/src/sqlite-store.ts:629-632`) correctly configures `PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;`.
  - `LaneScheduler` (`packages/core/src/lane-scheduler.ts`) serializes per-session turn execution while allowing cross-session concurrency and mid-turn `steer` queue draining (`agent-engine.ts:1963-1987`).
  - `GatewayServer` (`packages/gateway/src/server.ts:702-732, 1489-1610, 3424-3596`) assigns monotonic `eventId`s (`this.nextEventId++`) and implements `/event` SSE `Last-Event-ID` + `/ws` `lastEventId` / `room.resume` replay.
- **Concrete Architectural & Scaling Gaps:**
  1. **Fragmented Per-Process Runtimes (No Shared Local Daemon Discovery):** `DaemonSupervisor` in Electron (`apps/desktop/electron/daemon-supervisor.ts:235, 335, 346`) generates an ephemeral in-memory 32-byte `daemonToken` and spawns a private `harness gateway` child process without writing a `~/.harness/daemon.json` lock/discovery file (`{ pid, port, url, tokenFingerprint }`). Meanwhile, `harness tui` (`packages/cli/src/index.ts:1604`), `harness ask` (`index.ts:1379`), `harness rpc` (`index.ts:1479`), and `harness acp` (`index.ts:1506`) each call `createRuntime()` in-process—opening separate `SqliteStore`, `JsonlTree`, `McpManager`, and `LaneScheduler` instances! A session started in CLI or Telegram cannot be observed live in Desktop, and concurrent `ShadowGit` or `JsonlTree` writes across processes bypass the in-memory `LaneScheduler`.
  2. **Cross-Session State Clobbering on Process Singletons (`P0`):** `GatewayServer` shares one `AgentEngine` and one `ApprovalPolicyEngine` across all connected clients and sessions (`packages/cli/src/index.ts:837, 1065, 1070`). Inside `AgentEngine` (`packages/core/src/agent-engine.ts:1313-1323, 1341`), `currentModel`, `currentModelId`, `effortLevel`, `planMode`, `approvalMode`, and `activeSessionId` are **singleton instance fields** (not keyed by `SessionId`). Likewise, `ApprovalPolicyEngine.mode` (`packages/sandbox/src/permission-engine.ts:383, 450`) is a single scalar. Switching Thread A to `plan` mode or `ollama/inkling-2-mini` silently mutates Thread B, Telegram, and Web!
  3. **Durable Replay Unwired in Local Gateway (`P0`):** `GatewayServer.attachEventBusReplayListener()` only persists events to SQLite `event_replay_log` when `this.storageAdapterInstance` is defined (`packages/gateway/src/server.ts:556, 3445-3452`). Yet `createGatewayRuntime()` (`packages/cli/src/index.ts:1056-1085`) passes `store: runtime.store` and **never passes `storageAdapter: new LocalSqliteStorageAdapter(runtime.store)`**! Consequently, local event replay relies solely on the 500-event RAM ring buffer (`DEFAULT_MAX_REPLAY_EVENTS = 500` at `server.ts:99`)—which overflows in ~5 seconds of token streaming and vanishes completely on daemon crash/restart.
  4. **`DaemonClient` Lacks `seq` Tracking, Auto-Reconnect & Deduplicated Single-Socket Transport (`P1`):** `DaemonClient` (`apps/desktop/src/lib/daemon-client.ts:211-345`) opens *both* a WebSocket (`/ws`) and an SSE connection (`/event`), ignores `id: <seq>` lines in its `fetch()` SSE parser (`daemon-client.ts:326-339`), never stores `lastEventId`, and has zero exponential-backoff reconnection when `ws.onclose` (`line 238`) or SSE EOF fires.
  5. **Synchronous Blocking FS I/O in `JsonlTree` & No Crash-Recovery Turn Reconciliation (`P1`):** `JsonlTree` (`packages/storage/src/jsonl-tree.ts:54-65, 118-123`) executes synchronous `statSync`, full-file `readFileSync` + `JSON.parse` on size mismatch, and synchronous `appendFileSync` on the main Bun event loop on every message and tool result—stalling concurrent SSE/WS streams as transcripts grow. Furthermore, if the daemon crashes mid-turn, any in-flight turn has no tombstone/interrupted reconciliation entry on restart.

---

### 3.2 Dimension 2: Context Engineering, KV-Cache Stability & Compaction

#### What Reference Harnesses Do
- **Claude Code (`/Users/kunalkumar/Desktop/src`):**
  - **Strict KV-Cache Key Hygiene:** Treats `(systemPrompt, tools, model, messages_prefix, thinkingConfig)` as sacred (`CacheSafeParams` in `utils/forkedAgent.ts:57-68`). Places explicit Anthropic `cache_control: { type: 'ephemeral' }` breakpoints on system blocks, tool definitions, and conversation turns. Runs `promptCacheBreakDetection.ts` (`services/api/promptCacheBreakDetection.ts:28-180`) hashing `systemHash`, `toolsHash`, and `perToolHashes` on every API call and writing a `.diff` diagnostic whenever `cache_read_input_tokens` drops by `>= 2,000` tokens!
  - **Dynamic Mode Changes Without Busting Prefix:** Mode transitions (`plan` ↔ `auto` ↔ `default`) inject `<system-reminder>` attachment blocks into the *tail user message* rather than mutating the top-level `systemPrompt`.
  - **Bounded Hierarchical Memory:** Walks directory ancestry for `CLAUDE.md` (`context.ts:155-188`) and caps `MEMORY.md` at **`MAX_ENTRYPOINT_LINES = 200` and `MAX_ENTRYPOINT_BYTES = 25_000`** (`memdir/memdir.ts:35-103`) so bloated memory files never starve context.
  - **5-Stage Compaction Pipeline (`query.ts`, `services/compact/`):** (1) Per-turn aggregate tool-result byte budget → (2) `snip` → (3) `microcompact` (`microCompact.ts:41-50`, clearing old outputs of `Read`/`Bash`/`Grep`/`Glob`/`WebFetch`/`Edit`/`Write`, or server-side `cache_edits` in `cachedMicrocompact.ts` so prefix cache isn't invalidated!) → (4) `contextCollapse` → (5) `autoCompact` (`autoCompact.ts:62-91, 241-351`) firing at `effectiveContextWindow - 20_000 (summary output reserve) - 13_000 (buffer)` using a cache-sharing forked summarizer agent and guarded by `MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3` (`autoCompact.ts:70`), plus reactive `413 prompt_too_long` compaction recovery.
- **Pi / Oh-My-Pi (`omp`), Hermes & Amp:**
  - **Pi / `omp`:** Stores non-destructive `CompactionEntry` nodes (`firstKeptEntryId`) in the JSONL DAG so disk history stays intact while active LLM prompts start cleanly from the summary + kept tail; generates `BranchSummaryEntry` on branch switches.
  - **Hermes:** Freezes `MEMORY.md` (~2,200 chars) and `USER.md` (~1,375 chars) at session start; triggers in-place LLM compaction at ~50% context ratio while letting the model recover pruned details via `session_search` (SQLite FTS5).
  - **Amp:** Replaces lossy repeated `/compact` summary-stacking with **Handoff**—extracting goal, state, and active file set into a fresh thread with a clean prefix cache.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - `MemoryManager` (`packages/core/src/memory.ts:65-113`) freezes `MEMORY.md`, `USER.md`, and `AGENTS.md` once per session (`sessionSnapshots` map) with secret regex redaction (`redactSecrets`), and `AgentEngine` freezes `buildWorkspaceSnapshot()` per session (`agent-engine.ts:1537-1548`).
  - `ResultOffloader` (`packages/tools/src/result-offloader.ts:5, 166-202`) offloads single tool outputs `> 16 KiB` to `~/.harness/tool-results/<id>.txt` with UTF-8-safe byte slicing via `read_tool_result`.
- **Concrete Context & KV-Cache Gaps:**
  1. **Zero Anthropic `cacheControl` Breakpoints Sent to Provider (`P0`):** In `AgentEngine.executeSingleStep()` (`packages/core/src/agent-engine.ts:2179-2189`), `streamText({ model, system: params.systemPrompt, messages: [...params.messages], tools: params.tools })` attaches **no** `providerOptions.anthropic.cacheControl` markers on system blocks, tools, or recent message turns. On Anthropic direct and Bedrock Claude models, `cacheReadTokens` remains `0` across 50-step loops—increasing input token cost up to **10×** and TTFT latency 3–5×.
  2. **Three Direct Prefix-Cache Invalidators in `AgentEngine` (`P1`):**
     - **Plan-mode system prompt mutation (`agent-engine.ts:1694-1697`):** Appends `[PLAN MODE ACTIVE]...` directly onto `systemPrompt`, invalidating 100% of cached system + tool + history tokens whenever a user toggles `/plan` and `/act`.
     - **Mid-turn toolset mutation (`agent-engine.ts:1014-1044, 1796`):** `syncActivatedTools()` mutates the `tools` dictionary mid-turn after `ToolSearch`, changing the serialized tool prefix at the very front of the LLM prompt.
     - **Tier-1 `micro` compaction mutates already-cached historical messages (`compaction.ts:88-121`):** `pruneOldToolOutputs()` rewrites old `tool-result` blocks in place once `tokensBefore > maxTokens`, invalidating the cached message prefix from the earliest pruned tool call onward.
  3. **`CompactionPipeline` Has No LLM Summarizer Wired (`P0`):** `createRuntime()` (`packages/cli/src/index.ts:837-845`) constructs `AgentEngine` with `contextBudget: { maxTokens: Math.max(8_192, resolvedContextWindow - 4_096), keepRecentMessages: 6 }` and **omits `budget.summarize`**. When Tier-2 `auto` or Tier-3 `handoff` runs (`packages/core/src/compaction.ts:206-209, 231-233`), it executes `deterministicSummary()` (`compaction.ts:67-86`)—which literally slices the last 6–10 messages to `100–160` characters each and **permanently drops all architectural decisions, file paths, and earlier turns from active context**!
  4. **Missing 413 Reactive Recovery, Output Reserve, Token Estimator Padding & `session_search` Tool (`P1`):**
     - `maxTokens` is set to `contextWindow - 4_096` (`cli/index.ts:843`), failing to reserve `maxOutputTokens` (e.g., 16K–64K), so requests near `maxTokens` fail upstream with HTTP 400/413 `context_length_exceeded`.
     - `estimateMessageTokens` (`compaction.ts:36-48`) uses `chars / 4` without conservative padding (code/JSON averages `2.6–3.2` chars/token) and ignores tool-schema tokens.
     - Even though `SqliteStore` indexes every turn into `messages_fts` (`sqlite-store.ts:653-660`), **no `session_search` tool is registered in `createBuiltinTools()`**, so the agent cannot recall details pruned by compaction!
     - `MemoryManager` (`memory.ts:7, 38-45`) reads only root `MEMORY.md`/`USER.md`/`AGENTS.md` with no hierarchical ancestor walk (`~/.harness/AGENTS.md`, `CLAUDE.md`, `.agents/rules/*.md`) and no line/byte cap.

---

### 3.3 Dimension 3: Codebase Indexing & Context Mentions

#### What Reference Harnesses Do
- **GitHub Copilot Agent (VS Code):** Combines remote/local semantic & lexical codebase indexing (`#codebase`) with rich typed context pills: `#file`, `#folder`, `#sym` (workspace LSP/tree-sitter symbols), `#problems` (active compiler/linter diagnostics), `#terminalSelection`, `#gitChanges`, and `@workspace`. Selecting a mention injects bounded, structured content (or exact symbol ranges) directly into the turn payload.
- **Google Antigravity (`agy`), OpenCode & Oh-My-Pi (`omp`):**
  - Antigravity's `@` menu attaches files, folders, previous conversations, terminal buffers, rules, and MCP resources; its IDE & LS maintain live workspace indexes.
  - OpenCode and `omp` pair `ripgrep` (`rg`) with **Tree-sitter** AST queries (`ast-grep`, symbol outlines) and auto-spawned **LSP clients** (`typescript-language-server`, `pyright`, `rust-analyzer`) that automatically feed compiler errors back into the tool result of every file edit.
  - Claude Code uses native `rg` in `GrepTool`, inlines `@file` (with line ranges) and `@folder` listings as structured user-context attachments before the model step, and tracks diagnostics via `services/lsp/` and `services/diagnosticTracking.ts`.

#### What Braid Does Today (Code Evidence)
- **Concrete Indexing & Mention Gaps:**
  1. **`grep` Tool Reads Entire Repo into JS Heap & Crashes on Unescaped Regex (`P0`):** `createGrepTool()` (`packages/tools/src/builtin/grep.ts:64, 75-128`) compiles `new RegExp(source, flags)` without a `try/catch` (throwing an unhandled exception when small or frontier models pass `foo(` with `literal` unset), scans with `Bun.Glob("**/*")` **ignoring `.gitignore`**, and runs `await readFile(entry.absPath)` on every file sequentially in TypeScript (`line 104`). On a 30k-file repo or a workspace with large data/log files, `grep` stalls the daemon for seconds and spikes RSS by hundreds of MBs instead of streaming `rg --json --smart-case` in `<30ms`. Similarly, `glob.ts` ignores `.gitignore`.
  2. **Desktop `@` Mentions Only Prepend Filename Text & Cap at 200 Files (`P1`):**
     - `SmartComposer.tsx` (`apps/desktop/src/components/SmartComposer.tsx:48-61`) flattens `fsTree` (which `App.tsx:473` only fetches to depth 3: `client.listFsTree(".", 3)`) and hard-breaks at **`acc.length >= 200`** (`line 58`)! Any file deeper than 3 levels or past the 200th DFS entry cannot even be `@`-mentioned.
     - Worse, `App.tsx:1509-1513` (`handleSendPrompt`) never reads attached files—it merely prepends `[Attached workspace files: a.ts, b.ts]` to the prompt string, forcing an extra LLM tool roundtrip and failing on models that assume `@file` content was provided.
  3. **Zero `@symbol`, `@folder`, `@git`, `@url`, `@diagnostics`, or `@terminal` Mentions (`P1`):** Neither Desktop (`SmartComposer.tsx`) nor Ink TUI (`packages/channels/src/cli/App.tsx`) supports `@symbol` (functions/classes), `@folder`, `@git` (working diff, branch diff, recent commits), `@url` (fetched markdown), or `@diagnostics` (active typecheck/LSP errors).
  4. **No Tree-Sitter Symbol Map & Unwired Post-Edit `LspClient` Diagnostics (`P1`):** `LspClient` exists in `packages/channels/src/acp/lsp-client.ts`, yet `packages/cli/src/index.ts:1508-1522` never instantiates or passes `lspClient` into `AcpAdapter`, and `write.ts` / `hashline-edit.ts` have no post-edit diagnostic hook. Without a lightweight `rg` + Tree-sitter repo/symbol map (`code_outline` / `find_symbol`), agents burn 5–12 blind `glob` → `grep` → `read` turns per task.

---

### 3.4 Dimension 4: Local & Small-Model Reliability (Ollama / `inkling-2-mini`)

#### What Reference Harnesses Do
- **Hermes (`NousResearch/hermes-agent`):** Supports dual native JSON `tool_calls` and XML `<tool_call>{"name": ..., "arguments": ...}</tool_call>` parsing (native to Qwen, Hermes-3/4, Llama-3.1/3.2, DeepSeek, and fine-tuned small models), modular `--toolsets` profiles so small models only see 4–6 core tools, and deterministic action-loop breakers.
- **Pi (`pi-coding-agent`) & `omp`:** Pi's 4-tool core (`read`, `write`, `edit`, `bash`) + `<1,000`-token system prompt keeps total prompt overhead under ~1.2K tokens, leaving `>85%` of an 8K–16K local `num_ctx` window free for code and edits.
- **Ollama Production Best Practices:** Explicitly queries `/api/show` to read model architecture `context_length` and `num_ctx`, passes `options: { num_ctx: 16384, temperature: 0.1 }` so Ollama doesn't silently truncate at its `2048`/`4096` default buffer, uses grammar-constrained decoding / tolerant JSON+XML recovery middleware, aliases common hallucinated parameter names, and tracks `(toolName, canonicalArgs)` hashes to break 3× repeated loops.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - Braid already has strong instincts for local models: `ensureLoopbackNoProxy()` + `createLoopbackDirectFetch()` (`model-registry.ts:350-409`), 250ms `/api/tags` auto-discovery (`cli/index.ts:799`), `isSmallLocalModel()` (`agent-engine.ts:641-655`), `SMALL_MODEL_EXCLUDED_TOOLS` pruning active tools down to 6 core tools (`agent-engine.ts:657-664, 926-933`), concise `formatToolOutputForModel()` (`agent-engine.ts:949-983`), and `extractLeadingLeakedToolCall()` (`agent-engine.ts:739-882`).
- **Concrete Local & Small-Model Failure Modes (`inkling-2-mini` / 3B–14B Ollama):**
  1. **Hardcoded `128_000` Context Window & Static `8_192` Floor Cause Silent Prompt Truncation (`P0`):**
     - `discoverOllamaModels()` (`packages/core/src/model-registry.ts:498-511`) hardcodes `contextWindow: 128_000` for every discovered Ollama model without calling `/api/show` (where small models like `inkling-2-mini` or quantized GGUFs often have `4_096`–`16_384` max context, and Ollama's runtime defaults `num_ctx` to **`2048` or `4096`** unless requested!).
     - `createRuntime()` (`packages/cli/src/index.ts:842-845`) computes `contextBudget.maxTokens = Math.max(8_192, resolvedContextWindow - 4_096)` **once at boot**—so even a 4K model gets an 8,192-token threshold (compaction never fires before Ollama silently drops the leading system prompt & tool schemas!), AND `engine.setModel()` (`agent-engine.ts:1390-1412`) **never updates `this.contextBudget`** when switching from Claude Sonnet (200K) to `ollama/inkling-2-mini`!
     - `ModelRegistry.resolve()` (`model-registry.ts`) uses `@ai-sdk/openai-compatible` without injecting Ollama `num_ctx` or low `temperature` (`0.1`) for small tool-calling models.
  2. **`hashline_edit` Cognitive Overload on Small Models (`P1`):** `SMALL_MODEL_EXCLUDED_TOOLS` (`agent-engine.ts:657-664`) leaves `hashline_edit` enabled, which requires small models (`inkling-2-mini`) to compute/echo exact `LINE#HASH` anchors from `read` output (`packages/tools/src/builtin/hashline-edit.ts`). Small 1B–8B models frequently hallucinate line hashes, triggering repeated `HashlineMismatchError` failures; they need a simple `edit` (`oldString` → `newString` unique replacement, with fuzzy whitespace normalization) alongside or instead of `hashline_edit`!
  3. **Incomplete Leaked Tool-Call Recovery (`agent-engine.ts:739-882, 2370-2397`) (`P0`):**
     - `extractLeadingLeakedToolCall()` returns `{ status: "none" }` immediately if `buffer[idx] !== "{"` (`line 764`). Whenever `inkling-2-mini` or Qwen/Llama emits:
       - Markdown fences: ```` ```json\n{"name":"read","arguments":{"path":"package.json"}}\n``` ````
       - XML tags: `<tool_call>{"name": "read", "arguments": {"path": "package.json"}}</tool_call>` or `<function=read><parameter=path>package.json</parameter></function>`
       - One sentence of preamble prose: `"Let me read package.json:\n{\"name\": \"read\", ...}"`
       —the raw JSON/XML leaks directly into the user's chat bubble!
     - Even when `extractLeadingLeakedToolCall()` *does* match, line `2380` checks `if (hasTool && registered?.isReadOnly === true)`: **any leaked mutating tool call (`write`, `edit`, `bash`) is silently stripped and never executed** (nor routed through `ApprovalPolicyEngine`), causing the turn to fail or retry empty!
  4. **Narrow Argument Alias Repair (`glob`-Only) (`P1`):** `repairToolCallArgs()` (`agent-engine.ts:424-461`) starts with `if (toolName !== "glob") return input;`. Small models routinely emit `file_path` / `filepath` / `filename` instead of `path` on `read` and `write`, `cmd` / `script` instead of `command` on `bash`, and `query` / `search` / `regex` instead of `pattern` on `grep`—all of which fail Zod validation in `StreamingToolExecutor` (`streaming-executor.ts:324-327`).
  5. **Zero Loop & Stagnation Detection (`P0`):** `AgentEngine.executeTurn()` (`agent-engine.ts:1756-1988`) runs up to `DEFAULT_MAX_STEPS = 50` (`line 240`) with **no tracking of repeated `(toolName, canonicalArgs)` or repeated consecutive identical tool errors**. A small model failing Zod validation or `HashlineMismatchError` spins for all 50 steps, burning minutes of local GPU/CPU before throwing `AgentEngine exceeded maxSteps (50)`.

---

### 3.5 Dimension 5: Subagents, Swarm Orchestration & Git Worktree Isolation

#### What Reference Harnesses Do
- **Google Antigravity (`agy` `/swarm` & `invoke_subagent`):** Provides three workspace isolation modes per worker (`inherit` for read-only verifiers/auditors, `share` for Git worktree-backed concurrent authors, `branch` for isolated clones), a shared message board (`read_board`, `post_message`, zero-token `swarm_wait` sleeping until `@mention`), `fork` (cloning a member's conversation prefix), and live model switching on waiting workers.
- **Claude Code (`~/Desktop/src/tools/AgentTool`, `utils/forkedAgent.ts`, `coordinator/coordinatorMode.ts`):**
  - `forkedAgent.ts` (`lines 57-114`) shares `CacheSafeParams` with the parent so subagents achieve **instant ~95% prompt-cache hits** on the parent's context while cloning `FileStateCache` and isolating `localDenialTracking`.
  - Supports `isolation: "worktree"` (`EnterWorktreeTool`), `run_in_background: true` (`LocalAgentTask` waking the parent via `<task-notification>`), `.claude/agents/*.md` custom roles (`model`, `tools`, `disallowedTools`), and `TeamCreate` / file-locked mailboxes.
- **Oh-My-Pi (`omp`), OpenAI Codex & GitHub Copilot Agent HQ:**
  - `omp` spawns worker colonies in isolated Git worktrees gated by a concurrency semaphore (`parallel.ts`) and validates worker outputs against a JSON schema.
  - Codex Desktop and Copilot Agent HQ make **Worktree** a first-class per-thread environment toggle, with setup scripts to link dependencies (`node_modules`, `.env`) and a dedicated review/merge/PR flow.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - `@harness/orchestration` implements `SubagentOrchestrator` with `StepBudget` reservation (`subagent-orchestrator.ts:67-154`), `maxDepth = 3`, `maxConcurrentChildren = 4`, non-escalating `clampPermission` ceilings (`lines 406-411`), parent→child `AbortSignal` propagation (`lines 426-441`), mid-run `steer()` (`lines 511-537`), `ForkAgent` (`fork-agent.ts`), `WorktreeManager` (`worktree-manager.ts`), `CoordinatorMode` (`coordinator.ts`), `Mailbox` (`mailbox.ts`), and `TaskGraph` (`task-graph.ts`).
  - `GatewayServer` (`server.ts:1645-1673, 1756-1850`) supports `environment: "worktree"` on `POST /api/sessions` plus `/worktree/diff`, `/worktree/merge`, and `DELETE /worktree`.
- **Concrete Orchestration & Worktree Gaps:**
  1. **`spawn_subagent` Runs Synchronously in Parent `workspaceDir` Without Worktree Isolation (`P0`):** In `createRuntime()` (`packages/cli/src/index.ts:917-941`), `createSpawnSubagentTool` passes `workspaceDir: context.workspaceDir` (`line 924`) and blocks on `const res = await handle.done;` (`line 930`). Because `spawn_subagent` has `isConcurrencySafe: true` (`packages/tools/src/builtin/spawn-subagent.ts`), when an LLM emits 3 parallel `spawn_subagent` calls to edit different modules, **all 3 children mutate the parent's live working tree simultaneously** (colliding on `FileTime`, `ShadowGit`, and files), and there is no `isolation: "worktree" | "inherit"` or `run_in_background: true` parameter!
  2. **`spawn_subagent` Ignores `AgentRegistry` (`.agent.md`), Per-Role Models & Tool Allowlists (`P1`):** Even though `AgentRegistry` discovers `.harness/agents/*.agent.md` (`cli/index.ts:719-727`), `SubagentOrchestrator.executeChild()` (`subagent-orchestrator.ts:665-697`) never looks up `request.role` in `AgentRegistry`! Every subagent runs with the parent's `AgentEngine` global model, default system prompt, and full tool registry—there is no read-only `explorer`/`oracle` tool scoping, no cheap/fast subagent model routing, and no Copilot-style `handoffs:` pipeline.
  3. **Buffered `<task-notification>`s Are Never Drained Back Into Parent Sessions (`P1`):** `SubagentOrchestrator` pushes `<task-notification>` XML strings into `this.pendingNotifications` (`subagent-orchestrator.ts:772-778`), **but nothing in `AgentEngine` or `GatewayServer` ever calls `orchestrator.drainNotifications(sessionId)` or passes `onTaskNotification`** (`cli/index.ts:909-915`)! Background subagents cannot wake an idle parent session.
  4. **Ephemeral In-Memory Worktree Tracking & Cold Worktree Dependency Breakage (`P1`):**
     - `GatewayServer.sessionWorktrees` (`server.ts:518-521`) and `WorktreeManager.tracked` (`worktree-manager.ts:117`) are volatile in-memory `Map`s. After a daemon restart, `GET /api/sessions/:id/worktree/diff` and `POST .../merge` return `404 Session is not backed by an active worktree` even though `session.metadata.worktreePath` and `/tmp/harness-worktrees/...` still exist on disk!
     - `WorktreeManager.create()` (`worktree-manager.ts:169-198`) runs raw `git worktree add` into `os.tmpdir()` without symlinking `node_modules` or running `.harness/worktree-setup.sh`, so `bun test` and `tsc` fail inside every newly created worktree until dependencies are reinstalled from scratch.
     - `POST /api/sessions` (`server.ts:1669-1671`) silently swallows worktree creation errors (`catch { // Fall back cleanly to base workspace }`), tricking the user into thinking a session is isolated in a worktree when it is actually mutating their main branch!

---

### 3.6 Dimension 6: Checkpoints, Time-Travel Restore & Undo

#### What Reference Harnesses Do
- **GitHub Copilot Agent (`ChatEditingSession`):** Maintains a **transactional non-Git file ledger** (`createSnapshot` / `restoreSnapshot` indexed by per-turn `undoStopId`). Clicking **Restore Checkpoint** on any turn atomically restores only the session's modified files (`ModifiedFileEntry`), truncates the chat timeline, preserves a persistent **Redo** stack, and offers **Fork**—without ever running `git reset --hard` or `git clean -fd` on the user's untouched workspace files.
- **Claude Code (`~/Desktop/src/utils/fileHistory.ts`):** Hooks `FileEditTool`, `FileWriteTool`, and `BashTool` *before* mutation (`fileHistoryTrackEdit`, `lines 313-324`) to copy original files to `~/.claude/file-history/<sessionId>/<sha256>@v<N>` (`fs.copyFile` + `mtime`/`size` fast-path). `/rewind` (or double-`Esc`) restores `both`, `conversation`, `code`, or runs `partialCompact` (`summarize_from` / `summarize_up_to`) while pre-filling the rewound user prompt back into the composer for quick editing.
- **OpenAI Codex (Why Ghost Commits Were Retired) & OpenCode:** Codex retired whole-repo `git add -A` ghost commits because staging entire monorepos per turn bloated packfiles and clobbered concurrent user edits. OpenCode's shadow git uses `git write-tree` / `read-tree` scoped to tracked turn diffs paired with SQLite turn nodes.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - `CheckpointManager` (`packages/storage/src/checkpoint-manager.ts:244-450`) unifies `JsonlTree` `checkpoint` nodes, `SqliteStore` `checkpoints` rows, FTS5 branch rebuilds (`rebuildSessionFts`), and permanent `refs/harness/checkpoints/<id>` tags in `ShadowGit` (`shadow-git.ts:392-401`), supporting `"both" | "conversation" | "workspace"` scopes and `fork()` (`checkpoint-manager.ts:535-635`).
- **Concrete Checkpoint & Time-Travel Gaps:**
  1. **Destructive Whole-Workspace `git reset --hard` + `git clean -fd` & O(Repo) Turn Latency (`P0`):**
     - On every turn, `ShadowGit.captureSnapshot()` (`packages/storage/src/shadow-git.ts:215-260`) runs `git add -A` + `git commit` across the **entire workspace**. On large repositories, staging every file twice per turn (`ensureBaselineSnapshot` + `capturePostTurnSnapshot`) adds seconds of latency and bloats `~/.harness/snapshots/<hash>`.
     - Worse, `ShadowGit.checkoutSnapshot()` (`shadow-git.ts:407-426`) runs **`git reset --hard <commitHash>` followed by `git clean -fd`** on the user's live working tree! Any untracked scratch file the developer created outside the agent—or any concurrent edit made by the user in their editor or by a parallel session in the same workspace—is **permanently wiped** on rewind!
  2. **Desktop `handleRewind` Doesn't Reload Transcript & `handleRedo` Rewinds Instead of Redoing (`P0`):**
     - In `apps/desktop/src/App.tsx:1898-1912`, `handleRewind()` calls `client.rewindCheckpoint(...)`, refreshes `checkpoints` and workspace files, **and never reloads `messages` (`getSessionMessages`)**! After rewinding `"both"` or `"conversation"`, all rewound future turns remain rendered in the chat pane, completely desynchronizing the UI from `headEntryId`.
     - In `apps/desktop/src/App.tsx:1914-1919`, `handleRedo()` literally fetches `const latest = checkpoints[checkpoints.length - 1]` and calls `await handleRewind(latest.id)`! Meanwhile, `GatewayServer` (`packages/gateway/src/server.ts:2223-2270`) has **no `POST /api/sessions/:id/redo` or `POST /api/sessions/:id/fork` HTTP endpoints** (even though `RewindDrawer.tsx:83` renders a `Fork` button and `CheckpointManager` implements `redoRewind()` and `fork()`!).
     - `CheckpointManager.redoStacks` (`checkpoint-manager.ts:182`) is an in-memory `Map` lost on daemon restart.
  3. **`ConversationTurnRail` Turn Dots Are Scroll-Only (`P1`):** Clicking a turn dot in `ConversationTurnRail.tsx` (`apps/desktop/src/components/ConversationTurnRail.tsx:55-73`) only scrolls the viewport—there is no popover or context action on a turn dot to *"Restore code & chat to here"*, *"Restore code only"*, *"Fork thread from here"*, or *"Edit & resubmit prompt"*.

---

### 3.7 Dimension 7: Extensibility Ecosystem (MCP, Skills, Plugins, Custom Marketplaces, Canvas)

#### What Reference Harnesses Do
- **Claude Code (`~/Desktop/src/tools/ToolSearchTool`, `utils/plugins/`, `skills/`):**
  - Defers MCP tool schemas behind `ToolSearchTool` (`ToolSearchTool.ts:21-48`) when deferred schemas exceed a context threshold, returning full **JSON Schema** definitions upon selection without mutating the cached system prefix.
  - Reconciles 9 marketplace sources and 6 plugin sources (`reconciler.ts`), discovers `.mcp.json` / user MCP servers automatically at startup, injects progressive `SKILL.md` listings into user context with `SkillTool` activation, and enforces trust stripping on 3P agents.
- **Google Antigravity (`agy`):**
  - Progressive disclosure for `SKILL.md` and `model_decision` rules (name + description only until read/activated, deduplicated by realpath).
  - Atomic `plugin.json` bundles (`skills/`, `agents/`, `rules/`, `mcp_config.json`, `hooks.json`), inline `<plugin-card catalog-id="...">` installation cards, and three rich UI layers: **SEP-1865 MCP Apps** (`ui://` unique-origin `default-src 'none'` CSP iframes with JSON-RPC `postMessage`), **Generative UI** (`<agent-embed>`), and **UI Sidecars** (`sidecar://`).
- **Hermes & OpenCode:** Hermes adds autonomous closed-loop `skill_manage` creation/refinement gated by `write_approval`; OpenCode loads `.opencode/plugin/*.ts` hooks (`tool.execute.before/after`, `permission.ask`, `chat.params`, `experimental.session.compacting`) and supports Streamable HTTP + OAuth MCP (`opencode mcp auth`).

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - `@harness/extensibility` has clean implementations of `McpManager` (stdio/HTTP/SSE/WS, OAuth 2.1 PKCE, `-32042` URL elicitation, SEP-1865 `readUiResource` with 10 MiB cap), `AppBridgeHost` (`canvas-bridge.ts`), `SkillLoader` (`skill-loader.ts`), `PluginHost` (`plugin-host.ts`), `MarketplaceManager` & `MarketplaceReconciler` (`marketplace-manager.ts`, `reconciler.ts`), `McpbLoader` (`mcpb-loader.ts`), `TrustPolicy` (`trust-policy.ts`, blocking subprocess self-mutation and official-name homograph impersonation), and `TokenVault` (`token-vault.ts`, AES-256-GCM SQLite + output redaction).
- **Concrete Extensibility Gaps:**
  1. **`McpManager` Erases Every MCP Tool's `inputSchema` to `z.record(z.unknown())` (`P0`):** In `packages/extensibility/src/mcp-manager.ts:1019-1031`, `McpManager.connect()` registers every discovered remote MCP tool with `inputSchema: z.record(z.unknown())`, **discarding `remoteTool.inputSchema`**! Neither `ToolSearch` (`describeZodSchema` in `packages/tools/src/builtin/tool-search.ts`) nor Vercel AI SDK `streamText()` ever receives the MCP tool's parameter names, types, descriptions, or `required` fields—making non-trivial MCP tools unusable! (Fix: pass `jsonSchema(remoteTool.inputSchema)` from `ai` directly into `ToolDefinition` and teach `describeZodSchema` to render raw JSON Schemas.)
  2. **Zero MCP Config Auto-Discovery at Boot & Missing `POST /api/mcp` Management Routes (`P0`):** `createRuntime()` (`packages/cli/src/index.ts:748-755`) creates an empty `new McpManager(...)` and **never reads `.mcp.json`, `.harness/mcp.json`, `~/.harness/mcp.json`, or installed plugin `mcpServers` manifests**! Moreover, `GatewayServer` only exposes `GET /api/mcp` (`server.ts:3375-3387`) with **no `POST /api/mcp`, `DELETE /api/mcp/:name`, or OAuth elicitation callback endpoints**, so users cannot connect MCP servers from Desktop Settings (`SettingsView.tsx`) or workspace configs.
  3. **`SkillLoader` Is Completely Disconnected From `AgentEngine` and `ToolRegistry` (`P0`):** `createRuntime()` (`packages/cli/src/index.ts:728-736`) instantiates `SkillLoader` and passes it only to `GatewayServer` (`GET /api/skills` UI listing). **`AgentEngine` never receives `skillLoader`**, never injects `<available_skills>` (`name` + `description`) into session context, and **never registers `activate_skill` or `createSkillManageTool(skillLoader)`** (`skill-loader.ts:355`) in `ToolRegistry`! The agent has zero awareness of installed `SKILL.md` skills.
  4. **Installed Marketplace Plugins Never Load Runtime `PluginHost` Hooks (`P1`):** `createRuntime()` (`packages/cli/src/index.ts:710-727`) creates an empty `new PluginHost()` and scans `installedPlugins` only for `agents/` and `skills/` directories—it **never loads plugin JS/TS entrypoints or `hooks.json` into `pluginHost.register()`**, nor wires `pluginHost.runChatParams` or `pluginHost.runSessionCompacting` into `AgentEngine`!
  5. **Canvas Host & Inline Generative UI Gaps (`P1`):** `CanvasHost.tsx` renders `canvas.render` items only inside the right-hand inspector tab (`App.tsx:862-885`), lacking inline auto-resizing chat embeds (`<agent-embed>` / `<plugin-card>`), theme-token CSS synchronization (`onhostcontextchanged`), and built-in `render_canvas` tool registration in `createBuiltinTools()` so the agent can author interactive HTML/SVG diagrams directly.

---

### 3.8 Dimension 8: Remote Sandboxes & Multiplayer Spaces (`envd` + GCP `<$40` Budget)

#### What Reference Harnesses Do
- **OpenAI Codex Cloud & GitHub Copilot Coding Agent:** Provision ephemeral container sandboxes per task with a **two-phase network posture** (Phase 1: dependency setup online with cached base image; Phase 2: agent execution locked down or domain-allowlisted via firewall), streaming live session logs, syncing diffs back to local worktrees or opening Draft PRs.
- **Perplexity Spaces, Amp Cloud Threads & Claude Code CCR (`~/Desktop/src/bridge/`, `upstreamproxy/`):**
  - Perplexity Spaces bind persistent instructions, pinned docs, connectors, and multiplayer members to a shared workspace container.
  - Claude Code's `UpstreamProxy` (`upstreamproxy/upstreamproxy.ts`) keeps real OAuth/API secrets **strictly outside the sandbox VM**, injecting credentials inside an external MITM TLS proxy so a prompt-injected container process running `env` or `cat /proc/self/environ` sees only opaque placeholder tokens.
- **Hermes:** Supports pluggable serverless container backends (`Modal`, `Daytona`, `Docker`, `SSH`) that hibernate automatically on idle to keep solo/team infra costs near zero.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - Braid has remarkably thorough cloud & multiplayer primitives in code:
    - `EnvdServer` (`apps/envd/src/index.ts:181-316`): bearer-authenticated Bun daemon inside containers with `PR_SET_DUMPABLE=0` hardening, multiplexed `pty.spawn`/`exec`, 80ms debounced FS unified-diff streaming (`file.changed`), and `SIGTERM`→`SIGKILL` graceful drain.
    - `GceSpotGvisorProvider` (`packages/sandbox/src/backends/gce-spot.ts`), `CloudRunJobProvider` (`cloud-run-job.ts`), and `EgressProxy` (`egress-proxy.ts`: `PLACEHOLDER_PREFIX` token substitution + RFC1918/link-local metadata SSRF block `169.254.169.254`).
    - `SpaceManager` (`packages/core/src/spaces.ts`), `SharedArtifacts` (`shared-artifacts.ts` with `EtagConflictError` optimistic concurrency + `aclTag` ReBAC), `AutoDream` (`auto-dream.ts`), and `RoomActor` (`packages/gateway/src/room-actor.ts` with Yjs `Y.Doc`, 15s volatile awareness, 30s monotonic fenced `leaseEpoch` locks, staged patch conflict gate, and shared HITL approval queue).
    - `deploy/budget-guard/index.ts` + `deploy/terraform/*`: verified `<$40/mo` profiles (`e2_micro_solo` `~$0–$5.69/mo`, `idle_solo`, `moderate_team` `~$29.62/mo`) with `$25` (`62.5%` warn/5m idle), `$35` (`87.5%` stop Spot VMs + clamp Cloud Run `max=1`), and `$40` (`100%` hard cap + optional billing detach) Pub/Sub circuit breakers.
- **Concrete Remote Sandbox, `envd` & Multiplayer Gaps:**
  1. **`environment: "cloud"` Sessions Silently Run on Local Host (`P0`):** When a user creates a Cloud thread in Desktop (`App.tsx:1323-1329`) or selects a Space (`SpacesView.tsx:105`), `POST /api/sessions` (`packages/gateway/src/server.ts:1645-1690`) checks `if (rawMetadata?.environment === "worktree")` and has **zero branch for `environment === "cloud"` or `spaceId`**! The session runs unsandboxed/locally against the host `workspaceDir` instead of provisioning/waking a `GceSpotGvisorProvider` / `DockerBackend` container and routing `bash`/`read`/`write`/`pty` over `createEnvdWssExecClient` (`gce-spot.ts`) to `EnvdServer`!
  2. **`EnvdServer` Missing File Read/Write RPC, Port-Forwarding & Preemption Snapshot Hook (`P1`):**
     - `EnvdServer` (`apps/envd/src/index.ts:31-93`) supports `pty.*`, `exec`, and outbound `file.changed` watcher events, but lacks structured `fs.read` / `fs.write` / `fs.stat` / `snapshot.sync` endpoints (forcing tools to shell-escape base64 payloads over `exec`) and lacks TCP/HTTP dev-server port-forwarding so Desktop's `BrowserPreviewPane.tsx` can preview a web app running inside a remote Space!
     - `EnvdServer` has no 30-second GCE Spot preemption `ACPI/SIGTERM` hook to flush dirty workspace diffs to GCS before Spot reclamation, and no built-in idle timer reporting last-activity timestamps to trigger the 15-minute (or Tier-1 5-minute) auto-sleep.
  3. **Multiplayer `RoomActor` Yjs State Is Volatile & Disconnected From Desktop UI (`P1`):**
     - `RoomActor` (`packages/gateway/src/room-actor.ts:173-215`) holds `readonly doc = new Y.Doc()`, `fileRevisions`, `leasesByResource`, and `approvals` **purely in RAM** (`RoomManager` never flushes `getYjsStateSnapshot()` to `SqliteStore` or `CloudStorageAdapter`!). If Cloud Run scales to zero (`min_instances = 0` for the `<$40/mo` budget!), **all Yjs room state, pending diff previews, and room approvals are wiped on cold start**!
     - Desktop (`DaemonClient` in `apps/desktop/src/lib/daemon-client.ts` and `SpacesView.tsx`) never sends `room.join`, `room.yjs_update`, or `room.awareness` WebSocket frames—multiplayer presence avatars, lease badges, and shared HITL queues exist on the server (`server.ts:4098-4400`) with zero Desktop client binding.
  4. **`AutoDream` Consolidation Unwired From Cron / Idle Lifecycle & Budget Guard Action Stubs (`P2`):**
     - `AutoDream` (`packages/core/src/auto-dream.ts`) is tested in isolation but never scheduled by `CronScheduler` or post-session idle hooks in `createRuntime()`.
     - `deploy/budget-guard/index.ts:26-34` defines `BudgetGuardActions` as an injected interface without a concrete Cloud Run handler entrypoint (`deploy/budget-guard/server.ts`) wired to GCP Compute / Cloud Run Admin REST APIs.

---

### 3.9 Dimension 9: Security, Permissions & Approval Modes

#### What Reference Harnesses Do
- **Claude Code (`~/Desktop/src/utils/permissions/`):**
  - 6 modes (`default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions`) cycled via `Shift+Tab`.
  - **Prompt-Injection-Resistant 2-Stage XML Classifier (`yoloClassifier.ts`):** Projects only user prompts and structured tool inputs—**stripping assistant prose** so a hijacked model cannot persuade its own classifier—and uses a 64-token Stage-1 fast check + 4096-token Stage-2 CoT check sharing the exact prompt-cached prefix, backed by a `3` consecutive / `20` total denial circuit breaker (`denialTracking.ts`) that falls back to interactive human prompting.
  - Parses compound Bash ASTs (`&&`, `|`, `$()`, subshells, redirects) per subcommand and blocks writes/reads on sensitive paths (`.git/`, `.claude/`, `.env`, `~/.ssh`, shell rc files).
- **OpenAI Codex & Google Antigravity (`agy`):**
  - Codex pairs `approval_policy` (`on-request`, `on-failure`, `never`) orthogonally with kernel `sandbox_mode` (`read-only`, `workspace-write`, `danger-full-access`) and enterprise `requirements.toml` lockfiles.
  - Antigravity enforces `Deny > Ask > Allow` across global + project overrides covering **Non-Workspace File Access** (`allow/ask/deny`), **Internet Access**, **Command Allow/Denylists**, **Browser Domain Allowlists**, and blocks agent subprocesses from calling config/plugin mutation RPCs.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - Fail-closed `PermissionEngine` + 4-mode `ApprovalPolicyEngine` (`manual`, `agent_auto`, `classifier_auto`, `full_auto` gated on `sandboxActive === true` at `permission-engine.ts:418-423`), `.git`/`.harness` protected-path guard (`line 288`), `DenialCircuitBreaker` (`3` consecutive / `20` total), `TwoStageXmlSafetyClassifier` (`safety-reviewer.ts`), `SeatbeltBackend` / `BwrapBackend` / `DockerBackend`, `TokenVault` output redaction (`cli/index.ts:904`), and `X-Harness-Tool-Subprocess` anti-escalation guard (`server.ts:2272-2289`).
- **Concrete Security & Permission Gaps:**
  1. **`TwoStageXmlSafetyClassifier` Is Unwired — `classifier_auto` Runs Only 10 Static Regexes (`P0`):** In `packages/cli/src/index.ts:685-697`, `createRuntime()` instantiates `new SafetyReviewer()` (with `modelReviewer: undefined`) and `new ApprovalPolicyEngine({ ..., safetyReviewer })` (with `xmlClassifier: undefined`!). In `classifier_auto` mode (`permission-engine.ts:641-647`), `this.xmlClassifier` is falsy, so it falls back to `SafetyReviewer.review()`, which checks **only 10 hardcoded regexes** (`safety-reviewer.ts:34-100`) and returns `safe: true, decision: "allow"` for everything else! Commands like `rm -rf ./packages`, `git push --force origin main`, `cat .env`, or `python3 -c 'import urllib.request...'` are **auto-approved in `classifier_auto` mode without any LLM classifier check**!
  2. **`classifier_auto` Hard-Denies Instead of Prompting (`"ask"`) on Interactive Surfaces (`P1`):** When `classifier_auto` flags a tool call (`permission-engine.ts:670-677`), it returns `"deny"` rather than `"ask"`, preventing an interactive Desktop/TUI user from reviewing and approving legitimate flagged commands unless they manually switch modes.
  3. **Missing Workspace-Boundary Path Containment & Secret-File Guards on File/Bash Tools (`P0`):**
     - `read.ts`, `write.ts`, `hashline-edit.ts`, `glob.ts`, and `grep.ts` (`packages/tools/src/builtin/`) resolve `resolve(context.workspaceDir, input.path)` **without checking whether the resolved path escapes `workspaceDir`** (e.g., `../../../Users/kunalkumar/.ssh/id_rsa` or `/etc/hosts`) or targets sensitive files (`.env`, `.env.*`, `~/.aws/credentials`, `~/.npmrc`)! `ApprovalPolicyEngine` (`permission-engine.ts:288`) only protects `.git` and `.harness` writes—reads outside the workspace have `isReadOnly: true, permission: "allow"` and execute **with zero prompt even in `manual` mode**!
     - While `buildSanitizedBashEnv()` (`packages/tools/src/builtin/bash.ts:40, 122`) sets `HARNESS_TOOL_SUBPROCESS: "1"` on the unsandboxed fallback path, when `options.runner` (`bashRunner` → `sandboxBackend.exec` at `packages/cli/src/index.ts:510-529` and `sanitizeSandboxEnv()` at `packages/sandbox/src/backends/types.ts:46-69`) is active (the default on macOS/Linux), `bash.ts:104-112` returns early *before* `buildSanitizedBashEnv()`, omitting `HARNESS_TOOL_SUBPROCESS=1`! Moreover, even when `HARNESS_TOOL_SUBPROCESS=1` *is* set in child `env`, `checkNotSubprocessHeader` (`packages/gateway/src/server.ts:2272-2289`) only inspects the voluntary `X-Harness-Tool-Subprocess` HTTP header on incoming HTTP requests (which a `curl` or script inside `bash` never sends unless explicitly added, and `process.env` is the daemon's own env, not the caller's)!
  4. **No Untrusted-Content Prompt-Injection Delimiters or Universal Local `audit_log` (`P1`):**
     - Outputs from `web_search`, MCP servers, and external files enter tool-result blocks without spotlighting/untrusted boundary envelopes (`<untrusted_external_content>`).
     - `SqliteStore.appendAuditLog()` (`sqlite-store.ts:239-267`) is never called by `StreamingToolExecutor` or `ApprovalPolicyEngine` for local tool calls and permission grants/denials.

---

### 3.10 Dimension 10: User-Centric Onboarding, Observability & Keyboard-First UX

#### What Reference Harnesses Do
- **Claude Code (`~/Desktop/src`):** First-run onboarding wizard (`projectOnboardingState.ts`, `/init` generating `CLAUDE.md`), `/doctor` health diagnostics, `/cost` & `/context` breakdown (system vs tools vs MCP vs memory vs messages + cache hit %), `Shift+Tab` mode cycling, double-`Esc` `/rewind`, and hot-reloaded `~/.claude/keybindings.json` with duplicate-key and reserved-shortcut validation (`keybindings/loadUserBindings.ts:133-220`, `validate.ts`).
- **Hermes, OpenCode, Codex & Antigravity:**
  - Hermes provides `hermes setup` (OAuth/API wizard) and `hermes doctor` (validating keys, `.env`, sandbox binaries, MCP endpoints).
  - OpenCode & Raycast/Linear benchmarks (cross-referenced in [`04-design-system-ux.md`](./04-design-system-ux.md)) provide instant zero-config launch, custom Markdown slash commands (`.opencode/commands/*.md`), `<Leader>` keyboard chords, and `⌘K` action footers.

#### What Braid Does Today (Code Evidence)
- **Strengths:**
  - OS Keychain encrypted secret storage (`apps/desktop/electron/secret-vault.ts` via Electron `safeStorage`), automatic Ollama fallback when no cloud env keys are set (`cli/index.ts:804-814`), `cmdk` `⌘K` `CommandPalette.tsx`, global OS summon hotkey (`⌘⇧Space`), and an SVG context utilization ring with hover token/USD tooltip (`SmartComposer.tsx:392-400`).
- **Concrete Onboarding, Observability & Keyboard UX Gaps:**
  1. **Silent First-Run Failure When No Cloud Key & Ollama Offline (`P1`):** If a new user launches Braid Desktop or `harness` TUI without `ANTHROPIC_API_KEY` in their shell and without Ollama running on `:11434`, `createRuntime()` falls back to `anthropic/claude-sonnet-4-5` (`cli/index.ts:813`); the welcome screen looks ready, and their very first prompt fails mid-turn with an opaque `APICallError` instead of launching a 1-step **First-Run Setup Card** (detecting local Ollama status, offering 1-click Keychain API key entry + live "Test Connection" ping, or picking a workspace folder).
  2. **Keychain Secrets Saved in Desktop Settings Require Manual Daemon Restart (`P1`):** When a user saves an API key in `SettingsView.tsx` (`Models & Providers`), `secret-vault.ts` stores it in the Electron main vault, `DaemonSupervisor` only injects `getExtraEnv()` on `spawn()` (`apps/desktop/electron/daemon-supervisor.ts:342-345`), and the running `harness gateway` child process never receives hot-reloaded credentials unless restarted!
  3. **No `harness doctor` CLI / Health Diagnostics Panel (`P1`):** There is no `harness doctor` command or `/api/health/diagnostics` route checking provider reachability, Ollama `/api/show` `num_ctx`, `rg`/`git` availability, OS sandbox (`sandbox-exec` / `bwrap`) readiness, SQLite WAL integrity, and MCP server connection health.
  4. **Shallow Context/Cache Observability (`P2`):** `context.updated` (`agent-engine.ts:1836-1845`) reports only `{ inputTokens, outputTokens, contextWindow, utilizationPct, costUsd }`—omitting `cacheReadTokens`, `cacheWriteTokens`, cache hit rate %, and per-category context breakdown (System / Memory / Tools / MCP / Transcript) so users cannot diagnose why a session is expensive or hitting compaction.
  5. **Split Slash-Command Registries & Hardcoded Keybindings (`P2`):**
     - Desktop `SmartComposer.tsx:23-34` hardcodes only **6** slash commands (`/plan`, `/act`, `/compact`, `/diff`, `/worktree`, `/rewind`), missing CLI's `/handoff`, `/fork`, `/mode`, `/model`, `/plugin`, `/clear`, `/doctor`, `/init` (`packages/channels/src/cli/commands.ts`), and lacking user-defined `.harness/commands/*.md` prompt templates.
     - Keyboard shortcuts in `App.tsx:1463-1483` and `SettingsView.tsx:147-163` are read-only hardcoded constants (`SettingsView` displays a static table with no rebinding or `~/.harness/keybindings.json` loader), and core agent accelerators (`Shift+Tab` mode cycle, `⌘.` / `Esc` stop turn, `⌥↑` edit queued steer message, `⌘⇧R` rewind) are missing.

---

## 4. Target v2 System Architecture & Diagrams

### 4.1 Unified Local Daemon & Multi-Client Control Plane

```mermaid
flowchart TB
    subgraph Surfaces["Concurrent Client Surfaces"]
        Desktop["Braid Desktop (Electron + React)<br/>Single WS + seq Replay + Auto-Reconnect"]
        TUI["harness TUI / ask (Ink CLI)<br/>Auto-Attaches via ~/.harness/daemon.json"]
        ACP["IDE ACP Bridge (VS Code / Zed / Neovim)<br/>harness acp --attach + LspClient"]
        Channels["Messaging Channels<br/>Telegram / Slack / Discord / Web"]
    end

    subgraph Daemon["Shared Local Daemon (harness gateway · ~/.harness/daemon.json)"]
        Router["Hono HTTP + Multiplexed WS Control Plane<br/>Bearer Auth · Subprocess Guard · Rate Limiter"]
        SessionMgr["SessionRuntimeRegistry (Per-Session Isolated State)<br/>modelId · effort · planMode · approvalMode · contextBudget · AbortController"]
        Lane["LaneScheduler<br/>Per-Session Serial Turn Lane + Mid-Turn Steer Queue"]
        Engine["AgentEngine v2<br/>Cache-Safe Prompt Builder + Recovery Parser + Loop Detector"]
        Exec["StreamingToolExecutor v2<br/>ApprovalPolicy + TwoStageXmlClassifier + Path/Secret Guard + AuditLog"]
        Orch["SubagentOrchestrator + WorktreeManager<br/>Async Background Tasks + .agent.md Roles + CacheSafe Fork"]
    end

    subgraph Storage["Durable Local Persistence (~/.harness/)"]
        SQLite["SqliteStore (bun:sqlite WAL)<br/>sessions · event_replay_log · checkpoints · worktrees · grants · audit_log · FTS5"]
        AsyncLog["Async Transcript & Item Store<br/>Non-blocking append + crash-recovery turn journal"]
        FileHist["Transactional FileHistory + Scoped ShadowGit<br/>Content-addressed pre-edit @vN backups (no git clean -fd)"]
    end

    subgraph Cloud["Optional Remote Space & Multiplayer Plane (GCP <$40/mo)"]
        CloudGw["Cloud Run Gateway (min=0, max=3) + RoomActor<br/>Persisted Y.Doc Snapshots + Fenced Leases + BudgetGuard ($25/$35/$40)"]
        SpotVM["GCE Spot + gVisor VM / Docker Space<br/>EnvdServer (WSS PTY + FS RPC + Port Forward + 15m Idle Sleep)"]
        Proxy["Zero-Trust EgressProxy<br/>MITM Placeholder Secret Injection + Domain Allowlist"]
    end

    Desktop <-->|"WS (seq, room, approvals)"| Router
    TUI <-->|"WS / HTTP"| Router
    ACP <-->|"stdio JSON-RPC <-> WS"| Router
    Channels <-->|"ChannelAdapter"| Router

    Router --> SessionMgr --> Lane --> Engine
    Engine --> Exec
    Engine <--> Orch
    Router <--> SQLite
    Engine <--> AsyncLog
    Exec --> FileHist
    Exec --> SQLite

    Router -.->|"environment: cloud"| CloudGw
    CloudGw <-->|"mTLS / Bearer WSS"| SpotVM
    SpotVM -->|"Outbound HTTPS"| Proxy
```

### 4.2 KV-Cache-Safe Prompt Layout, Small-Model Recovery & Compaction Flow

```mermaid
sequenceDiagram
    autonumber
    participant Client as "Client (Desktop / TUI / ACP)"
    participant Sess as "SessionRuntime (Per-Session State)"
    participant Ctx as "Context & Mention Resolver"
    participant Cache as "KV-Cache-Safe Prompt Assembler"
    participant LLM as "Provider / Local Ollama (/api/show num_ctx)"
    participant Rec as "Tool Recovery & Loop Detector"
    participant Exec as "StreamingToolExecutor + FileHistory"

    Client->>Sess: "Submit turn (@file, @symbol, @git, @diagnostics)"
    Sess->>Ctx: "Inline bounded @mention contents + drain <task-notification>s"
    Ctx->>Cache: "Check dynamic budget (window - maxOutput - buffer)"

    opt "Tokens > Auto-Compact Threshold"
        Cache->>LLM: "Cache-sharing forked LLM summary (3-failure circuit breaker)"
        Cache->>Sess: "Append CompactionEntry (keep frozen prefix + recent tail)"
    end

    Note over Cache,LLM: "Prefix Byte-Stable: [Tools + cache_control] -> [System + Hierarchy AGENTS.md/MEMORY.md + Skills index + cache_control]"
    Note over Cache,LLM: "Dynamic state (PlanMode, Steer, Diagnostics) injected as tail <system-reminder>, NEVER mutating systemPrompt"

    Cache->>LLM: "streamText(messages, options: { num_ctx, temperature })"
    LLM-->>Rec: "Stream text / reasoning / tool_calls"

    opt "Small Model Leaked JSON / Fenced JSON / <tool_call> XML"
        Rec->>Rec: "Extract tool call + normalize argument aliases (file_path->path, cmd->command)"
    end

    Rec->>Rec: "Check Action-Signature Loop Hash (>=3 identical calls/errors -> inject breaker)"
    Rec->>Exec: "Evaluate per-session ApprovalPolicy + TwoStageXmlClassifier + Path Guard"
    Exec->>Exec: "Record FileHistory pre-edit @vN backup -> Execute -> Post-edit LSP diagnostics"
    Exec-->>Sess: "Persist typed turn items, event_replay_log (seq), & audit_log"
    Sess-->>Client: "Stream monotonic seq events"
```

---

## 5. Prioritized Architecture & Scaling Gap Register (`P0` / `P1` / `P2`)

### 5.1 `P0` — Critical Correctness, Data-Loss, Multi-Session & Small-Model Blockers

| ID | Dim | Gap Summary | Exact Braid File(s) & Line Evidence | Target v2 Architectural Fix |
| :--- | :-: | :--- | :--- | :--- |
| **ARCH-P0-01** | **1, 9** | **Singleton `AgentEngine` & `ApprovalPolicyEngine` clobber concurrent sessions** (`currentModel`, `effortLevel`, `planMode`, `approvalMode`, `mode` are global instance scalars). | `packages/core/src/agent-engine.ts:1313-1323, 1390-1468`; `packages/sandbox/src/permission-engine.ts:382-383, 450`; `packages/cli/src/index.ts:837, 959-981` | Move mutable session posture (`modelId`, `effort`, `planMode`, `approvalMode`, `contextBudget`, `denialBreaker`) into a `SessionRuntimeState` map keyed by `SessionId` (persisted in `sessions.metadata`). |
| **ARCH-P0-02** | **1** | **Durable SQLite `seq` event replay is unwired in local Gateway** (`storageAdapter` omitted, leaving only a 500-event volatile RAM ring buffer). | `packages/cli/src/index.ts:1047-1086`; `packages/gateway/src/server.ts:99, 556, 3445-3452` | Pass `storageAdapter: new LocalSqliteStorageAdapter(runtime.store)` in `createGatewayRuntime()`, batch-flush delta events or persist item lifecycle frames (`02-turn-streaming-events.md`), and prune old replay rows by age/count. |
| **ARCH-P0-03** | **2** | **Zero Anthropic `cacheControl` breakpoints & non-LLM `deterministicSummary` compaction** (0% Anthropic prompt cache hits; Tier-2/3 compaction drops 95% of history into 10×160-char lines). | `packages/core/src/agent-engine.ts:2179-2189`; `packages/core/src/compaction.ts:67-86, 206-209, 231-233`; `packages/cli/src/index.ts:837-845` | Attach `cacheControl: { type: "ephemeral" }` breakpoints to system, toolset, and penultimate turn; wire a real LLM summarizer callback (with `MAX_CONSECUTIVE_FAILURES = 3` circuit breaker and `maxOutputTokens` headroom reservation). |
| **ARCH-P0-04** | **3** | **Pure-JS `grep` crashes on unescaped regexes & reads every repo file into RAM sequentially** (ignores `.gitignore`, no `ripgrep`). | `packages/tools/src/builtin/grep.ts:64, 75-128` | Delegate `grep` and `glob` to `rg --json` / `rg --files` (respecting `.gitignore` + binary skip + max-filesize cap), with automatic fallback to `--fixed-strings` when regex compilation fails and pure-JS fallback only if `rg` is absent. |
| **ARCH-P0-05** | **4** | **Ollama / `inkling-2-mini` hardcoded `128_000` ctx, static `8_192` budget floor, narrow idx-0 JSON leak parser & zero loop detector.** | `packages/core/src/model-registry.ts:498-511`; `packages/cli/src/index.ts:834-845`; `packages/core/src/agent-engine.ts:424-461, 739-882, 1390, 2370-2397` | Query Ollama `/api/show` for real `context_length`/`num_ctx`; pass explicit `num_ctx` & `temperature: 0.1`; recompute `contextBudget` dynamically per step/model; parse fenced JSON + `<tool_call>` XML + preamble text and route mutating recovered calls through normal permissions; add 3× action-signature loop breaker. |
| **ARCH-P0-06** | **5** | **`spawn_subagent` runs synchronously in parent `workspaceDir` without worktree isolation**, causing parallel subagent file collisions. | `packages/cli/src/index.ts:917-941`; `packages/tools/src/builtin/spawn-subagent.ts` | Add `isolation: "inherit" \| "worktree"` (defaulting mutating roles to `WorktreeManager.create()`) and `run_in_background?: boolean` to `spawn_subagent`, draining `<task-notification>`s to wake the parent lane. |
| **ARCH-P0-07** | **6** | **`ShadowGit` runs destructive `git reset --hard` + `git clean -fd` on live workspace; Desktop `handleRewind` keeps stale chat & `handleRedo` rewinds to latest.** | `packages/storage/src/shadow-git.ts:227-239, 407-426`; `apps/desktop/src/App.tsx:1898-1919`; `packages/gateway/src/server.ts:2235-2270` | Replace full-tree `clean -fd` with pre-edit `FileHistory` content-addressed backups (`~/.harness/file-history/<sessionId>/`) tracking only agent-touched files; add `POST /api/sessions/:id/redo` & `/fork`; reload session messages in `handleRewind`/`handleRedo`. |
| **ARCH-P0-08** | **7** | **`McpManager` erases every MCP tool's `inputSchema` to `z.record(z.unknown())`, never loads `.mcp.json` at boot, and `SkillLoader` is invisible to `AgentEngine`.** | `packages/extensibility/src/mcp-manager.ts:1019-1031`; `packages/cli/src/index.ts:728-755`; `packages/gateway/src/server.ts:3359-3387` | Preserve `remoteTool.inputSchema` via AI SDK `jsonSchema()`; auto-discover `.mcp.json` / `~/.harness/mcp.json` / plugin MCP configs + add `POST/DELETE /api/mcp`; inject `SkillLoader.discover()` index into `AgentEngine` and register `activate_skill` + `skill_manage`. |
| **ARCH-P0-09** | **8** | **`environment: "cloud"` sessions silently execute locally on the host** instead of provisioning `EnvdServer` / `GceSpotGvisorProvider` containers. | `packages/gateway/src/server.ts:1645-1690`; `apps/desktop/src/App.tsx:1323-1329` | Route `environment: "cloud"` / `spaceId` sessions through a remote `SpaceSandboxSession` driver backed by `DockerBackend` (local dev) or `GceSpotGvisorProvider` + `EnvdServer` WSS + `EgressProxy`, failing closed if cloud runtime is unavailable. |
| **ARCH-P0-10** | **9** | **`TwoStageXmlSafetyClassifier` is unwired (`classifier_auto` = 10 regexes only), FS tools allow arbitrary reads/writes outside `workspaceDir` and on `.env`/`~/.ssh`, and subprocess mutation guard relies on a voluntary HTTP header.** | `packages/cli/src/index.ts:510-529, 685-697`; `packages/sandbox/src/permission-engine.ts:288, 641-647`; `packages/sandbox/src/backends/types.ts:46-69`; `packages/tools/src/builtin/bash.ts:40, 104-122`; `packages/gateway/src/server.ts:2272-2289`; `read.ts`, `write.ts`, `hashline-edit.ts` | Wire `TwoStageXmlSafetyClassifier` (with assistant-prose-stripped transcript) into `ApprovalPolicyEngine`; enforce realpath workspace-containment + sensitive-file (`.env*`, `~/.ssh`, `~/.aws`) `ask`/`deny` policies on all FS tools; inject `HARNESS_TOOL_SUBPROCESS=1` inside `sanitizeSandboxEnv()` too and enforce UI-only capability tokens (never voluntary headers) on registry/config mutation routes. |

---

### 5.2 `P1` — Flagship Parity, Scale & Reliability Gaps

| ID | Dim | Gap Summary | Exact Braid File(s) & Line Evidence | Target v2 Architectural Fix |
| :--- | :-: | :--- | :--- | :--- |
| **ARCH-P1-01** | **1** | **No `~/.harness/daemon.json` single-daemon discovery & `DaemonClient` lacks `Last-Event-ID` tracking and auto-reconnect.** | `apps/desktop/electron/daemon-supervisor.ts:235, 328-417`; `apps/desktop/src/lib/daemon-client.ts:211-345`; `packages/cli/src/index.ts:1379-1686` | Write `0600` `~/.harness/daemon.json` (`pid`, `port`, `token`); auto-attach `harness tui` / `acp` / `ask` to running daemon; unify `DaemonClient` onto one reconnecting WS/SSE transport tracking `lastSeenSeq`. |
| **ARCH-P1-02** | **1** | **Synchronous `readFileSync`/`appendFileSync` in `JsonlTree` & no mid-turn crash reconciliation.** | `packages/storage/src/jsonl-tree.ts:54-65, 118-123` | Replace sync FS calls with buffered async `fs/promises` append + in-memory index; mark `in_progress` turns on crash recovery as `interrupted` so sessions resume cleanly. |
| **ARCH-P1-03** | **2** | **KV-cache prefix breaks on `planMode` toggle, mid-turn `ToolSearch` tool mutation, and in-place `micro` tool pruning; missing `session_search` FTS5 tool & hierarchical `AGENTS.md` caps.** | `packages/core/src/agent-engine.ts:1014-1044, 1694-1697, 1796`; `packages/core/src/compaction.ts:88-121`; `packages/core/src/memory.ts:7, 38-45` | Deliver `planMode` as a tail `<system-reminder>` user block; keep base tool array prefix-stable; walk ancestor `AGENTS.md`/`CLAUDE.md`/`.agents/rules` with 200-line / 25KB truncation; expose `session_search` over `SqliteStore` `messages_fts`; add 413 reactive compaction. |
| **ARCH-P1-04** | **3** | **Desktop `@` mentions cap at 200 files, only prepend path text without reading content, and lack `@symbol`, `@folder`, `@git`, `@url`, `@diagnostics`.** | `apps/desktop/src/components/SmartComposer.tsx:48-61, 140-163`; `apps/desktop/src/App.tsx:473, 1509-1513` | Add `/api/workspace/search` (`rg --files` fuzzy search) + `/api/workspace/symbols` (Tree-sitter/LSP); resolve `@file` (with `#Lstart-end`), `@folder`, `@symbol`, `@git`, `@diagnostics`, and `@url` into bounded `<context_attachment>` blocks server-side. |
| **ARCH-P1-05** | **3** | **`LspClient` is unwired in `harness acp` and file-edit tools (`write`, `hashline_edit`) emit no post-edit compiler diagnostics.** | `packages/cli/src/index.ts:1506-1536`; `packages/channels/src/acp/lsp-client.ts`; `packages/tools/src/builtin/hashline-edit.ts`, `write.ts` | Wire lazy per-language `LspClient` into runtime & `AcpAdapter`; return newly introduced LSP errors inline in edit tool outputs so the model self-fixes in one turn. |
| **ARCH-P1-06** | **4** | **Small models fail `hashline_edit` anchor hashes and multi-tool argument aliases (`file_path`, `cmd`, `query`).** | `packages/core/src/agent-engine.ts:424-461, 657-664`; `packages/tools/src/builtin/hashline-edit.ts` | Add a standard fuzzy-matching `edit` (`oldString`/`newString`) tool for small models (hiding `hashline_edit` when `isSmallLocalModel`), and expand `repairToolCallArgs` across `read`, `write`, `edit`, `bash`, and `grep`. |
| **ARCH-P1-07** | **5** | **`SubagentOrchestrator` ignores `AgentRegistry` (`.agent.md` models/tools/prompts); `WorktreeManager` loses worktrees on restart, silently swallows errors, and skips `node_modules` setup.** | `packages/orchestration/src/subagent-orchestrator.ts:665-697`; `packages/orchestration/src/worktree-manager.ts:117, 169-198`; `packages/gateway/src/server.ts:518, 1669-1671` | Resolve `role` via `AgentRegistry` (applying per-agent model, system prompt, tool allowlist, and `CacheSafeParams` fork when eligible); persist worktrees in SQLite; symlink `node_modules` / run setup hook; surface worktree errors explicitly. |
| **ARCH-P1-08** | **6** | **Persisted SQLite redo stack & 1-click Turn-Dot time-travel (`ConversationTurnRail`) missing.** | `packages/storage/src/checkpoint-manager.ts:182`; `apps/desktop/src/components/ConversationTurnRail.tsx:51-75` | Persist `redo_stack` in SQLite; bind `ConversationTurnRail` dots & user turn cards to checkpoint IDs with 1-click *Restore Both / Restore Code / Fork / Edit & Resubmit*. |
| **ARCH-P1-09** | **7** | **Marketplace plugins don't load runtime `PluginHost` hooks; `CanvasHost` lacks inline embeds & `render_canvas` built-in tool.** | `packages/cli/src/index.ts:710-727`; `apps/desktop/src/components/CanvasHost.tsx`; `packages/tools/src/builtin/index.ts` | Load enabled plugin hook modules/commands into `PluginHost` (`chat.params`, `session.compacting`, `pre/post_tool_call`); register `render_canvas` tool and support inline `<agent-embed>` / `<plugin-card>` cards with live theme CSS variable sync. |
| **ARCH-P1-10** | **8** | **`EnvdServer` lacks FS RPC, port forwarding & Spot preemption flush; `RoomActor` `Y.Doc` is RAM-only (wiped on Cloud Run scale-to-zero) and unwired in Desktop.** | `apps/envd/src/index.ts:31-93`; `packages/gateway/src/room-actor.ts:173-215`; `apps/desktop/src/components/SpacesView.tsx` | Add `fs.*` RPC, port-forwarding tunnel, 15m idle heartbeat, and 30s SIGTERM GCS sync to `EnvdServer`; persist `RoomActor` `Y.Doc` updates to `StorageAdapter`; wire `room.join`/`room.awareness` into Desktop `SpacesView`. |
| **ARCH-P1-11** | **9** | **`classifier_auto` denies instead of falling back to `"ask"` on interactive UIs; no untrusted-content delimiters or local tool `audit_log` writes.** | `packages/sandbox/src/permission-engine.ts:670-677`; `packages/tools/src/streaming-executor.ts`; `packages/storage/src/sqlite-store.ts:239-267` | Return `"ask"` on interactive channels when classifier blocks (until circuit breaker trips); wrap `web_search`/MCP outputs in `<untrusted_content>` tags; record every tool execution & approval decision in `audit_log`. |
| **ARCH-P1-12** | **10** | **No first-run onboarding wizard, Keychain secret updates don't hot-reload into daemon, and no `harness doctor` health check.** | `apps/desktop/src/App.tsx`; `apps/desktop/electron/daemon-supervisor.ts:342-350`; `packages/cli/src/index.ts` | Add first-run provider/Ollama/workspace setup flow with "Test Connection"; push Keychain secret updates to live daemon via authenticated IPC/HTTP; ship `harness doctor` + `/api/health/diagnostics`. |

---

### 5.3 `P2` — Polish, Telemetry, Custom Keybindings & Cloud Ops Automation

| ID | Dim | Gap Summary | Exact Braid File(s) & Line Evidence | Target v2 Architectural Fix |
| :--- | :-: | :--- | :--- | :--- |
| **ARCH-P2-01** | **2, 10** | **Missing prompt-cache break detector & granular context meter** (`cacheReadTokens`, cache hit %, per-section System/Tools/MCP/Memory/History token breakdown). | `packages/core/src/agent-engine.ts:1836-1845`; `apps/desktop/src/components/SmartComposer.tsx:392-400` | Emit `cacheReadTokens`, `cacheWriteTokens`, and per-section token breakdown in `context.updated`; log cache-break warnings when prefix hashes change unexpectedly (à la Claude Code `promptCacheBreakDetection.ts`). |
| **ARCH-P2-02** | **5, 10** | **Two-Model Plan/Act Orchestrator routing (`opusplan` / Planner + Fast Executor) not wired.** | `packages/core/src/model-registry.ts`; `packages/core/src/agent-engine.ts:1669` | Allow per-mode model routing (e.g., frontier reasoning model in `plan` mode / `Oracle` review, fast model or local model in `act` mode with automatic escalation on failure). |
| **ARCH-P2-03** | **8** | **`AutoDream` background memory consolidation unwired & `deploy/budget-guard` lacks standalone Cloud Run HTTP entrypoint.** | `packages/core/src/auto-dream.ts`; `deploy/budget-guard/index.ts:26-34` | Schedule `AutoDream` on idle Space/session completion via `CronScheduler`; add `deploy/budget-guard/server.ts` binding Pub/Sub push requests to GCP Compute & Cloud Run Admin APIs. |
| **ARCH-P2-04** | **10** | **Split Desktop vs CLI slash commands, no `.harness/commands/*.md` custom commands, and hardcoded non-customizable keybindings.** | `apps/desktop/src/components/SmartComposer.tsx:23-34`; `apps/desktop/src/App.tsx:1463-1483`; `apps/desktop/src/components/SettingsView.tsx:147-163` | Unify slash commands across Desktop/TUI/ACP (`/handoff`, `/fork`, `/doctor`, `/init`, `/cost`, plus `.harness/commands/*.md`); load & hot-reload `~/.harness/keybindings.json` with conflict validation and add `Shift+Tab` mode cycling + `Esc` cancel. |
