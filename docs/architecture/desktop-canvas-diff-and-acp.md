# Desktop App, Plugin Canvases, Interactive Diffs, and ACP/LSP IDE Integration

> **Status:** Architecture Specification
> **Related Docs:** [Remote Container Workspaces & Multiplayer Orchestration](./remote-containers-and-multiplayer.md) · [Codex, Antigravity & Copilot Deep Dive](../research/harnesses/codex-agy-copilot.md)

This document defines the client-side architecture for the Harness Desktop companion, its 3-tier interactive canvas system, high-performance code review and editing surfaces, and the upgraded Agent Client Protocol (ACP) and Language Server Protocol (LSP) bridge for IDE parity.

---

## 1. Desktop App Architecture: Three-Layer Electron Workbench + Decoupled Daemon

### 1.1 Why Flagship AI Coding Workbenches Converge on Electron

OpenAI Codex Desktop, Google Antigravity 2.0, GitHub Copilot / VS Code Agent HQ, Cursor, Claude Desktop, and OpenCode Desktop (which explicitly migrated *from* Tauri v2 *to* Electron) all converge on the same **three-layer Electron architecture**:

| Layer | Responsibility in Harness Desktop | Reference Pattern |
| :--- | :--- | :--- |
| **Layer 1: Electron Main + Preload** | Native macOS `hiddenInset` window chrome & menus, OS folder picker, `harness://` deep-link confirmation, `DaemonSupervisor` with automatic free-port probing & 32-byte random bearer token | `electron/main.ts` + `electron/preload.ts` (`contextIsolation: true, sandbox: true`) |
| **Layer 2: Supervised Bun Daemon (`GatewayServer`)** | Workspace-confined FS & Git APIs (`/api/fs/*`, `/api/git/*`), Cron Automations (`/api/cron`), Skills/MCP discovery, `AgentEngine`, ShadowGit checkpoints, and native `Bun.Terminal` interactive PTY over `/ws/pty` | Decoupled like Codex App-Server & OpenCode `opencode serve` |
| **Layer 3: Chromium Workbench Renderer** | Resizable `allotment` split panes, offline-bundled **Monaco Editor**, interactive **`xterm.js` PTY**, `react-markdown` + tool-call/thinking cards, **`cmdk` Command Palette (`⌘K`)**, `@pierre/diffs` review, and SEP-1865 MCP Canvas iframes | 100% identical Chromium rendering across macOS, Windows, and Linux |

**Note on `apps/web` vs. `apps/desktop`:** `apps/web` is strictly the public binary launch & download portal (`Harness-${os}-${arch}` desktop installers and CLI binaries); all local/cloud IDE & Mission Control workflows live inside `apps/desktop`.

### 1.2 Local Bun Daemon Supervision & Remote Cloud Space Attachment

Following the decoupled client-server pattern proven by `codex app-server`, OpenCode (`opencode serve`), and Antigravity, the Electron renderer **never** touches host files, SQLite, or secrets directly:

1. **Local Daemon Discovery & Supervision:**
   - On launch, `DaemonSupervisor` probes `127.0.0.1:18789..18813` (falling back to an ephemeral port) so pre-existing local services are never collided with, then spawns the bundled `harness-daemon` sidecar (or `bun packages/cli/src/index.ts` in dev) with `--token <32-byte-random-hex>`.
   - The local Bun daemon owns SQLite persistence, local Git worktrees & ShadowGit checkpoints, `EventBus`, `LaneScheduler`, `/ws/pty` interactive shell processes, local MCP servers, and OS sandbox execution.
2. **Seamless Remote Cloud Space Attachment:**
   - Switching to a remote [Cloud Space](./remote-containers-and-multiplayer.md) swaps only `DaemonClient`'s transport target (`http://127.0.0.1:<port>` → `https://...` / `wss://spaces.harness.dev/...`).
   - All turns, tool approvals, diff hunks, PTY streams, and MCP App bridges remain transport-agnostic.

### 1.3 Agent HQ Multi-Session Sidebar & Multi-Surface Parity

Inspired by GitHub Copilot's **Agent HQ** (`Agent Sessions`), OpenAI Codex Desktop's parallel worktree threads, and Antigravity 2.0's Mission Control layout, the Workbench Activity Bar & Sidebar organize all work cleanly:

| Session Target | Execution Backing | Isolation & Lifecycle | Primary Use Case |
| :--- | :--- | :--- | :--- |
| **Local** | Local Bun daemon in active checkout | Direct workspace access + OS sandbox (`Seatbelt` / `bwrap` / AppContainer) | Interactive pair coding, quick fixes, live Monaco buffer sync |
| **Worktree (Background)** | Local Bun daemon in linked `git worktree` | Isolated branch & working tree; survives Desktop restart | Concurrent multi-agent tasks without lockfile or index collisions |
| **Cloud Space** | Remote Room Actor + Firecracker/gVisor microVM | Hardware-isolated sandbox, persistent Space Brain, multiplayer collaborators | Long-running builds, untrusted code/PRs, team-shared sessions |

- **Mid-Session Handoffs (`/delegate` & Teleport):** Any session can be handed off across targets—e.g., drafting an implementation plan in a `Local` session, delegating execution to a `Worktree` subagent, or teleporting WIP state via Git bundle (`HEAD` + stash ref) into a `Cloud Space`.
- **Cross-Surface Session Parity (Desktop, CLI, IDE, Telegram):** Because the authoritative session state (`Thread -> Turn -> Item` + `EventBus`) resides in the Bun daemon (local) or Room Actor (cloud), users can start a prompt in [CLI](../research/categories/multi-channel-and-user-flows.md), approve a multi-file diff in Desktop or IDE, and receive coalesced progress cards or tap inline approval buttons in Telegram with zero state drift.

```mermaid
flowchart TB
    subgraph Surfaces["Multi-Surface Clients"]
        Desktop["Electron Workbench (Monaco + xterm.js + Agent HQ)"]
        CLI["Harness CLI / TUI"]
        IDE["IDE Extensions (ACP + LSP + openDiff)"]
        TG["Telegram / Chat Adapter (Coalescer)"]
    end

    subgraph LocalNode["Local Machine (Bun Harness Daemon)"]
        Supervisor["Electron DaemonSupervisor (Main Process + Preload IPC)"]
        Daemon["Bun Daemon (127.0.0.1 HTTP/SSE/WS/PTY + Bearer Token)"]
        Core["Agent Engine + EventBus + LaneScheduler + SQLite"]
        Worktrees["Git Worktrees & ShadowGit Checkpoints"]
        LocalMCP["Local MCP Servers & Sidecars"]
    end

    subgraph RemoteCloud["Remote Cloud Spaces"]
        RoomActor["Room Actor (Firestore/SQLite + Yjs)"]
        MicroVM["gVisor Container Sandbox + harness-envd"]
    end

    Supervisor -->|"Spawns & Monitors"| Daemon
    Desktop <-->|"Local HTTP/SSE/WSS + /ws/pty"| Daemon
    CLI <-->|"UDS / WSS"| Daemon
    IDE <-->|"ACP stdio + IDE Lockfile RPC"| Daemon
    Daemon <--> Core
    Core <--> Worktrees
    Core <--> LocalMCP

    Desktop <-->|"Remote WSS"| RoomActor
    TG <-->|"Throttled Webhook / Bot"| RoomActor
    CLI <-->|"Remote WSS"| RoomActor
    RoomActor <-->|"Multiplexed Tunnel"| MicroVM
```

---

## 2. Plugin Canvases & 3-Tier Interactive UI Stack

To move beyond flat Markdown transcripts without sacrificing security, the Desktop and Web clients implement a **3-tier interactive UI stack**:

### Tier 1: MCP Apps (`SEP-1865` / `@modelcontextprotocol/ext-apps`)

Third-party MCP servers ship rich interactive views alongside tool definitions:

- **Resource Declaration & Payload Sizing:** Tools declare `_meta.ui.resourceUri` (`ui://server/view-name`, MIME `text/html;profile=mcp-app`, max **10 MiB**). Trajectory `CallToolResult` payloads are capped at **1 MiB**; apps needing large datasets invoke `visibility: ["app"]` tools hidden from the LLM context window.
- **Three Entrypoints (`_meta["harness/ui"].entrypoints`):**
  - `inline`: Embedded directly in the chat stream (auto-resizing from 150px to 800px).
  - `aux_pane`: Docked in the Auxiliary Side Pane; subsequent tool calls can auto-open and push incremental state updates to the active canvas.
  - `global`: Full-page sidebar view without a bound conversation (conversation-scoped `ui/message` and `updateModelContext` methods are disabled).
- **Zero-Trust Sandbox Isolation:** Each MCP App mounts in a dedicated `<iframe>` on a **unique/opaque origin** (`sandbox="allow-scripts"`—never `allow-same-origin` with the host), blocking cookies, `localStorage`, host DOM, and Tauri native IPC. Enforces deny-by-default CSP (`default-src 'none'`, explicit opt-in lists for `resourceDomains`, `connectDomains`, `frameDomains`, `baseUriDomains`).
- **`AppBridge` JSON-RPC 2.0 over `window.postMessage`:**
  - *Host → Guest:* `initialize`, `ui/notifications/tool-input` (plus streaming `tool-input-partial`), `ui/notifications/tool-result`, `ui/notifications/tool-cancelled`, and `ui/notifications/host-context-changed` (theme, viewport, locale).
  - *Guest → Host (Mediated):* `ui/notifications/size-changed`, `ui/open-link` (validated URL prompt), `ui/message` (inject user turn), `ui/update-model-context` (attach interactive context chips to next prompt), and `tools/call` (**intercepted by the Host** to enforce RBAC, server-scope isolation, max 24 in-flight calls, and human confirmation before execution).
- **Lifecycle Optimization:** Iframes mount lazily via intersection observer and dehydrate to lightweight static snapshots when scrolled off-screen.

### Tier 2: Sidecar Aux Pane Plugins (`sidecar://` Pills)

For heavy domain tools (e.g., 3D structure viewers, local profilers, live database studios) requiring persistent background helper processes:

- Configured via `sidecar.json` inside plugin bundles (`has_web_ui: true`, `ui_config.views` targeting `AUX_PANE`), managed and auto-restarted by the daemon's sidecar lifecycle supervisor.
- Agents surface one-click side-pane triggers directly in chat using `[Open Inspector](sidecar://<sidecar-id>/<view-path>)` pills.

### Tier 3: Generative UI (`<agent-embed>`)

For bespoke, single-turn visualizations, interactive walkthroughs, and charts authored on the fly by the agent:

- Agents write self-contained HTML artifacts inside the session artifact directory using allowlisted styling primitives and host-injected semantic CSS custom properties (`--background`, `--card`, `--foreground`, `--chart-1..6`, plus live `themechange` events).
- Rendered inline via `<agent-embed src="...">` (height-capped at 450px mobile / 800px desktop) or promoted to full-height Aux Pane tabs.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Agent as Bun Daemon / Agent Engine
    participant Host as Desktop Host (AppBridge + Policy Gate)
    participant Iframe as Sandboxed MCP App Iframe (ui://)
    participant MCP as MCP Server

    Agent->>MCP: tools/call (with _meta.ui.resourceUri)
    MCP-->>Agent: CallToolResult (<=1 MiB)
    Agent->>Host: Emit tool result + ui://server/view
    Host->>MCP: Fetch ui:// HTML resource (<=10 MiB)
    Host->>Iframe: Mount sandbox="allow-scripts" (unique origin, CSP default-src 'none')
    Host->>Iframe: postMessage: initialize + host-context (theme/viewport)
    Host->>Iframe: postMessage: ui/notifications/tool-input & tool-result
    Iframe-->>Host: postMessage: ui/notifications/size-changed (height px)

    User->>Iframe: Clicks interactive filter / action button
    Iframe->>Host: postMessage JSON-RPC: tools/call (app-only tool)
    Host->>Host: Verify same-server scope, RBAC & approval policy
    Host->>MCP: Forward tools/call
    MCP-->>Host: Dataset response
    Host-->>Iframe: JSON-RPC result (bypasses LLM context if visibility=["app"])
```

---

## 3. Interactive Diff View, Checkpoints, and Editor Surface

### 3.1 `@pierre/diffs` + Monaco Editor Architecture

The Desktop App separates **high-throughput code review** from **full interactive file editing**:

| Surface | Engine | Rendering & Performance Mechanics | Interactive Capabilities |
| :--- | :--- | :--- | :--- |
| **Multi-File Diff & Review** | **`@pierre/diffs`** | **Shiki** syntax highlighting (JS regex or WASM) inside a **Web Worker pool**; **Shadow DOM** style isolation; piece-table **treap** buffer + row virtualization | Split/unified toggle, zero main-thread jank on 10k+ line diffs, **inline annotation slots** for per-hunk `Keep`/`Undo` and multiplayer comments |
| **Full File Editing** | **Monaco Editor** | Lazy-loaded VS Code editor core bound to workspace files & Yjs CRDT text models | LSP diagnostics, hover, go-to-definition, code folding, multi-cursor manual editing |
| **Chat Code Blocks** | **Shiki (Standalone)** | Static TextMate grammar highlighting matching Desktop theme tokens | Fast lightweight rendering inside message bubbles |

### 3.2 Non-Git Transactional Checkpoints & Per-Hunk Keep/Undo

Codex CLI's early "Ghost Commit" (`/undo`) experiment demonstrated that writing automatic `git add -A` snapshots into `.git` bloats packfiles and corrupts user staging indexes. Instead, Harness adopts the **decoupled transactional snapshot** model proven by VS Code's `ChatEditingSession` and Claude Code's `fileHistory`:

1. **Turn-Boundary & Pre-Edit Snapshots:** Before mutating a file (`edit`, `write`, `bash`), the daemon copies the baseline file to `~/.harness/file-history/<sessionId>/<sha256(path)>@v<N>` (recording `null` for newly created files) indexed by `turnId` / `undoStopId`.
2. **Per-Hunk `Keep` / `Undo`:** Inside `@pierre/diffs`, each hunk header renders `Keep` and `Undo` actions. Rejecting a hunk patches only that byte range back to its pre-turn baseline without discarding the rest of the file or truncating chat history, and auto-advances focus to the next pending hunk.
3. **Atomic Turn Rewind (`Restore Checkpoint`):** Restoring to an earlier turn executes a two-part atomic rollback—reverting affected files to their `undoStopId` snapshot (deleting files created after that turn) **and** truncating the conversation tree after that turn (preserving a Redo stack and Fork-from-checkpoint capability).

### 3.3 `useDiffInIDE` & Lockfile Discovery Across VS Code / JetBrains

When the user prefers reviewing agent edits inside their primary IDE rather than the Desktop App, the daemon discovers and binds to the active IDE via lockfiles:

- **Lockfile Registry (`~/.harness/ide/<port>.lock`):** IDE extensions (VS Code, Cursor, Windsurf, JetBrains) write a `0600` JSON lockfile containing `{ workspaceFolders, pid, ideName, transport: "ws" | "sse", runningInWindows, authToken }`.
- **Safe Binding (`detectIDEs`):** On connect, the daemon prunes stale lockfiles using PID liveness checks + TCP loopback probes, walks the process ancestor chain (`makeAncestorPidLookup`) to bind preferentially to the enclosing IDE terminal, and translates Windows↔WSL paths when needed.
- **IDE Diff RPC (`useDiffInIDE`):** Proposed edits call IDE MCP RPC `openDiff` (opening a native side-by-side diff tab in VS Code/JetBrains where the developer can inspect, edit, accept, or reject), and automatically invoke `close_tab` once resolved.

---

## 4. ACP & LSP IDE Integration Upgrades

Currently, [`packages/channels/src/acp/acp-adapter.ts`](../../packages/channels/src/acp/acp-adapter.ts) (`AcpAdapter`) implements core ACP stdio JSON-RPC 2.0 methods (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`) and forwards `EventBus` events (`text.delta`, `thinking.delta`, `tool.call_started`, `tool.call_completed`) as `session/update` notifications, while [`packages/channels/src/acp/lsp-client.ts`](../../packages/channels/src/acp/lsp-client.ts) (`LspClient`) manages `Content-Length`-framed LSP stdio communication (`initialize`, `didOpen`, `didChange`, `didClose`, `textDocument/publishDiagnostics`).

To achieve first-class IDE parity across Zed, JetBrains, Neovim, and VS Code, four targeted upgrades are required:

### 4.1 Multi-Turn Diff Previews (`session/update` + Staging Protocol)

- **Shadow Staging & Diff Notifications:** Extend `AcpAdapter.forwardEventAsSessionUpdate` to subscribe to daemon file-mutation and shadow-worktree events (`file.diff_proposed`, `file.hunk_resolved`), emitting structured `session/update` notifications (`sessionUpdate: "diff_preview"`) carrying `{ uri, baseRevision, turnId, unifiedPatch, hunks[] }`.
- **IDE-Delegated Review:** Add bidirectional JSON-RPC client methods (`diff/open`, `diff/resolve`, `diff/close`) so ACP clients supporting native diff panes (or IDE extensions discovered via `~/.harness/ide/<port>.lock`) render multi-turn pending diffs inline and return per-hunk `keep` / `undo` decisions back into `LaneScheduler`.

### 4.2 Checkpoint Notifications & Rewind Methods

- **Protocol Extensions:** Advertise `checkpointCapabilities: { turnSnapshots: true, perHunkReview: true }` in `initialize` `agentCapabilities`.
- **Lifecycle Notifications:** Emit `session/update` with `sessionUpdate: "checkpoint_created"` (`{ sessionId, turnId, undoStopId, modifiedFiles[] }`) at every turn boundary.
- **Rewind RPC:** Add `session/rewind` (`{ sessionId, undoStopId, scope: "both" | "code" | "conversation" }`) to `AcpAdapter.handleMethod`, bridging directly to the daemon's non-Git snapshot engine and emitting `session/update` (`checkpoint_restored`) so IDE timelines stay synchronized.

### 4.3 Deep IDE Workspace & LSP Sync

- **Incremental `didChange` & `didSave`:** Upgrade `LspClient.didChange` to support incremental `TextDocumentContentChangeEvent` ranges (`syncKind: 2`) alongside full-text sync, and add `didSave(uri, text?)` plus `workspace/didChangeWatchedFiles` forwarding whenever tools mutate disk files.
- **Turn-Scoped Diagnostics Feedback:** Wire `AcpAdapter`'s optional `lspClient` into `handleSessionPrompt` so every file edited during a turn automatically triggers `didOpen`/`didChange` and attaches post-edit `LspClient.getDiagnostics(uri)` deltas into the tool observation loop—allowing the agent to self-heal type errors before ending the turn.
- **Bidirectional IDE Channel (`file_updated` / `diagnostics_changed`):** When an IDE host acts as the LSP owner (rather than spawning a duplicate language server), bridge IDE buffer state into `LspClient` over the IDE WebSocket/ACP channel so the agent reads unsaved dirty buffers and shares real-time workspace diagnostics without conflicting server processes.

```mermaid
sequenceDiagram
    autonumber
    participant IDE as IDE Host (VS Code / JetBrains / Zed)
    participant Lock as IDE Lockfile RPC (~/.harness/ide)
    participant ACP as AcpAdapter (packages/channels/src/acp)
    participant Engine as Bun Daemon (EventBus + FileHistory)
    participant LSP as LspClient (Content-Length stdio)

    IDE->>ACP: initialize (advertises checkpoint & diff capabilities)
    IDE->>ACP: session/prompt (Turn N + open buffer context)
    ACP->>Engine: createSnapshot(undoStopId=N)
    Engine-->>ACP: EventBus: checkpoint_created (undoStopId=N)
    ACP-->>IDE: session/update (checkpoint_created)

    Engine->>Engine: Agent proposes edit to src/auth.ts
    Engine-->>ACP: EventBus: file.diff_proposed (hunks[])
    ACP-->>IDE: session/update (diff_preview)
    ACP->>Lock: callIdeRpc("openDiff", src/auth.ts, hunks[])
    Lock-->>IDE: Render native side-by-side diff tab

    Engine->>LSP: textDocument/didChange (src/auth.ts)
    LSP-->>Engine: textDocument/publishDiagnostics (0 errors)

    IDE->>Lock: User clicks "Keep Hunk" / "Accept"
    Lock-->>ACP: diff/resolve (accepted)
    ACP->>Lock: callIdeRpc("close_tab")

    opt User triggers /rewind
        IDE->>ACP: session/rewind (undoStopId=N-1, scope="both")
        ACP->>Engine: restoreSnapshot(N-1) + truncate turn tree
        ACP-->>IDE: session/update (checkpoint_restored)
    end
