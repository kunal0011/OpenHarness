# OpenClaw (`openclaw/openclaw`) — Technical Architecture & Harness Analysis

## 1. Overview & Repository Details

* **Repository:** `openclaw/openclaw` (GitHub)
* **Language & Runtime:** TypeScript / Node.js (targeting modern Node.js v22+), distributed via npm (`openclaw@latest`) and OS install scripts. Native companion apps in `apps/macos`, `apps/ios`, and `apps/android`.
* **Core Philosophy:** Local-first, self-hosted personal AI assistant and agent harness. State, credentials, memory, and workspace files remain on user-controlled hardware (macOS, Linux, Windows/WSL2), while model providers (Claude, Codex/OpenAI, local models via Ollama, etc.) act as swappable backends.
* **Gateway-Centric Design:** Rather than embedding separate AI loops inside each chat integration, OpenClaw decouples messaging surfaces from agent execution via a single, long-lived **Gateway** daemon per host. The Gateway owns all channel connections, routing, session state, scheduling, and security boundaries, while delegating LLM reasoning and tool execution to an embedded **Pi** agent runtime.

### Source Tree & State Layout
* **`src/gateway/`**: Persistent HTTP/WebSocket control plane, RPC/event bus, pairing/auth, cron scheduler, and lane-aware command queue.
* **`src/channels/`**: Channel adapters normalizing platform-specific events (text, media, reactions, voice) into a uniform internal envelope.
* **`src/agents/`**: Embedded Pi runner (`src/agents/pi-embedded-runner.ts`, `src/agents/embedded-agent-runner/run.ts`), session lifecycle, auth profile rotation, compaction safeguards, and workspace provisioning.
* **`apps/macos`, `apps/ios`, `apps/android`**: Native companion clients and device nodes.
* **Local Configuration & State (`~/.openclaw/`):**
  * `~/.openclaw/openclaw.json`: JSON5 configuration (supports comments and trailing commas), validated against schemas and managed via `openclaw onboard` / CLI.
  * `~/.openclaw/workspace-<agentId>/`: Per-agent workspace containing persona, memory, and skills.
  * `~/.openclaw/agents/<agentId>/agent/`: Agent auth profiles, preferences, and SQLite session/memory store (`openclaw-agent.sqlite`).

---

## 2. Functional Requirements

### Multi-Channel Messaging
OpenClaw meets users across 20+ communication surfaces from a single unified agent brain:
* **Chat Platforms:** WhatsApp, Telegram, Slack, Discord, Signal, iMessage, and more.
* **Built-in Interfaces:** Zero-setup **WebChat** (browser-based), **CLI**, and native **macOS / iOS / Android** companion apps.

### Always-On Daemon
* Designed to run 24/7 as a background OS service managed via **`launchd`** (macOS LaunchAgents) or **`systemd`** (Linux user-level units), provisioned via `openclaw onboard --install-daemon`.

### Proactive Wakeups (Cron & Heartbeat)
* **Cron:** Recurring scheduled jobs declared in `openclaw.json` or automations (e.g., daily briefings, periodic repo checks, background reports) that emit `cron` events on the Gateway bus.
* **Heartbeat (`HEARTBEAT.md`):** Periodic ambient check-ins where the agent reads standing instructions in `HEARTBEAT.md`, respects quiet-hour rules, and decides whether proactive action or user notification is warranted.

### File-First Memory & Workspace
* Avoids opaque external RAG pipelines in favor of transparent, plain-Markdown files inside each agent's workspace:
  * `SOUL.md`: Core personality, tone, and behavioral boundaries (loaded at session start).
  * `AGENTS.md` & `USER.md`: Operating rules and user profile context.
  * `MEMORY.md`: Curated long-term memory (loaded primarily in main/direct sessions to prevent leakage into shared group chats).
  * `memory/YYYY-MM-DD.md`: Daily episodic logs.
* **Hybrid Search (`memory_search`):** Backed locally by SQLite (`better-sqlite3`), combining **FTS5** (BM25 keyword ranking) and **`sqlite-vec`** (semantic vector similarity) over chunked Markdown files.

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Channels["External Channels"]
    WA["WhatsApp (Baileys)"]
    TG["Telegram (grammY)"]
    SL["Slack (Bolt / Socket Mode)"]
    DC["Discord (discord.js)"]
    SG["Signal / iMessage / WebChat"]
  end

  subgraph Gateway["OpenClaw Gateway (127.0.0.1:18789)"]
    HTTP["HTTP & Webhooks"]
    WS["Typed WebSocket Control Plane"]
    Router["Session Router & Bindings"]
    Queue["Lane-Aware FIFO Queue"]
    Cron["Cron & Heartbeat"]
    Store["SQLite Session & Vector Store"]
  end

  subgraph Runtime["Agent Runtime & Execution"]
    Pi["Embedded Pi Agent (pi-coding-agent)"]
    Sandbox["Docker / Podman / SSH Sandbox"]
    Tools["Native Tools, Browser, MCP"]
  end

  subgraph Companions["Clients & Device Nodes"]
    UI["Control UI / CLI / macOS App"]
    Canvas["Canvas (A2UI)"]
    Nodes["Device Nodes (macOS/iOS/Android)"]
  end

  Channels --> Router
  HTTP --> Router
  Cron --> Queue
  Router --> Queue
  Queue --> Pi
  Pi --> Tools
  Pi --> Sandbox
  Pi --> Store
  WS <--> UI
  WS <--> Canvas
  WS <--> Nodes
```

### Control Plane / Gateway
* **Single Persistent Process:** Listens by default on `127.0.0.1:18789` (HTTP + typed WebSocket API).
* **Responsibilities:** Owns channel connections, JSON Schema frame validation, cryptographic pairing, token auth, session persistence, cron scheduling, and the internal event bus (`agent`, `chat`, `presence`, `health`, `cron`).
* **Control-Plane Clients:** CLI, Web Admin Dashboard, and macOS app connect over WebSocket with scoped roles (e.g., `operator.admin`).

### Channel Adapters
Adapters normalize inbound platform events (messages, media, voice notes, reactions) and translate outbound chunked replies back to platform APIs:
* **WhatsApp:** Unofficial linked-device client via **Baileys** (QR code pairing).
* **Telegram:** Official Bot API via **grammY** (long-polling, no public webhook required).
* **Slack:** **Bolt** (JS/TS) with **Socket Mode** (works behind firewalls/VPNs).
* **Discord:** **discord.js** (bot tokens, slash commands, threads).
* **Signal:** Privacy-focused E2EE integration.
* **iMessage:** Native macOS integration via `imsg` (JSON-RPC over stdio) or BlueBubbles server.
* **WebChat:** Built-in browser UI for local interaction and testing.

### Session Routing & Isolation
* Inbound messages are resolved to a deterministic `sessionKey` based on agent bindings and `session.dmScope`:
  * `main` (default): All DMs share `agent:<agentId>:<mainKey>`.
  * `per-peer`: Isolated by sender ID across channels.
  * `per-channel-peer`: Isolated by channel + sender (recommended for multi-user inboxes).
  * `per-account-channel-peer`: Isolated by account + channel + sender.

### Embedded Pi Agent Runtime
* Rather than spawning an external subprocess, OpenClaw embeds **Pi** (`@mariozechner/pi-agent-core` and `@mariozechner/pi-coding-agent`) directly via `createAgentSession` in `src/agents/pi-embedded-runner.ts`.
* OpenClaw owns the resilient attempt loop (`run.ts`)—handling context-overflow compaction safeguards, API key/auth-profile rotation, and retries—and subscribes to Pi's event emitter via `subscribeEmbeddedPiSession()` to stream text deltas, tool calls, and lifecycle events (`start`, `finishing`, `end`, `error`).

### Node / Device Companions
* Companion apps on macOS, iOS, and Android connect to the Gateway over WebSocket with `role: node`.
* Expose hardware capabilities (`camera.*`, `screen.record`, `location.get`, `system.run`), strictly gated by device pairing and local node execution approvals.

### Sandboxing
* High-risk tool execution (shell commands, file writes, code execution) can be isolated inside ephemeral containers configured under `agents.defaults.sandbox`:
  * `mode`: `"off"` (default) | `"non-main"` | `"all"`
  * `backend`: `"docker"` (default) | `"podman"` | `"openshell"` | `"ssh"`
  * `scope`: `"session"` | `"agent"` (default) | `"shared"`
  * `workspaceAccess`: `"none"` (default) | `"ro"` | `"rw"` (with `workspaceRoot: "~/.openclaw/sandboxes"`)

---

## 4. End-to-End User Flow

```mermaid
sequenceDiagram
  autonumber
  participant User as User (Telegram / Slack / CLI)
  participant Adapter as Channel Adapter (grammY / Bolt)
  participant GW as Gateway (Router & Auth)
  participant Queue as Session Lane Queue
  participant Pi as Embedded Pi Runtime
  participant Exec as Tools / Sandbox / Node
  participant Chunker as Stream & Block Chunker

  User->>Adapter: Sends message
  Adapter->>GW: Normalize inbound event
  GW->>GW: Check pairing / allowlist (dmPolicy)
  GW->>GW: Evaluate bindings & dmScope -> sessionKey
  GW->>Queue: Enqueue turn in session:<key> lane
  Queue->>Pi: Acquire session lock & start attempt loop (run.ts)
  Pi->>Pi: Load workspace (SOUL.md, MEMORY.md) & SQLite history
  Pi-->>Chunker: Emit text deltas (subscribeEmbeddedPiSession)
  Pi->>Exec: Invoke tool / MCP / Docker sandbox / Node command
  Exec-->>Pi: Return tool result
  Pi-->>Chunker: Emit final deltas & lifecycle end
  Chunker->>Chunker: Strip thinking tags, split code fences safely, coalesce blocks
  Chunker->>Adapter: Dispatch chunked reply
  Adapter->>User: Deliver formatted message(s)
  Queue->>Queue: Release session lock, process next queued turn
```

---

## 5. Key Capabilities

### Tool Calling, Browser, Canvas & Device Nodes
* **First-Class Typed Tools:** Built-in tool groups (`group:fs`, `group:runtime`, web research, `memory_search`, session tools) replace brittle shell-script hacks.
* **Browser Automation:** Controls a real Chromium instance for DOM interaction, navigation, and screenshots.
* **Canvas (`A2UI`):** Agent-to-UI surface hosted by the Gateway and rendered in client apps (e.g., macOS `WKWebView`), enabling interactive dashboards, widgets, and structured visual outputs beyond plain chat text.
* **Device Nodes:** Remote hardware invocation (`camera.*`, `screen.record`, `location.get`) over the WebSocket node protocol.

### Race Condition Handling & Concurrency Control
OpenClaw prevents session state corruption, transcript races, and API rate-limit collisions via a multi-layered queuing model:
* **Per-Session Lane Serialization:** Every session (`session:<key>`) runs inside a lane-aware FIFO queue with a strict concurrency cap of `1`—only one active turn executes per session at a time, and running turns are never abruptly preempted.
* **Global Lane Caps & Priority:** Sessions map to global lanes (`main`, `subagent`, etc.) bounded by `agents.defaults.maxConcurrent` (e.g., `main` scales dynamically with `max(8, CPU * 4)`). Foreground user turns receive a bounded head start over background tasks (15s over normal work, 30s over cron/heartbeat) to prevent starvation.
* **Queue Modes (`messages.queue.mode`, overridable via `/queue`):**
  * `steer` (default): Injects new input into the active streaming run at model/tool boundaries; falls back to `followup` if not streaming or during compaction.
  * `followup`: Queues the message as a fresh turn after the current run finishes.
  * `collect`: Batches all messages arriving during an active run into a single structured followup (`Queued #1`, `Queued #2`).
  * `steer-backlog` / `interrupt`: Steers while preserving followup, or interrupts.
* **Debounce & Overflow:** Configurable quiet window (`debounceMs`, default 500ms–1000ms), queue capacity cap (`messages.queue.cap`, default 20), and overflow drop strategy (`messages.queue.drop`: `summarize` | `old` | `new`).

### Subagents & Multi-Agent Routing
* **Multi-Agent Bindings:** A single Gateway can host multiple isolated agent brains, each with its own `workspace-<agentId>` and `agentDir`. Inbound routing follows a strict specificity hierarchy:
  `peer > parentPeer > guildId+roles > guildId > teamId > accountId > channel > default`
* **Subagents (`sessions_spawn`):** Spawns asynchronous child sessions (`agent:<agentId>:subagent:<uuid>`), returning `runId` and `childSessionKey` and piping results back upon completion. Supports hierarchical nesting (e.g., `maxSpawnDepth: 2` for orchestrator -> worker patterns) and per-agent model assignment (e.g., frontier model for orchestrator, cheaper/local model for workers).
* **Agent-to-Agent (`sessions_send`):** Delivers messages or payloads between known sessions/agents, gated by tool profiles and `tools.sessions.visibility`.

### Extensibility: Skills, Plugins, MCP & Webhooks
* **Skills (`SKILL.md` & ClawHub):** Markdown instruction bundles teaching the agent how to use tools and APIs. Community skills are published on **ClawHub**, with CLI verification (`openclaw skills verify`) and audit statuses (`Pass`, `Review`, `Warn`, `Malicious`).
* **Native Plugins & Bundles:** In-process Gateway plugins can register tools, channels, and typed lifecycle hooks (`api.on(...)`, such as `before_tool_call`), alongside support for vendor-neutral Agent/Codex/Claude/Cursor plugin bundles and internal `HOOK.md` event scripts (`command:new`, `agent:bootstrap`).
* **Model Context Protocol (MCP):**
  * Outbound MCP servers configured under `mcp.servers` (stdio, `streamable-http`, `sse`) and managed via `openclaw mcp add/set/doctor` (plus `mcporter` CLI / `config/mcporter.json`).
  * Inbound MCP server mode via `openclaw mcp serve`, exposing OpenClaw's channels and skills to external clients like Claude Code or Codex.
* **Webhooks:** Authenticated HTTP ingress/egress endpoints for external triggers (GitHub, Gmail/PubSub, custom automation).

### Security & Permissions
* **Zero-Trust Inbound Access (`dmPolicy`):**
  * `"pairing"` (default): Unknown DM senders are blocked and issued an 8-character pairing code that the owner must approve via CLI or Control UI.
  * `"allowlist"`: Restricts access to explicit `allowFrom` user IDs.
* **Node & Exec Approvals:** Remote node commands (e.g., `system.run`) remain disabled until both cryptographic device pairing and local node exec approvals are granted.
* **Containerized Blast-Radius Isolation:** Docker/Podman/OpenShell sandboxing restricts filesystem (`workspaceAccess: "none"`) and network exposure for untrusted or non-main sessions.
* **Auditing:** Built-in `openclaw security audit` and `openclaw doctor` commands detect policy drift, exposed Gateway tokens, and misconfigurations.
