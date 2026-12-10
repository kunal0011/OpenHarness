# Master Synthesis & Target Architecture Blueprint: Universal Multi-Channel AI Agent Harness

> [!NOTE]
> **Purpose:** This document synthesizes the architectural deep dives across **eleven** production AI agent harnesses—**OpenCode**, **OpenClaw**, **Pi**, **Oh My Pi (`omp`)**, **Hermes Agent**, **Amp**, **`fx`**, **Claude Code**, **OpenAI Codex**, **Google Antigravity (AGY)**, and **GitHub Copilot Agent**—together with foundational academic literature and open protocols (**MCP**, **ACP**, **A2A**, **`SKILL.md`**, **SEP-1865 MCP Apps**). It defines the prioritized functional requirements and target architecture blueprint for a **Universal Multi-Channel Agent Harness**.

---

## 1. Artifact Index

### Harness Deep Dives (11 Harnesses across 9 Documents)
1. [opencode.md](./harnesses/opencode.md) — **OpenCode** (`anomalyco/opencode`): Hono HTTP/SSE server, SQLite WAL, shadow Git `/undo`, `FileTime` locks, `opencode acp`, and `@opencode-ai/plugin`.
2. [openclaw.md](./harnesses/openclaw.md) — **OpenClaw** (`openclaw/openclaw`): Always-on Gateway daemon (`:18789`), 20+ messaging channels, lane-aware FIFO queues, embedded Pi runtime, Canvas (`A2UI`), and `dmPolicy` pairing.
3. [pi.md](./harnesses/pi.md) — **Pi** (`pi-mono` / `pi-coding-agent`): 4-tool minimalist core, JSONL tree-structured sessions (`/tree`), dual `steer`/`followUp` queues, and hot-reloadable TS extensions.
4. [omp.md](./harnesses/omp.md) — **Oh My Pi** (`can1357/oh-my-pi`): Bun + ~80k LOC Rust N-API hybrid, `hashline` / Tree-sitter `ast-edit`, 14+ LSP & 28+ DAP ops, persistent kernels, and Git worktree subagent colony.
5. [hermes.md](./harnesses/hermes.md) — **Hermes Agent** (`NousResearch/hermes-agent`): Python `AIAgent` + `hermes gateway`, `execute_code` UDS RPC programmatic tool calling, `async_delegation`, FTS5 `state.db`, and autonomous `skill_manage`.
6. [amp.md](./harnesses/amp.md) — **Amp** (`ampcode.com`): Cloud-synced team threads, specialist routing (`Oracle`, `Librarian`, `Finder`), `Handoff` replacing compaction, remote orbs, and enterprise SaaS connectors.
7. [fx.md](./harnesses/fx.md) — **`fx`** (`vercel-labs/fx`): ~7.6–8 MiB Zig binary (~10 µs cold start), `fx acp`, `libfx` (Node N-API & WASM/JSPI), byte-range `read_tool_result`, secondary safety review model, and non-escalating subagents.
8. [claude-code.md](./harnesses/claude-code.md) — **Claude Code**: `QueryEngine` / `queryLoop`, `StreamingToolExecutor`, 2-layer marketplace reconciler, 6 approval modes + 2-stage prompt-cached XML auto-classifier, `/rewind`, `color-diff-napi`, 18-IDE bridge, Teams/Swarms + `autoDream`, Teleport + `upstreamproxy` MITM.
9. [codex-agy-copilot.md](./harnesses/codex-agy-copilot.md) — **OpenAI Codex**, **Google Antigravity (AGY)**, and **GitHub Copilot Agent**: `codex app-server` JSON-RPC + kernel sandboxes + retired ghost-commit `/undo`; AGY Connect RPC + Agent Marketplace + SEP-1865 MCP Apps / GenUI / Sidecars + `/swarm` + Two-Model Orchestrator; Copilot Agent HQ + non-Git `ChatEditingSession` Checkpoints + `.agent.md` handoffs + Actions Cloud Containers.

### Literature & Cross-Cutting Category Syntheses (6 Documents)
10. [research-papers-and-literature.md](./categories/research-papers-and-literature.md) — Foundational papers (ReAct, Toolformer, Reflexion, CodeAct, SWE-agent, AutoGen, MetaGPT, Magentic-One, MemGPT, Context Rot, Manus KV-cache patterns) and open standards (MCP, ACP, A2A, Agent Skills).
11. [architecture-and-runtime.md](./categories/architecture-and-runtime.md) — Runtime topologies, turn-loop lifecycles, persistence models, compaction strategies, and KV-cache discipline.
12. [tool-calling-and-race-conditions.md](./categories/tool-calling-and-race-conditions.md) — Tool schemas, streaming parallel vs. serial execution, file/session/abort race prevention, permissions, and sandboxing.
13. [multi-channel-and-user-flows.md](./categories/multi-channel-and-user-flows.md) — Multi-channel distribution patterns, session routing (`dmScope`), chunked vs. token streaming, pairing auth, and E2E user flows.
14. [subagents-and-orchestration.md](./categories/subagents-and-orchestration.md) — Subagent philosophies, context isolation vs. KV-cache fork sharing, coordinator-worker & worktree swarms, and depth/step guardrails.
15. [extensibility-mcp-skills-plugins.md](./categories/extensibility-mcp-skills-plugins.md) — MCP transports & OAuth 2.1 elicitation, `SKILL.md` progressive disclosure & autonomous skill learning, plugin hooks, and third-party token vaults.

### Repository Architecture & Roadmap Links
- [README.md](../README.md) — Repository documentation overview and navigation hub.
- [v1-codebase-gap-analysis.md](../architecture/v1-codebase-gap-analysis.md) — Gap analysis mapping current workspace v1 implementation against target harness capabilities.

---

## 2. 11-Harness Master Comparison Matrix

| Dimension | OpenCode | OpenClaw | Pi | OMP (`oh-my-pi`) | Hermes Agent | Amp | `fx` | Claude Code | OpenAI Codex | Google Antigravity (AGY) | GitHub Copilot Agent |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Runtime / Language** | Strict TS on **Bun** + Zig (`OpenTUI`) | TS on **Node.js v22+** | TS on **Node.js** (`pi-tui`) | TS on **Bun** + ~80k LOC **Rust** (N-API) | **Python 3.11** (via `uv`) | Proprietary SaaS + TS (`@ampcode/cli`) & Python SDK | **Zig** (~7.6–8 MiB native; WASM/JSPI `libfx`) | TS on **Bun** + React/Ink + Rust N-API (`color-diff-napi`) | **Rust** workspace (`codex-rs`) + TS/Python SDKs | Local **Connect/gRPC Language Server** + Electron/IDE/CLI + Python SDK | TS (**VS Code Extension Host**) + Copilot CLI + GitHub Actions |
| **Process Model** | Decoupled **Hono HTTP + SSE** server (`:4096`) or in-process host | Always-on **Gateway daemon** (`launchd`/`systemd`, `:18789`) embedding Pi | Monolithic CLI + `stdin`/`stdout` JSON-line RPC + TS SDK | Bun TS loop + Rust N-API crates + `packages/thread/` workers + Python/Bun kernels | Dual CLI/TUI + always-on **`hermes gateway`** + UDS RPC child scripts | Local CLI/IDE synced with **Cloud Threads** + remote runners ("orbs") | Dependency-free binary (~10 µs cold start) + `fx acp` + `libfx` | `QueryEngine` CLI + `bridgeMain.ts` (`HybridTransport`/CCR) + `DirectConnectSessionManager` | Stateful **`codex app-server`** daemon (**JSON-RPC 2.0** over `stdio`/UDS/WS) | Stateful **`LanguageServerService`** (HTTP Connect + CSRF) driving Desktop, IDE, `agy`, SDK | Interactive Extension Host (`ChatEditingSession`) + out-of-process CLI + Actions containers |
| **Persistence** | **SQLite WAL** (`opencode.db`, Drizzle) + **Shadow Git** | **SQLite** (`better-sqlite3`) + **FTS5** + **`sqlite-vec`** over Markdown | Append-only **JSONL trees** (`id` + `parentId`) | Append-only **JSONL trees** + optional **Hindsight** memory | **SQLite WAL** (`state.db`) + **FTS5** (`session_search`) + `MEMORY.md` / `USER.md` + Honcho | Server-side **Cloud Threads** (`ampcode.com/threads/<id>`) + `Handoff` | Local **SQLite** (`~/.fx/sessions/`) + JSONL usage logs (`~/.fx/usage.jsonl`) | Session JSONL (`recordTranscript`) + sidechain logs + `FileStateCache` + `memdir/` | Persistent `app-server` **Threads** (`Thread` → `Turn` → `Item`) + local history | Trajectory store + `<appData>/brain/<conv-id>/` Artifacts + `~/.gemini/config/` | `ChatEditingSession` storage (`requestId` / `undoStopId`) + GitHub PR/Session Logs |
| **Agent Loop** | `SessionPrompt` / `SessionProcessor` (`streamText` + Zod `Bus`) | Resilient attempt loop (`run.ts`) wrapping `pi-agent-core` | Deterministic loop polling `getSteeringMessages()` & `getFollowUpMessages()` | Extended Pi loop + LSP/DAP compiler/debugger feedback | `AIAgent.run_conversation()` ReAct loop + **`execute_code`** (CodeAct UDS RPC) | Mode-routed loop (`smart`, `rush`, `deep`) + test/compiler feedback | Native Zig ReAct loop enforcing global **safety step caps** | `queryLoop` generator (`while (true)`), multi-tier compaction, 529 fallback | `codex-core` `Thread` → `Turn` → `Item` streaming (`item/started` → `delta` → `completed`) | Connect RPC trajectory loop + **Two-Model Orchestrator** escalation | VS Code Agent loop + Background CLI loop + Cloud PR self-review iteration |
| **Concurrency / Race Handling** | `FileTime.assert` (`mtime`) + `FileTime.withLock` + session locks + `batch` | Per-session FIFO lane (`session:<key>`, cap `1`), global caps, `steer`/`collect`/debounce | Sequential batch + dual `steer`/`followUp` queues | `hashline` content-hash + AST edits + semaphore (`parallel.ts`) + worktrees | SQLite WAL + per-child terminals (lacks per-session turn lock, e.g. `#1468`) | Isolated **Git worktrees** per thread + parallel frontier tool calls | Concurrent watchers & parallel subagents bounded by shared step caps | `StreamingToolExecutor` + `partitionToolCalls` (cap `10`), `FileStateCache`, hierarchical `AbortController`s | Desktop parallel threads in isolated **Git worktrees**; OS job objects | `inherit` / `share` (worktree-style) / `branch` workspaces; `pre_tool_call` serialization | Background sessions in isolated **Git worktrees**; `ChatEditingSession` buffer sync |
| **Subagents / Orchestration** | Primary (`plan`/`build`) + `task` child sessions (`parentID`, resumable) | `sessions_spawn` & `sessions_send`, multi-agent bindings, `maxSpawnDepth: 2` | Deliberately omitted from core (`bash`/`tmux` or TS extensions) | "Ant Colony" `task` workers in Git worktrees returning **schema-validated JSON** | `delegate_task` + `async_delegation` (`spawn`/`check`/`steer`/`collect`/`cancel`) | Generic `Task` + specialists (`Oracle`, `Librarian`, `Finder`) + **`Handoff`** | Child sessions with per-subagent model/effort + **non-escalating** permissions | `AgentTool`, **`FORK_AGENT`** (prefix-sharing), `coordinatorMode`, `TeamCreateTool`, `EnterWorktreeTool` | `spawn_agent` (`worker`/`explorer`/custom) — historical worktree `cwd` friction (`#23095`) | **`/swarm` message board**, `invoke_subagent`, Python `run_workflow`, isolated **`browser`** subagent | **Agent HQ** (`Local`/`Background`/`Cloud`) + `/delegate` + `.agent.md` **`handoffs:`** pipelines |
| **Multi-Channel Surfaces** | `OpenTUI`, Electron, Web, VS Code/Cursor, **ACP** (`opencode acp`), OpenAPI 3.1 | **20+ chat platforms** (WhatsApp, Telegram, Slack, Discord, Signal, iMessage), WebChat, native nodes, **Canvas** | `pi-tui`, `pi-web-ui`, `pi-mom` (Slack), JSON-line RPC, TS SDK | Extended Pi TUI, Agent Hub UI, VS Code ext, RPC, 14+ LSP / 28+ DAP, `robomp` | CLI/TUI, Desktop UI, **7+ chat platforms** (`hermes gateway`), `cronjob` (`no_agent: true`) | CLI (`@ampcode/cli`), VS Code/Cursor, `amp.nvim`, Web & Mobile, `--remote-control-terminal`, `/api/v2` | Scrollback CLI, **ACP** (`fx acp`), **WASM** (`libfx`), `@ai-sdk/harness-fx`, JSONL | Ink TUI, CCR web/mobile (`bridgeMain.ts`), Direct Connect WS, **18-IDE** bridge, Chrome MCP | `codex-tui`, `codex-exec`, Desktop App, IDE extensions (VS Code/JetBrains/Xcode), Cloud web/mobile | **AGY 2.0 Electron App**, **AGY IDE** (Tab/⌘I/Chat), `agy` CLI, Python SDK | VS Code Chat/Agent HQ, Copilot CLI, GitHub.com Issues/PRs (`@copilot`) |
| **MCP / Skills / Plugins** | Stdio + Streamable HTTP/SSE MCP (`opencode mcp auth`), `SKILL.md`, `@opencode-ai/plugin` | Outbound + **Inbound MCP** (`openclaw mcp serve`), **ClawHub**, Gateway plugins + `HOOK.md` | **No native MCP in core**; Pi Packages (`npm`/`git:`); `pi.on` TS extensions | Native `discoverMCPServers`, `~/.omp/agent/skills`, Pi `pi.on` hooks | `mcp_servers` YAML, `agentskills.io` + **`skill_manage`**, Python `register(ctx)` plugins | `amp.mcpServers` + skill `mcp.json`, `.agents/skills/`, `@ampcode/plugin`, `AMP_TOOLBOX` | Native `fx mcp` + `/trust`, `SKILL.md` auto-discovery, no plugin runtime | Full MCP (all transports + OAuth 2.1 + `-32042`), 6-layer `SKILL.md`, Marketplace plugins + 27 `HookEvent`s | `[mcp_servers.*]` (`codex mcp add`), `.agents/skills/*/SKILL.md`, `AGENTS.md` | Atomic **`plugin.json`** (skills/rules/hooks/Streamable HTTP MCP/agents/sidecars), strict protojson hooks | `.vscode/mcp.json`, **`@mcp` Registry**, `.github/agents/*.agent.md`, `copilot-instructions.md` |
| **Marketplaces / Registries** | **Models.dev** open model catalog + npm `@opencode-ai/plugin` | **ClawHub** (`openclaw skills verify`: `Pass`/`Review`/`Warn`/`Malicious`) | **Pi Packages** (`npm` / `git:` URLs) | SDK discovery modules + `~/.omp/agent/skills` + Pi Packages | `hermes skills install` + catalog memory plugins (Honcho, Mem0, etc.) | Enterprise **MCP Registry** allowlists + `.amp/plugins/` + `AMP_TOOLBOX` | `npx skills` (`SKILL.md`) + `fx mcp` (no proprietary marketplace) | **2-layer Declarative Reconciler** (`reconciler.ts`, 9 marketplace & 6 plugin sources, `.mcpb`/`.dxt`, `officialRegistry.ts`, privilege stripping) | `.agents/skills` + `[mcp_servers.*]` config (no central marketplace) | **Agent Marketplace** (`search_marketplace`, `<plugin-card>`, `customization://` UI lifecycle, anti-escalation) | **VS Code MCP Registry (`@mcp`)** + `.github/agents/*.agent.md` |
| **Canvas / Diffs** | `OpenTUI` (Zig Yoga), Desktop/Web diffs, IDE context injection | **Canvas (`A2UI`)** Gateway-hosted interactive webview panels (`WKWebView`) | Retained-mode `pi-tui` + `pi-web-ui` | Extended `pi-tui` + **Agent Hub UI** + inline LSP/DAP diagnostics | CLI TUI + Desktop UI + rich platform media attachments | CLI/IDE/Web thread diffs + `Painter` image tool | Scrollback-native CLI (no fullscreen TUI takeover) | **`StructuredDiff`** (`color-diff-napi`, `WeakMap` cache, `<NoSelect>`/`<RawAnsi>`), `/diff`, custom `ink/` renderer, **`useDiffInIDE`** (`openDiff`) | `codex-tui` streaming diffs + **Desktop App diff review/discard panes** | **3-layer Rich UI**: **SEP-1865 MCP Apps** (`ui://` unique-origin iframes), **GenUI** (`<agent-embed>`), **Sidecars** (`sidecar://`), IDE diff overlays | `MultiDiffEditor`, inline diff zones, changed-files pill, **per-hunk Keep/Undo** |
| **Approval / Auto Modes** | Ordered `allow`/`ask`/`deny` + `permission.ask` hook + `plan`/`build` | `dmPolicy` (`pairing`/`allowlist`) + cryptographic node/exec approvals | "YOLO mode" by default; `tool_call` extension gates | `pi.on('tool_call')` + TUI permission dialogs | `dmPolicy` pairing/allowlists + fail-closed `pre_tool_call` + `write_approval` | No default prompts; `@ampcode/plugin` `tool.call` + `amp.guardedFiles.allowlist` | Fail-closed `permissions.zig`: **`auto`** (**secondary safety review model**), `ask`, `full-access` | **6 modes** (`default`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`, `auto` **2-stage prompt-cached XML classifier** + `DENIAL_LIMITS` 3/20) | Orthogonal `approval_policy` (`on-request`, `on-failure`, `never`; `untrusted` retired) × `sandbox_mode` + `requirements.toml` | **`Deny > Ask > Allow`** (`action(target)`: `always-proceed`, `request-review`, `strict`, `proceed-in-sandbox`) + fail-closed policy hooks | Regex **`chat.tools.terminal.autoApprove`**, `chat.tools.autoApprove`, mandatory **human CI approval gate** |
| **Model Selector** | Vercel AI SDK + **Models.dev** (25+ providers, per-agent `provider/model-id`) | Swappable backends + **auth-profile rotation** + per-subagent model | `pi-ai` auto-generated catalog across 4 wire protocols + Ollama | **60+ providers** with **per-role routing** (primary/advisor/helper) + fallbacks | `hermes model` (Nous Portal/OpenRouter/Anthropic/local) + `advanced-delegation` | **Modes over Models** (`smart`, `rush`, `deep` + dials) + specialist routing (`Oracle`) | Vercel AI Gateway, ChatGPT/Grok OAuth, OpenRouter, Ollama + subagent overrides | `/model` (`<ModelPicker>`), `opusplan`, **4 effort levels** (`low`–`max`), **Opus 4.6 Fast Mode cooldown**, **529 fallback**, org `availableModels` | Model picker + **`model_reasoning_effort`** (`low`/`medium`/`high`/`xhigh`) in `config.toml` | Model picker (Gemini/partner/personal keys) + **Two-Model Orchestrator** (Deep Planner + Fast Executor) | Multi-vendor picker (OpenAI/Claude/Gemini) + **Auto dynamic routing** (~10% discount) + **BYOK** |
| **Point-in-Time Rewind / Checkpoints** | **Shadow Git `/undo` & `/redo`** (`git write-tree` outside `.git`) | SQLite session store + Markdown (no turn-level file rewind) | **Append-only JSONL `/tree`** (`/branch-here` + `BranchSummaryEntry`, no file rollback) | Inherited Pi `/tree` + `Escape` abort/restore | SQLite `state.db` in-place compaction (no turn-level file rewind) | **`Handoff`** (extracts state/goals/files into fresh thread) | Local SQLite + `fx session fork` / `--resume` (no file rewind) | **`/rewind` (`utils/fileHistory.ts`)**: pre-edit `@vN` backups + `<MessageSelector>` (`both`/`code`/`conversation`/`summarize`) | Early **Ghost Commit `/undo` un-shipped** (`.git` bloat/index corruption); relies on worktrees & Desktop discard | Artifact review gates + `share`/`branch` swarm workspaces + IDE diff overlays | **First-class Chat Checkpoints (`ChatEditingSession`)**: non-Git `createSnapshot`/`restoreSnapshot` (`undoStopId`) + **chat truncation + Redo + Fork** |
| **Sandboxing & Remote Containers** | `permission.ask` + `packages/codemode` + remote `opencode serve` | Docker / Podman / OpenShell / SSH sandboxes (`workspaceAccess`) | Optional Gondolin micro-VM ext + `pi-pods` (vLLM GPU pods) | Rust `crates/iso` isolation PAL + RPC for containerized CI/CD | Local/`bwrap`, Docker, **Singularity**, SSH, **Modal**, **Daytona**, **Vercel Sandbox** | **Remote Runners / Orbs** (`--remote-control-terminal` via `tmux`), detached execution | Host-only creds; `@ai-sdk/harness-fx` inside **`@ai-sdk/sandbox-vercel`** | **`sandbox-exec`/`bwrap`**, **CCR Remote Containers + Teleport** (3-tier `git bundle`, **`upstreamproxy` MITM + `prctl(PR_SET_DUMPABLE, 0)`**) | Native **Seatbelt / Landlock+bwrap+seccomp / Windows AppContainer**; **Codex Cloud** (2-phase setup->network-off) | **Terminal Sandbox**, **Browser Sandbox** (`uploads/` auto-wipe, `BROWSER_HOST_FACTS`), **MCP App unique-origin `default-src 'none'` iframes** | Background CLI worktrees; **GitHub Actions ephemeral containers** (~59m cap, Firewall, `copilot/` Draft PRs) |
| **Multiplayer / Teams** | `/share` & `/unshare` session URLs | Multi-agent bindings + `dmScope` multi-user isolation + `sessions_send` | `pi-mom` Slack bot for team channels | "Ant Colony" worktree workers + `robomp` GitHub automation | Multi-user Gateway pairing/allowlists + `async_delegation` | **Cloud-synced team threads** (Unlisted/Workspace/Group, forkable) + shared runners + GitHub/Linear/Slack | Single-user / CI-embeddable (`AI_AGENT=fx`) | **Agent Swarms / Teams** (`TeamCreateTool`, file-locked `teammateMailbox.ts`, `tasks/`, `tmux`/`iTerm2`/`AsyncLocalStorage`, permission bubbling) + **Org Team Memory Sync** + `autoDream` | Desktop multi-thread Git worktrees + `spawn_agent` | **`/swarm` shared board** (`waiting`/`working`/`stopped`/`killed`, `fork`, `n`-shards, live model swap) + `run_workflow` | **Agent HQ** + `/delegate` + `.agent.md` `handoffs:` + collaborative `copilot/` Draft PR review |
| **Best-In-Class Pattern to Steal** | **Shadow Git `/undo` + `FileTime` locks + Hono OpenAPI/SSE split** | **Lane-aware FIFO queues + `dmScope` routing + Stream Block Chunker** | **Append-only JSONL `/tree` + `steer`/`followUp` dual queues** | **`hashline` / AST edits + Git worktree colony with JSON contracts** | **`execute_code` UDS RPC (CodeAct) + `skill_manage` + `no_agent` cron** | **Specialist routing (`Oracle`) + `Handoff` over lossy compaction** | **Secondary safety review model + byte-range handles + non-escalating subagents** | **`StreamingToolExecutor` + `FORK_AGENT` prefix sharing + 2-stage XML classifier + `upstreamproxy` MITM** | **Bidirectional JSON-RPC `app-server` + 3-OS kernel sandboxing + 2-phase cloud network lock** | **SEP-1865 MCP Apps / GenUI / Sidecars + `/swarm` board + Two-Model Orchestrator + `BROWSER_HOST_FACTS`** | **Non-Git `ChatEditingSession` Checkpoints (`Redo`/`Fork`) + per-hunk Keep/Undo + Actions PR CI gate** |

---

## 3. Functional Requirements for a Universal Multi-Channel Agent Harness

Requirements are prioritized as **P0 (Must-Have Foundation)**, **P1 (High-Leverage Differentiator)**, and **P2 (Advanced / Ecosystem Scale)**.

### 3.1 Core Runtime, Model Routing & Turn Lifecycle
- **[P0] Decoupled Control-Plane Daemon + Embeddable Host Mode:** Expose a single typed HTTP + WebSocket/SSE or bidirectional JSON-RPC 2.0 (`app-server` / Connect RPC) control plane that runs either in-process for zero-latency local CLI/SDK use or as a persistent daemon surviving UI disconnects (`OpenCode`, `OpenClaw`, `OpenAI Codex`, `AGY`).
- **[P0] Deterministic Event-Driven Turn Loop:** Implement a ReAct loop with explicit item lifecycle events (`item/started` → `item/delta` → `item/completed` / `agent_start` → `agent_end`), `AbortController` propagation, and strict differentiation between user cancellation (halt immediately) and provider timeout/413/429/529 (retry/recover).
- **[P0] Resilient Error Withholding, Fallback & Model Routing:** Support multi-provider model selection with reasoning-effort dials (`low`–`max`/`xhigh`), automatic 529 fallback chains (`FallbackTriggeredError` with signature stripping), and withholding `413` overflow / `max_output_tokens` errors during streaming for reactive compaction or token escalation (`Claude Code`, `Codex`, `Copilot`).
- **[P1] Mid-Run Steering, Follow-Up Queues & Two-Model Orchestration:** Provide dual message queues—`steer` (polled after the current tool batch) and `followUp` (polled after `agent_end`)—with `one-at-a-time`/`all`/`collect`/`interrupt` modes (`Pi`, `OpenClaw`), plus optional Plan/Execute Two-Model Orchestration with dynamic escalation (`AGY`, `Claude Code` `opusplan`).

### 3.2 Multi-Channel Gateway, Rich UI & IDE Bridges
- **[P0] Unified Channel Envelope & Hierarchical `dmScope` Routing:** Normalize inbound events across CLI/TUI, Web/Desktop, IDE extensions, and messaging bots into a single envelope, routing to deterministic `sessionKey`s (`peer > guild/team > account > channel > default`) with `dmScope` isolation so personal memory never leaks into group chats (`OpenClaw`).
- **[P0] Native ACP (`stdio`/WS) + IDE Lockfile Discovery:** Implement the **Agent Client Protocol (ACP)** (`OpenCode`, `fx`) alongside optional IDE lockfile discovery (`~/.claude/ide/<port>.lock` + `openDiff` RPC) for instant side-by-side editor diff review (`Claude Code`).
- **[P1] Dual-Mode Streaming & High-Performance Diff Rendering:** Stream token deltas over SSE/WS to TUI/Web/IDE clients (with syntax-highlighted `WeakMap`-cached diffs and per-hunk Keep/Undo like `Claude Code` `StructuredDiff` and `Copilot`), while routing chat-platform replies through a **Stream & Block Chunker** (`OpenClaw`).
- **[P2] Interactive Canvas (`A2UI` / MCP Apps / GenUI / Sidecars) & Remote Bridge:** Support sandboxed interactive UI surfaces—unique-origin `default-src 'none'` **SEP-1865 MCP Apps**, host-themed **Generative UI**, and **UI Sidecar** panels (`AGY`, `OpenClaw` Canvas)—alongside authenticated remote bridges (`Claude Code` CCR `HybridTransport`/SSE).

### 3.3 Tooling, Concurrency Safety & Point-in-Time Rewind
- **[P0] Streaming Parallel Execution with Fail-Closed Serial Barriers:** Default all tools to `isConcurrencySafe = false`. Execute consecutive safe tools concurrently (capped, e.g., `MAX_CONCURRENCY = 10`) while streaming `tool_use` blocks, hold mutating tools at a serial barrier, and yield results in original `tool_use` order (`Claude Code`).
- **[P0] Per-Session FIFO Lane Serialization & Stale-Read File Locks:** Enforce a strict per-session concurrency cap of `1` (`session:<key>`) with quiet-window debouncing (`OpenClaw`, avoiding `Hermes #1468`), read-before-write `mtime`/content-hash checks (`FileTime.assert`), per-file mutexes (`FileTime.withLock`), and `hashline`/AST patching (`OpenCode`, `OMP`).
- **[P0] Non-Git Transactional Checkpoints & Synchronized Rewind:** Capture pre-edit/pre-turn file snapshots outside `.git` (avoiding `Codex`'s retired Ghost Commit packfile bloat) paired with synchronized conversation-tree rollback, Redo, and Fork—combining `Copilot` `ChatEditingSession` (`undoStopId`), `Claude Code` `/rewind` (`utils/fileHistory.ts` `@vN` backups), and `OpenCode` Shadow Git `write-tree`.
- **[P1] Hierarchical `AbortController`s & Programmatic Tool Calling (`execute_code`):** Isolate sibling tool failures (`siblingAbortController`) from parent turns while honoring per-tool `interruptBehavior` (`cancel` vs. `block`) (`Claude Code`), and provide an optional UDS/RPC `execute_code` bridge (`Hermes`, `CodeAct`).

### 3.4 Subagents, Teams & Multiplayer Orchestration
- **[P0] Context-Isolated Child Sessions & Non-Escalating Authority:** Spawn child subagents with fresh context windows (or resumable `parentID` sessions), shared parent step/cost budgets, and strict **non-escalation** so subagents never inherit more permissions than their parent (`fx`, `OpenCode`, `Hermes`).
- **[P1] KV-Cache Prefix-Sharing Fork + Git Worktree Colony:** Support `fork` subagents sharing a byte-identical KV-cache prefix via constant `FORK_PLACEHOLDER_RESULT` (`Claude Code`), alongside parallel mutating workers in isolated Git worktrees (`OMP`, `Codex`, `Copilot` Background, `AGY` `share` workspaces) returning schema-validated JSON.
- **[P1] Shared-Board Swarms, File-Locked Mailboxes & `handoffs:` Pipelines:** Support asynchronous `spawn`/`check`/`steer`/`collect`/`cancel` (`Hermes`), Coordinator Mode (`Claude Code`), `@mention` Swarm boards with `waiting`/`working`/`stopped`/`killed` states (`AGY`), file-locked peer mailboxes with worker permission bubbling (`Claude Code`), and declarative `.agent.md` `handoffs:` (`Copilot`).
- **[P2] Cloud-Synced Team Threads & Org Memory Sync:** Enable shareable/forkable team threads (`Amp`), secret-scanned sha256 delta org memory sync (`Claude Code` `teamMemorySync`), and background memory consolidation (`autoDream`).

### 3.5 Context Engineering & Memory
- **[P0] Static Prefix, Tool Masking & Byte-Range Offloading:** Keep system prompts and tool schemas immutable at the prefix (`Manus`), offload oversized tool outputs to disk with byte-range handles (`fx` `read_tool_result`, `Claude Code` `applyToolResultBudget`), and avoid mid-session tool mutation.
- **[P0] Multi-Tier Compaction + Clean `Handoff`:** Run non-destructive pruning (`snip` / `microcompact` / `collapse`) before lossy summarization (`Claude Code`), and offer explicit `Handoff` (`Amp`) or `summarize_up_to` partial compaction to spin up focused continuation threads.
- **[P1] SQLite WAL + FTS5/Vector Hybrid Memory + JSONL Branch Trees:** Persist canonical transcripts in SQLite (`WAL`, `busy_timeout`, `FTS5` + `sqlite-vec`) while supporting `/tree` `parentId` branching and `BranchSummaryEntry` pivots (`OpenCode`, `OpenClaw`, `Pi`, `Hermes`).

### 3.6 Extensibility: Declarative Marketplace Reconciler, MCP, Skills & Vaults
- **[P0] Bidirectional MCP + Deferred Tool Search + 3-Stage `SKILL.md`:** Support `stdio`, Streamable HTTP (+ legacy SSE fallback), and directory `/trust`; keep active tool schemas under ~30 via `ToolSearchTool` (`Claude Code`); and load `SKILL.md` progressively (metadata → body → `references/`/`scripts/` + optional `mcp.json`).
- **[P0] Declarative Marketplace Reconciler & Privilege Stripping:** Separate declarative settings intent from materialized plugin/registry state via an idempotent reconciler (`Claude Code` `reconciler.ts`), enforce anti-impersonation & org allowlists (`officialRegistry.ts`), and **strip `permissionMode`, `hooks`, and `mcpServers` from third-party plugin agent markdown** (`loadPluginAgents.ts`) so agents cannot escalate privileges silently (`Claude Code`, `AGY`).
- **[P0] Outbound OAuth Token Vault + MCP OAuth 2.1 Elicitation:** Isolate SaaS tokens in a host-side Vault and support MCP OAuth 2.1 (RFC 9728 / 8707 / 7591) + `-32042` URL-mode elicitation so raw credentials never enter LLM context or sandboxes.
- **[P1] Fail-Closed Lifecycle Hook Bus & Autonomous `skill_manage`:** Provide `PreToolUse`/`PostToolUse`/`PermissionDenied`/`SessionStart`/`Stop` hooks (`Claude Code`, `AGY`, `OpenCode`, `Hermes`), plus gated autonomous skill distillation (`Hermes` `skill_manage` + `write_approval`) and supply-chain verification (`OpenClaw` ClawHub).

### 3.7 Security, Auto-Classifier & Sandboxing
- **[P0] Multi-Stage Fail-Closed Permission Pipeline + Auto-Mode Classifier:** Evaluate Zod schemas, `validateInput()`, `Deny > Ask > Allow` rules, `PreToolUse` hooks, and path safety checks; in `auto` mode, fast-path safe/in-workspace edits and route ambiguous actions through a **prompt-stripped two-stage cached XML classifier** (`Claude Code` `yoloClassifier.ts` omitting assistant prose + `DENIAL_LIMITS` 3/20) or **secondary safety review model** (`fx` `permissions.zig`).
- **[P0] Native OS Sandboxing + Anti-Escape Hardening:** Enforce kernel isolation across platforms—macOS Seatbelt (`.sbpl`), Linux `bwrap` + Landlock + `seccomp-bpf`, Windows AppContainer (`Codex`, `Claude Code` `sandbox-adapter.ts`)—and unconditionally `denyWrite` harness config/skill directories so sandboxed commands cannot rewrite their own rules.
- **[P0] Remote Container Isolation, Credential MITM Proxy & CI Guardrails:** For cloud/remote execution, enforce two-phase network lockdowns (`Codex Cloud`) or host-injected MITM credential relays with `prctl(PR_SET_DUMPABLE, 0)` and `/run` token unlinking (`Claude Code` `upstreamproxy`), untrusted browser `BROWSER_HOST_FACTS` anti-spoofing (`AGY`), and mandatory human approval before CI runs on agent PRs (`Copilot`).

---

## 4. Recommended Target Architecture Blueprint

### 4.1 High-Level Component Architecture

```mermaid
flowchart TB
    subgraph Surfaces["Multi-Channel Surfaces & Rich UI"]
        CLI["CLI / Ink / OpenTUI (StructuredDiff + /rewind)"]
        IDE["IDE Clients (ACP stdio/WS + 18-IDE Lock & openDiff)"]
        WEB["Web & Desktop (MCP Apps SEP-1865 / GenUI / Sidecars)"]
        CHAT["Messaging Bots (Slack / Telegram / Discord / WhatsApp)"]
        REMOTE["Remote Control Bridge & Cloud Containers (CCR / Actions)"]
    end

    subgraph Gateway["Control Plane Gateway (HTTP + SSE + JSON-RPC 2.0 / Connect)"]
        AUTH["Zero-Trust Auth & Pairing (dmPolicy / OAuth 2.1 / CSRF)"]
        ROUTER["Session Router (Bindings + dmScope -> sessionKey)"]
        CHUNKER["Dual Streamer (Token SSE / Diff Deltas & Block Chunker)"]
    end

    subgraph Scheduler["Concurrency, Lane & Checkpoint Engine"]
        LANE["Per-Session FIFO Lane (cap: 1 + Debounce + steer/followUp)"]
        STE["StreamingToolExecutor (Parallel Safe + Serial Barrier + Sibling Abort)"]
        CKPT["Transactional Non-Git Checkpoints (undoStopId / fileHistory / Redo / Fork)"]
        LOCK["FileTime / Hashline / AST Locks"]
    end

    subgraph Engine["Core Agent Engine"]
        LOOP["Deterministic Turn Loop (ReAct + Fallback Router + Two-Model Orchestrator)"]
        CTX["Context Manager (Static Prefix + Multi-Tier Compaction + Byte-Range Handles)"]
        STORE["Persistence (SQLite WAL + FTS5/Vec + JSONL Branch Tree)"]
    end

    subgraph Orchestrator["Subagent, Swarm & Team Orchestrator"]
        FORK["KV-Cache Fork Pool (FORK_PLACEHOLDER_RESULT)"]
        SWARM["Swarm Board, Coordinator & File-Locked Mailboxes + Tasks"]
        WT["Git Worktree Manager (Semaphore + JSON Contracts)"]
        MEM["Team Memory Sync + Auto-Dream Consolidation"]
    end

    subgraph Extensibility["Declarative Registry, Hook Bus & Auth Vault"]
        RECON["Marketplace Reconciler (Intent vs State + Privilege Stripping)"]
        HOOKS["Fail-Closed Lifecycle Hook Bus (PreToolUse / PostToolUse / Stop)"]
        SKILLS["Skill Loader (SKILL.md 3-Stage Progressive Disclosure)"]
        MCP["MCP Multiplexer (stdio / Streamable HTTP + URL Elicitation -32042)"]
        VAULT["Host-Side OAuth Token Vault + UpstreamProxy MITM (PR_SET_DUMPABLE=0)"]
    end

    subgraph Sandbox["Pluggable Permission & Sandbox Runner"]
        PERM["Permission Gate (Deny>Ask>Allow + 2-Stage Cached XML Classifier)"]
        LOCAL["OS Kernel Sandbox (Seatbelt / bwrap+Landlock+seccomp / AppContainer)"]
        VM["Cloud MicroVM / Container (2-Phase Network Lock / Vercel Sandbox / Actions)"]
        BROWSER["Isolated Browser Sandbox (auto-wipe uploads/ + BROWSER_HOST_FACTS)"]
    end

    Surfaces <-->|"Normalized Envelope / JSON-RPC"| Gateway
    AUTH --> ROUTER
    ROUTER --> LANE
    LANE --> LOOP
    LOOP <--> CTX
    LOOP <--> STORE
    LOOP -->|"tool_use stream"| STE
    STE --> HOOKS
    HOOKS --> PERM
    PERM --> CKPT
    CKPT --> LOCK
    LOCK --> Sandbox
    LOOP <--> Orchestrator
    RECON --> HOOKS
    RECON --> SKILLS
    RECON --> MCP
    MCP <--> VAULT
    LOOP -->|"Delta Events"| CHUNKER
    CHUNKER --> Surfaces
```

### 4.2 End-to-End Prompt Execution Sequence

The sequence below traces a prompt from any surface through Gateway auth/routing, FIFO lane serialization, transactional non-Git checkpointing, interleaved streaming parallel/serial tool execution, two-stage auto-classification, worktree/fork subagent execution, OAuth MCP URL elicitation, and synchronized UI/diff delivery.

```mermaid
sequenceDiagram
    autonumber
    actor User as "User (CLI / IDE / Web / Slack)"
    participant GW as "Control Plane Gateway (Auth & Router)"
    participant Lane as "Session Lane (cap: 1 + steer/followUp)"
    participant Engine as "Core Agent Engine & Context Mgr"
    participant LLM as "LLM Router (Primary / Fallback / Two-Model)"
    participant STE as "StreamingToolExecutor & Hook Bus"
    participant Perm as "Permission Gate & 2-Stage Auto Classifier"
    participant Ckpt as "Non-Git Checkpoint / FileTime / OS Sandbox"
    participant Sub as "Subagent / Swarm (Worktree / Fork)"
    participant MCP as "MCP Server + OAuth Vault / UpstreamProxy"

    User->>GW: "Submit prompt (any channel)"
    GW->>GW: "Verify dmPolicy / OAuth / CSRF & resolve sessionKey"
    GW->>Lane: "Enqueue turn in session:<key> (debounce & steer/followUp mode)"
    Lane->>Engine: "Acquire session lock, load SQLite WAL & static prefix"
    Engine->>Ckpt: "Capture pre-turn non-Git checkpoint (undoStopId / @vN)"
    Engine->>LLM: "Stream completion (static tools + multi-tier compacted history)"

    par "Stream Deltas & Rich UI"
        LLM-->>Engine: "Text / diff deltas"
        Engine-->>GW: "Emit delta / SEP-1865 MCP App / openDiff event"
        GW-->>User: "Token SSE (CLI/IDE/Web) or Block Chunker (Slack)"
    and "Interleaved Streaming Tool Execution"
        LLM-->>STE: "tool_use #1 (read_file, isConcurrencySafe: true)"
        STE->>Perm: "Fast-path allow -> start parallel"
        LLM-->>STE: "tool_use #2 (subagent_spawn / fork, async)"
        STE->>Sub: "Spawn isolated child (Git worktree or FORK_AGENT prefix)"
        LLM-->>STE: "tool_use #3 (edit_file / bash, isConcurrencySafe: false)"
        Note over STE: "Serial barrier: wait for #1 before #3"
    end

    Ckpt-->>STE: "Return #1 file content + mtime/hash"
    STE->>Perm: "Run PreToolUse hooks & Deny>Ask>Allow rules"
    opt "Ambiguous call in auto mode"
        Perm->>Perm: "Stage 1 Fast XML -> Stage 2 Cached CoT XML (no assistant prose)"
    end
    Perm->>Ckpt: "Snapshot pre-edit @vN, acquire FileTime.withLock, run in Seatbelt/bwrap"
    Ckpt-->>STE: "Apply #3 hash/AST edit & release lock"
    Sub-->>STE: "Return #2 schema-validated JSON summary"

    opt "External SaaS / Container Tool Call"
        LLM-->>STE: "tool_use #4 (mcp_linear_update or curl)"
        STE->>MCP: "Forward via host OAuth Vault or UpstreamProxy MITM"
        alt "Missing Downstream Consent (-32042 URL Elicitation)"
            MCP-->>GW: "Surface out-of-band OAuth URL to User"
            User->>MCP: "Approve OAuth directly (tokens never enter LLM)"
            STE->>MCP: "Retry tools/call"
        end
        MCP-->>STE: "Return tool result"
    end

    STE-->>Engine: "Yield ordered tool_results + run PostToolUse hooks"
    Engine->>Engine: "Poll steer queue; if empty, persist to SQLite & check autoDream"
    Engine-->>GW: "Emit final reply & interactive Keep/Undo diff"
    GW-->>User: "Deliver final reply / Restore Checkpoint option"
    Lane->>Lane: "Release session lock & drain followUp queue"
```

### 4.3 Key Architectural Trade-Offs & Recommended Tech Stack

| Decision Area | Recommended Choice | Why (Grounded in 11-Harness Evidence) | Key Trade-Off |
| :--- | :--- | :--- | :--- |
| **Control Plane & Core Runtime** | **TypeScript on Bun** (or **Rust core + TS/Python SDK** via `app-server` JSON-RPC) | `OpenCode` (Bun + Hono + Zig OpenTUI), `OMP` (Bun + Rust N-API), and `Claude Code` (Bun + `color-diff-napi`) pair rapid Zod schema sharing with native-speed AST/diff/sandbox crates, while `Codex` (`codex-rs` `app-server`) proves a standalone JSON-RPC daemon cleanly decouples UI surfaces. | Larger memory footprint than `fx`'s 8 MiB Zig binary; mitigate by keeping core dependencies lean and supporting an ACP/headless mode. |
| **API, Streaming & Rich UI** | **HTTP + SSE + JSON-RPC 2.0 / ACP (`stdio`/WS)** + **SEP-1865 MCP Apps** | `OpenCode` (Hono + OpenAPI 3.1 + SSE) and `Codex` (`Thread`/`Turn`/`Item` JSON-RPC) serve CLI, Desktop, Web, and SDKs from one engine; `fx acp` / `opencode acp` eliminate bespoke IDE glue; `AGY` MCP Apps + `OpenClaw` Block Chunker handle rich webviews and chat bots from one event stream. | Requires strict event schema discipline so Token SSE, `openDiff` IDE bridges, MCP App `postMessage`, and Block Chunkers stay synchronized. |
| **Checkpoints & State Persistence** | **Non-Git Transactional Checkpoints + SQLite WAL (`FTS5` + `sqlite-vec`) + JSONL Tree** | `Codex`'s retired Ghost Commit experiment proved mutating `.git` for turn-level `/undo` corrupts indexes and bloats packfiles. Pairing `Copilot`'s `ChatEditingSession` (`undoStopId` + Redo/Fork) and `Claude Code`'s `~/.claude/file-history/` `@vN` copies with `OpenCode`/`Hermes` SQLite WAL + `Pi` `/tree` gives safe, instant rollback across files and chat. | Non-Git file backups consume disk on large assets; mitigate via `mtime`/size fast-paths, hard-linking on session fork, and bounded `MAX_SNAPSHOTS`. |
| **Tooling, Editing & Concurrency** | **Fail-Closed `StreamingToolExecutor` + Deferred `ToolSearch` + `hashline`/AST + `execute_code`** | Keeps active prompt tools under ~30 (`Claude Code` `ToolSearchTool` + `SKILL.md` progressive disclosure), executes safe reads concurrently while serializing mutations (`StreamingToolExecutor`), eliminates line-drift errors (`OMP` `hashline`/`ast-edit`), and collapses multi-step loops (`Hermes` `execute_code`). | `execute_code` and Tree-sitter AST parsers add runtime/grammar dependencies; treat them as optional capabilities with graceful fallback to standard `edit`/`bash`. |
| **Approval, Auth & Sandboxing** | **2-Stage Cached Auto Classifier + Native OS Sandbox (`Seatbelt`/`bwrap`/AppContainer) + Host Vault / `upstreamproxy` MITM** | `Claude Code`'s prompt-stripped 2-stage XML classifier (`DENIAL_LIMITS` 3/20) + `fx`'s secondary review model automate safe velocity without prompt-injection leaks; OS kernel sandboxes (`Codex`, `Claude Code`) deliver <50ms local isolation, while MicroVMs + `upstreamproxy` (`prctl(PR_SET_DUMPABLE, 0)`) / 2-phase network lock (`Codex Cloud`) keep credentials off disk and out of LLM context. | Maintaining behavioral parity across macOS Seatbelt, Linux `bwrap`+Landlock, Windows AppContainer, and cloud MicroVMs requires a disciplined Sandbox Provider abstraction. |
| **Extensibility & Multi-Agent** | **Declarative Marketplace Reconciler (with Privilege Stripping) + Worktree/Fork/Board Swarms** | `Claude Code`'s `reconciler.ts` + `loadPluginAgents.ts` privilege stripping prevents third-party plugins from silently escalating permissions; combining `FORK_AGENT` prefix sharing (`Claude Code`), Git worktrees (`OMP`, `Codex`, `Copilot`), `/swarm` boards (`AGY`), and `.agent.md` `handoffs:` (`Copilot`) covers both low-latency research and parallel implementation. | Multi-agent swarms multiply token usage and coordination complexity; enforce non-escalating subagent permissions, shared step/cost budgets, and schema-validated JSON returns. |

---

## 5. Suggested Next Steps

1. Review [v1-codebase-gap-analysis.md](../architecture/v1-codebase-gap-analysis.md) and [README.md](../README.md) to align the 11-harness blueprint findings with the current workspace codebase and prioritized implementation roadmap.
2. Lock the Phase 1 foundation decisions: core daemon protocol (**HTTP+SSE vs. JSON-RPC 2.0 `app-server`**), non-Git checkpoint storage layout, and initial target surfaces (**CLI/ACP + Desktop/Web + Messaging Gateway**).
