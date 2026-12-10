# Multi-Channel Distribution & User Flows Across AI Agent Harnesses

> **Scope:** Cross-harness synthesis grounded in the architectural analyses of **OpenCode**, **OpenClaw**, **Pi**, **Oh My Pi (`omp`)**, **Hermes Agent**, **Amp**, **`fx`**, and **Claude Code**, alongside the [research & protocol survey](research-papers-and-literature.md).

Modern AI agent harnesses have evolved well beyond single-process terminal loops. Across the eight surveyed systems, distribution architectures diverge into four distinct models: **always-on messaging gateways** (`OpenClaw`, `Hermes`), **decoupled local/remote HTTP+SSE servers** (`OpenCode`), **remote-control bridges & WebSocket managers** (`Claude Code`), and **embeddable RPC/SDK/protocol engines** (`Pi`, `OMP`, `fx`, `Amp`).

---

## 1. Channel & Surface Matrix

| Harness | CLI / TUI | IDE Integration | Desktop / Web | Messaging Platforms | Headless / RPC / SDK / Cron |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OpenCode** (`anomalyco/opencode`) | SolidJS (`@opentui/solid`) on **OpenTUI** (`@opentui/core`), native **Zig** renderer with Yoga Flexbox & differential cell updates (`packages/opencode/src/cli/cmd/tui`) | Official VS Code / Cursor / Windsurf / VSCodium extension (`Cmd/Ctrl+Esc`, `@File#L37-42` context injection); **ACP** (`opencode acp`, JSON-RPC over `stdio`) for Zed, Neovim (`avante.nvim`, `codecompanion.nvim`), JetBrains; built-in **LSP** (`"lsp": true`) | **Electron** Desktop (`packages/desktop`, rebuilt from Tauri prototype) bundling SolidJS UI (`packages/app`) + CLI sidecar; **Web UI** (`opencode web` / `opencode serve`); `/share` web URLs | — | Hono HTTP + SSE server (`:4096`), OpenAPI 3.1.1 (`GET /doc`), `@opencode-ai/sdk` (TS/JS), in-process host mode, `opencode attach` |
| **OpenClaw** (`openclaw/openclaw`) | Built-in **CLI** connecting over WebSocket (`127.0.0.1:18789`) with scoped roles (`operator.admin`) | Inbound MCP server mode (`openclaw mcp serve`) exposing channels/skills to external clients (e.g., Claude Code, Codex) | Zero-setup **WebChat** browser UI, Web Admin Dashboard, native **macOS / iOS / Android** companion apps (`apps/`), **Canvas (`A2UI`)** (`WKWebView`) | 20+ surfaces via `src/channels/`: **WhatsApp** (Baileys QR), **Telegram** (grammY long-polling), **Slack** (Bolt Socket Mode), **Discord** (`discord.js`), **Signal** (E2EE), **iMessage** (`imsg` stdio JSON-RPC / BlueBubbles) | Always-on daemon (`launchd` / `systemd`), **Cron** (`openclaw.json`) & `HEARTBEAT.md` wakeups, Webhooks (GitHub, Gmail/PubSub), WebSocket node protocol (`role: node`) |
| **Pi** (`pi-mono` / `pi-coding-agent`) | Retained-mode differential-rendering **`pi-tui`** (~600 lines) with live `steer` / `followUp` queuing | JSON-line RPC (`stdin`/`stdout`) for IDE wrappers | **`pi-web-ui`** (`@mariozechner/pi-web-ui`) pre-built web components & chat panel for browser UIs / remote control | **`pi-mom`** Slack bot harness mapping team Slack messages to the coding agent | Print/JSON mode (`stdout`), `stdin`/`stdout` JSON-line RPC, direct TS/Node SDK (`pi-agent-core`, `pi-coding-agent`) |
| **Oh My Pi (`omp`)** (`can1357/oh-my-pi`) | Extended Pi TUI on **Bun + Rust N-API** (`omp`) with `Escape` abort/restore, `Alt+Up` queue recall, and **Agent Hub UI** | Machine-readable RPC mode + VS Code companion extension; native **LSP** (14+ ops: TS, Biome, Pyright, `rust-analyzer`) & **DAP** (28+ ops: `lldb`, `dlv`, `debugpy`) | — | — | Headless/RPC modes, `@oh-my-pi/pi-coding-agent` SDK (`createAgentSession`, `SessionManager`, `ModelRegistry`), `robomp` (Python/FastAPI GitHub triage/PR automation) |
| **Hermes Agent** (`NousResearch/hermes-agent`) | Python **`hermes`** CLI (`hermes_cli` / `cli.py`): interactive chat/TUI, `hermes setup`, `hermes model`, `hermes doctor`, `hermes dump` | — | Desktop UI (`hermes desktop`) | Unified **`hermes gateway`** daemon across **Telegram, Discord, Slack, WhatsApp** (`wacli`/Business API), **Signal** (`signal-cli`), **Email**, and **Microsoft Teams** | `hermes gateway` daemon, built-in `cronjob` tool (pre-check scripts, URL monitors, `no_agent: true` deterministic checks), UDS RPC (`execute_code`), Nous Portal Tool Gateway |
| **Amp** (`ampcode.com`) | `@ampcode/cli` (`amp`) interactive TUI and non-interactive `amp --no-tui --share` | VS Code & Cursor extensions (`amp --ide`), Neovim (`amp.nvim` + diagnostic script for buffers/cursor/LSP), legacy `amp --jetbrains` (deprecated) | **Web & Mobile** (`ampcode.com`): web composer, cloud-synced threads (`ampcode.com/threads/<id>`), activity feed (`ampcode.com/feed`) | — | `@ampcode/sdk` (TS) / `amp-sdk` (Python) `execute({ prompt, options })`, External API (`/api/v2`), remote runners/orbs (`--remote-control-terminal` via `tmux`) |
| **`fx`** (`vercel-labs/fx`) | Scrollback-native **Zig** CLI (`fx`) printing directly to terminal scrollback (native to `tmux`, pipes, CI/CD) | **ACP** (`fx acp`) JSON-RPC server over `stdio` for compliant editors without proprietary extensions | **WASM** build of `libfx` (via JSPI) for browser/serverless; `@ai-sdk/harness-fx` streaming UI messages (`toUIMessageStream`) | — (external via MCP, e.g., Slack) | `fx ask --json`, `fx ask --stream-events` (JSONL), `libfx` (Node.js native addon + WASM), `@ai-sdk/harness-fx` (`HarnessAgent` inside `@ai-sdk/sandbox-vercel`) |
| **Claude Code** | TypeScript/React (**Ink**) TUI (`entrypoints/cli.tsx`, `ink/`, `components/`) | IDE MCP transports (`sse-ide`, `ws-ide` in `services/mcp/client.ts`) | **Claude Code Remote (CCR)** web/remote sessions; `--claude-in-chrome-mcp` & `--chrome-native-host` | — | Headless/SDK/Print (`QueryEngine`, `ask()`, `SDKMessage`, `structuredIO`), `bridge/bridgeMain.ts`, `remote/RemoteSessionManager.ts`, `server/directConnectManager.ts`, `--daemon-worker` |

---

## 2. Distribution Patterns

### 2.1 Gateway + Channel Adapters (`OpenClaw`, `Hermes`)
Both **OpenClaw** and **Hermes Agent** treat messaging platforms as first-class surfaces by decoupling platform-specific transport from the core agent loop via a single long-lived daemon:

* **OpenClaw (`src/gateway/` + `src/channels/`):**
  * Runs a single persistent HTTP + typed WebSocket control plane on `127.0.0.1:18789` (managed via `launchd` on macOS or `systemd` on Linux).
  * Platform adapters (`grammY` for Telegram long-polling, `Bolt` Socket Mode for Slack, `Baileys` for WhatsApp QR linking, `discord.js`, `imsg` stdio JSON-RPC / BlueBubbles for iMessage) normalize inbound messages, media, voice notes, and reactions into a uniform internal envelope.
  * Rather than spawning external agent subprocesses, the Gateway embeds **Pi** (`@mariozechner/pi-agent-core` and `@mariozechner/pi-coding-agent`) directly via `createAgentSession` in `src/agents/pi-embedded-runner.ts` and owns the resilient attempt loop (`run.ts`).
  * Native companion apps (`apps/macos`, `apps/ios`, `apps/android`) connect over WebSocket with `role: node` to expose hardware capabilities (`camera.*`, `screen.record`, `location.get`, `system.run`).
* **Hermes (`hermes gateway`):**
  * A single Python background daemon multiplexes events from Telegram, Discord, Slack, WhatsApp, Signal, Email, and Teams into the shared `AIAgent` runtime (`run_agent.py`), SQLite `state.db` (WAL mode), and `~/.hermes/skills/`.
  * Pairs the messaging gateway with a built-in `cronjob` scheduler (`no_agent: true` pre-checks avoid waking the LLM until an anomaly occurs) and a Nous Portal Tool Gateway (`hermes setup --portal`) for web search, TTS, image generation, and browser automation.

### 2.2 Local/Remote HTTP+SSE Server (`OpenCode`)
**OpenCode** eliminates duplicate UI/agent logic through a strict client-server split (`packages/opencode/src/server`):
* **Hono HTTP + SSE Server:** Listens on port `4096` (`opencode serve` or `opencode web`), exposing REST endpoints (`routes/session.ts`, `routes/project.ts`), an auto-compiled OpenAPI 3.1.1 spec (`GET /doc`), and SSE event streams (`GET /event`, `GET /global/event`) fed by an internal Zod-typed `Bus` (`packages/opencode/src/bus`).
* **Deployment Flexibility:** The exact same server powers:
  1. **In-Process Host Mode:** CLI/TUI or `@opencode-ai/sdk` runs the server in-process with zero network serialization overhead.
  2. **Sidecar Mode:** Electron Desktop (`packages/desktop`) bundles the SolidJS frontend (`packages/app`) with the local OpenCode CLI server as a managed sidecar.
  3. **Attached / Web Mode:** `opencode attach` connects a TUI to an already-running background/remote server, while `opencode web` serves the browser UI directly from Hono.

### 2.3 Bridge / Remote Session Manager (`Claude Code`)
**Claude Code** bridges local workspaces to remote/web clients and external orchestrators through three distinct transport layers:
* **Remote Control Bridge (`bridge/bridgeMain.ts`, `bridge/replBridge.ts`):** Triggered via `claude remote-control` (`rc`, `remote`, `sync`, `bridge`), it connects local machines to **Claude Code Remote (CCR)** over `bridgeApi.ts` and `HybridTransport` (`cli/transports/HybridTransport.ts`, combining HTTP, SSE, and WebSocket). Supports multi-session spawning (`sessionRunner.ts`, `createSessionSpawner()`), Git worktree isolation (`createAgentWorktree()`), JWT refresh (`createTokenRefreshScheduler()`), and `FlushGate` message ordering. `replBridge.ts` mirrors an active interactive Ink REPL remotely.
* **Remote Session Client (`remote/RemoteSessionManager.ts`):** Subscribes to remote CCR sessions via `SessionsWebSocket`, posts user messages via HTTP (`sendEventToRemoteSession()`), and bridges remote `SDKControlPermissionRequest` prompts back to the local UI (`remotePermissionBridge.ts`).
* **Direct Connect Server (`server/directConnectManager.ts`):** `DirectConnectSessionManager` maintains a direct WebSocket connection using NDJSON `StdoutMessage` framing, forwarding `SDKMessage`s to consumers and routing `control_request` (`can_use_tool`) round-trips back to the client.

### 2.4 JSON-RPC / `libfx` / Headless SDK (`Pi`, `OMP`, `fx`, `Amp`)
These harnesses prioritize lightweight embedding, protocol compliance, or cloud-synced execution:
* **Pi:** Enforces strict package layering (`pi-ai` $\rightarrow$ `pi-agent-core` / `pi-tui` / `pi-web-ui` $\rightarrow$ `pi-coding-agent` / `pi-mom`). Supports headless Print/JSON mode, `stdin`/`stdout` JSON-line RPC for IDE/automation wrappers, and direct TypeScript/Node SDK embedding.
* **Oh My Pi (`omp`):** Extends Pi's RPC and SDK (`@oh-my-pi/pi-coding-agent` exporting `createAgentSession`, `SessionManager`, `AuthStorage`, `ModelRegistry`) with a Rust N-API native core (`crates/iso`, `omp-natives`) and `packages/thread/` worker-thread RPC synchronization for background subagents.
* **`fx` (`vercel-labs/fx`):** Compiles Zig to a ~7.6–8 MiB native binary (~10 $\mu$s cold start) and exposes three headless/embedding surfaces:
  1. **ACP (`fx acp`):** Standard JSON-RPC over `stdio` for editors.
  2. **`libfx`:** Embeddable engine via a native Node.js addon or **WebAssembly (WASM)** with JSPI for browser/serverless runtimes.
  3. **`@ai-sdk/harness-fx`:** `HarnessAgent` adapter running `fx` directly inside `@ai-sdk/sandbox-vercel` and projecting events to the host via AI SDK streams (`toUIMessageStream`).
* **Amp:** Centers on **cloud-synced threads** (`ampcode.com/threads/<id>`) with server-side persistence across CLI, IDE, and web/mobile. Long-running work can detach onto remote runners/orbs (`--remote-control-terminal` via `tmux`), or be driven programmatically via `@ampcode/sdk` / `amp-sdk` (`execute({ prompt, options })`) and External API (`/api/v2`).

---

## 3. Cross-Channel Session Routing, Streaming & UX

### 3.1 Hierarchical Bindings & Session Isolation (`OpenClaw`)
When a single agent serves multiple messaging platforms and group chats, naive global state leaks private context. **OpenClaw** resolves every inbound message to a deterministic `sessionKey` using:
1. **Multi-Agent Specificity Hierarchy:**
   `peer > parentPeer > guildId+roles > guildId > teamId > accountId > channel > default`
   Each matched `agentId` gets its own isolated workspace (`~/.openclaw/workspace-<agentId>/`) and SQLite store (`openclaw-agent.sqlite`).
2. **DM Isolation Scopes (`session.dmScope`):**
   * `main` (default): All DMs share `agent:<agentId>:<mainKey>`.
   * `per-peer`: Isolated by sender ID across channels.
   * `per-channel-peer`: Isolated by channel + sender (recommended for multi-user inboxes).
   * `per-account-channel-peer`: Isolated by account + channel + sender.
   * *Memory Guard:* `MEMORY.md` is loaded primarily in main/direct sessions to prevent personal memory from leaking into shared group chats.
3. **Lane Queuing & Queue Modes:** Per-session FIFO lanes (`concurrency: 1`) serialize turns to prevent transcript corruption, while `messages.queue.mode` (`/queue`) controls mid-run arrival behavior: `steer` (default, injects at model/tool boundaries), `followup`, `collect` (batches into `Queued #1`, `Queued #2`), `steer-backlog`, or `interrupt`, governed by `debounceMs` (500ms–1000ms) and `messages.queue.drop` (`summarize` | `old` | `new`).

*(Note: **Hermes** uses SQLite `state.db` in WAL mode for concurrent reads across CLI, TUI, and gateway, though repository issues such as `#1468` note that concurrent webhook/user wakeups on the same active session require per-session turn locking.)*

### 3.2 Chunked Block Streaming vs. Token SSE
* **Token / Part SSE (IDE, Web, TUI):**
  * **OpenCode** publishes fine-grained `message.part.delta` events onto its internal `Bus`, streaming them over `GET /event` (SSE) to TUI, Electron, and Web clients.
  * **Claude Code** yields typed `SDKMessage` / `stream_event` objects from `QueryEngine` over `HybridTransport` or NDJSON `StdoutMessage` frames.
  * **`fx`** emits structured JSONL (`fx ask --stream-events`) or Vercel AI SDK UI message streams (`toUIMessageStream`).
* **Chunked Block Streaming (Messaging Platforms):**
  * Chat platforms (Telegram, Slack, Discord, WhatsApp) enforce message-rate limits and break Markdown formatting if streamed token-by-token.
  * **OpenClaw** subscribes to `subscribeEmbeddedPiSession()` and routes deltas through a **Stream & Block Chunker** that strips `<thinking>` tags, splits Markdown code fences safely, and coalesces text into platform-compliant blocks before adapter dispatch.

### 3.3 Canvas / `A2UI` (`OpenClaw`)
To overcome plain-text chat limitations on messaging and companion surfaces, **OpenClaw** provides **Canvas (`A2UI`)**—an Agent-to-UI surface hosted by the Gateway and rendered inside client apps (such as macOS `WKWebView`), enabling interactive dashboards, widgets, and structured visual outputs alongside chat.

### 3.4 Pairing & Zero-Trust Auth
* **OpenClaw (`dmPolicy` & Node Pairing):**
  * `dmPolicy: "pairing"` (default) blocks unknown DM senders and issues an 8-character pairing code that the owner must approve via CLI or Control UI; `"allowlist"` restricts access to explicit `allowFrom` user IDs.
  * Remote device nodes (`role: node`) require both cryptographic device pairing and local node execution approvals before `system.run` or hardware calls (`camera.*`, `screen.record`, `location.get`) are permitted.
* **Hermes Gateway:** Defaults to blocking unknown senders; unauthenticated messages trigger a time-sensitive pairing code approved locally via `hermes pairing approve <platform> <code>`, supplemented by static `allowed_users` allowlists.
* **OpenCode & Claude Code (Interactive/Remote Permission Gates):**
  * **OpenCode** evaluates ordered rules (`allow`, `ask`, `deny`); `"ask"` emits `permission.asked` over SSE and pauses on a pending `Promise` until the client posts `POST /permission/:id/reply`.
  * **Claude Code** bridges remote permission requests (`SDKControlPermissionRequest` via `remotePermissionBridge.ts`, or `control_request` `can_use_tool` in `DirectConnectSessionManager`) back to the controlling client, backed by JWT refresh (`createTokenRefreshScheduler()`) and `workSecret.ts`.

---

## 4. End-to-End User Flow Diagrams

### 4.1 Messaging Channel $\rightarrow$ Gateway $\rightarrow$ Agent $\rightarrow$ Chunked Reply (`OpenClaw` / `Hermes` Pattern)

```mermaid
sequenceDiagram
    autonumber
    actor User as User (Telegram / Slack)
    participant Adapter as Channel Adapter (grammY / Bolt)
    participant GW as Gateway Daemon (Auth & Router)
    participant Queue as Session Lane Queue
    participant Runtime as Embedded Agent (Pi / AIAgent)
    participant Exec as Tools / Sandbox / Node
    participant Chunker as Stream & Block Chunker

    User->>Adapter: Send message
    Adapter->>GW: Normalize inbound event into envelope
    GW->>GW: Enforce dmPolicy / allowlist (issue pairing code if unknown)
    GW->>GW: Evaluate bindings & dmScope -> sessionKey
    GW->>Queue: Enqueue turn in session lane (concurrency: 1)
    Queue->>Runtime: Acquire session lock & load workspace/SQLite history
    Runtime-->>Chunker: Stream text deltas (subscribeEmbeddedPiSession)
    Runtime->>Exec: Execute tool / sandbox / paired device node
    Exec-->>Runtime: Return tool result
    Runtime-->>Chunker: Emit final deltas & lifecycle end
    Chunker->>Chunker: Strip thinking tags, split code fences safely, coalesce blocks
    Chunker->>Adapter: Dispatch chunked reply
    Adapter->>User: Deliver formatted platform message(s)
    Queue->>Queue: Release lock & process next queued turn
```

### 4.2 IDE (ACP / Extension) $\rightarrow$ Agent Harness $\rightarrow$ LSP / File Edit $\rightarrow$ Diff / Stream (`OpenCode` / `fx` / `OMP` Pattern)

```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer (Zed / VS Code / Neovim)
    participant IDE as IDE Client (ACP / Extension)
    participant Harness as Agent Harness (opencode acp / fx acp / omp)
    participant Snap as Snapshot / FileTime Guard
    participant LLM as LLM Provider
    participant LSP as Language Server (LSP)

    Dev->>IDE: Select code (@File#L37-42) & submit prompt
    IDE->>Harness: JSON-RPC over stdio (session/prompt + context)
    Harness->>Snap: Capture pre-step snapshot (Shadow Git / FileTime)
    loop Agent Turn Loop
        Harness->>LLM: Stream prompt, context, and tool schemas
        LLM-->>Harness: Stream text deltas & file_edit tool call
        Harness-->>IDE: Stream token deltas / tool status
        Harness->>Snap: Assert read-before-write & acquire file lock
        Harness->>Harness: Apply edit to workspace file
        Harness->>LSP: Trigger diagnostics / symbol check
        LSP-->>Harness: Return compiler errors / type diagnostics
    end
    Harness->>Snap: Compute deterministic diff
    Harness-->>IDE: Stream final response & file diff
    IDE-->>Dev: Render inline diff & updated diagnostics
```

### 4.3 Remote Bridge / Web Client $\leftrightarrow$ Local Workspace Agent (`Claude Code` / `OpenCode` Pattern)

```mermaid
sequenceDiagram
    autonumber
    actor User as Remote / Web Client
    participant Remote as Remote Control / Web Server (CCR / Hono)
    participant Bridge as Local Bridge / Transport (bridgeMain.ts / HybridTransport)
    participant Engine as Local Agent Engine (QueryEngine / SessionPrompt)
    participant Perm as Permission Gate (remotePermissionBridge / Permission)
    participant Tools as Local Workspace Tools (Worktree / Shell / MCP)

    Bridge->>Remote: Authenticate (JWT / workSecret) & register local session
    User->>Remote: Submit prompt from Web / Remote UI
    Remote->>Bridge: Forward prompt (SessionsWebSocket / HTTP POST)
    Bridge->>Engine: Dispatch turn (with FlushGate ordering)
    Engine-->>Bridge: Stream SDKMessage / message.part.delta
    Bridge-->>Remote: Forward SSE / WebSocket stream chunks
    Remote-->>User: Render live streaming output

    opt Tool Requires Approval
        Engine->>Perm: Evaluate tool permission (can_use_tool / ask)
        Perm-->>Bridge: Emit SDKControlPermissionRequest / permission.asked
        Bridge-->>Remote: Forward approval prompt to client
        Remote-->>User: Display approval modal
        User->>Remote: Approve / Deny
        Remote->>Bridge: Send control_response / POST /permission/:id/reply
        Bridge->>Perm: Resolve pending permission check
    end

    Engine->>Tools: Execute tool in local workspace / worktree
    Tools-->>Engine: Return tool output
    Engine-->>Bridge: Emit final SDKResultMessage / session.status (idle)
    Bridge-->>Remote: Sync final state
    Remote-->>User: Display completed result
```
