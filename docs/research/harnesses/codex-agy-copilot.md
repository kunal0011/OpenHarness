# Deep Technical Architecture & E2E Analysis: OpenAI Codex, GitHub Copilot Agent, and Google Antigravity (AGY)

> **Scope & Verification Note:** This report synthesizes verified architectural documentation, protocol specifications, CLI/configuration schemas, and official offline documentation skills for **OpenAI Codex** (`github.com/openai/codex`, CLI, Desktop App, Cloud), **GitHub Copilot Agent** (VS Code Agent Mode, Agent HQ, Coding Agent), and **Google Antigravity (AGY)** (Antigravity 2.0, IDE, CLI, SDK).

---

## Executive Comparison Matrix

| Dimension | OpenAI Codex (`openai/codex`) | GitHub Copilot Agent (VS Code + Cloud) | Google Antigravity (AGY) |
| :--- | :--- | :--- | :--- |
| **Core Runtime Architecture** | Decoupled Rust core (`codex-rs`) + stateful `codex app-server` speaking bidirectional **JSON-RPC 2.0** (`stdio`/Unix socket/WebSocket) | VS Code Extension Host (`ChatEditingSession`) + local Copilot CLI harness (Background) + GitHub Actions containers (Cloud) | Local Connect/gRPC Language Server (`LanguageServerService`) driving AGY 2.0 Electron App, AGY IDE (VS Code fork), `agy` CLI, & Python SDK |
| **Primary Surfaces** | CLI (`codex-tui`), Headless (`codex-exec`), macOS/Windows Desktop App, IDE extensions, Cloud web/mobile | VS Code Chat/Agent Mode, Agent HQ (`Agent Sessions`), Copilot CLI, GitHub.com Issues/PRs | Antigravity 2.0 Desktop App, Antigravity IDE, `agy` CLI, Python SDK (`google-antigravity`) |
| **Approval / Permission Model** | Orthogonal `approval_policy` (`on-request`, `on-failure`, `never`; `untrusted` retired) × `sandbox_mode`; enterprise `requirements.toml` | Granular tool gates (`chat.tools.terminal.autoApprove` regex map, `chat.tools.autoApprove`); human CI approval gate on Cloud PRs | Unified `Deny > Ask > Allow` precedence engine (`action(target)`) with global & project overrides (`always-proceed`, `request-review`, `strict`, `proceed-in-sandbox`) + `PreToolUse` hooks |
| **OS / Execution Sandboxing** | Native kernel sandboxes: **Seatbelt** (`sandbox-exec` `.sbpl`) on macOS, **Landlock + Bubblewrap + seccomp-bpf** on Linux, **AppContainer + Restricted Tokens + Job Objects** on Windows | Local runs on host terminal (allowlist-gated); Background isolates via **Git worktrees**; Cloud runs in **ephemeral GitHub Actions containers** + network firewall | **Terminal Sandbox** (workspace + temp only, network-restricted), **Browser Sandbox** (`uploads/` auto-wipe, `references/`, zero shell), **MCP App unique-origin iframes** (`default-src 'none'` CSP) |
| **Model Selection Strategy** | Model picker + `model_reasoning_effort` (`low`/`medium`/`high`/`xhigh`) in `config.toml` | Multi-vendor Model Picker (OpenAI, Claude, Gemini) + **Auto** dynamic routing (~10% discount) + **BYOK** (Bedrock, xAI, etc.) | Model Picker (Gemini Flash/Pro/Next + partner models + personal keys) + **Two-Model Orchestrator Mode** (Deep Planner + Fast Executor with dynamic escalation) |
| **Checkpoint / Undo & Diffs** | Early `/undo` ("Ghost Commit" `ghost_snapshot`) **un-shipped** due to `.git` bloat/index corruption; relies on Git worktrees & Desktop diff panes | **First-class Chat Checkpoints** (`chat.checkpoints.enabled`): non-Git transactional snapshots (`createSnapshot`/`restoreSnapshot`) reverting files + truncating chat tree + Redo/Fork; per-hunk **Keep/Undo** | Visual diff overlays in IDE, Files Changed aux pane, Artifact feedback loops, and isolated `share`/`branch` workspaces for subagents/swarms |
| **Extensibility & UI** | `config.toml` `[mcp_servers.*]`, `codex mcp add`, `.agents/skills/*/SKILL.md`, `AGENTS.md` | **MCP Registry** (`@mcp`), `.vscode/mcp.json`, `.github/agents/*.agent.md` (with `handoffs`), `.github/copilot-instructions.md` | **Agent Marketplace** (`<plugin-card>`), atomic `plugin.json` bundles (skills/rules/hooks/MCP/agents), **MCP Apps (SEP-1865)** inline/aux-pane/global iframes, **Generative UI** (`<agent-embed>`), **UI Sidecars** (`sidecar://` pills) |
| **Multi-Agent & Isolation** | Desktop parallel threads in **Git worktrees**; `spawn_agent` (`worker`/`explorer`/custom) — historical worktree `cwd` friction (`#23095`) | **Agent HQ** Local/Background (worktree)/Cloud sessions + `/delegate` handoffs + `.agent.md` sequential `handoffs:` pipelines | **`/swarm` shared message board** (`waiting`/`working`/`stopped`/`killed`) with `inherit`/`share`/`branch` workspaces + `invoke_subagent` + Python `run_workflow` + dedicated `browser` subagent |

---

## 1. OpenAI Codex (`openai/codex`: CLI + Desktop App + Cloud)

### 1.1 Architecture: `codex-rs` & the Bidirectional JSON-RPC `app-server`

OpenAI transitioned the Codex harness from its initial TypeScript CLI prototype to a modular **Rust workspace (`codex-rs`)** to achieve fast startup, memory safety, and native OS sandbox integration. Critically, OpenAI decoupled the agent execution loop from client UIs via a long-lived, stateful **`codex app-server`** process.

- **Core `codex-rs` Crates:**
  - `codex-core`: Central runtime engine managing conversation state, context budgets, LLM calls, tool orchestration, approval gating, and sandbox policy enforcement.
  - `app-server` & `app-server-protocol`: Stateful daemon exposing a **bidirectional JSON-RPC 2.0** protocol over newline-delimited JSON (`stdio` / JSONL), local Unix domain sockets, or WebSockets.
  - `codex-tui`: Interactive Terminal User Interface rendering streaming deltas, diffs, and approval prompts.
  - `codex-exec`: Headless/non-interactive runner for CI/CD pipelines and scripts (e.g., `codex exec --full-auto`).
  - OS Sandbox Crates (`linux-sandbox`, `windows-sandbox`, macOS Seatbelt wrapper): Kernel-enforced execution boundaries.
- **Three Protocol Primitives (`Thread` → `Turn` → `Item`):**
  1. **Thread (`thread/start`):** Durable, persistent session container bound to a workspace `cwd`, `sandbox` policy, and `approvalsReviewer`. Supports creation, resumption, and forking so UI clients can disconnect and reconnect without losing agent state.
  2. **Turn (`turn/start`):** One cycle of agent reasoning and tool execution initiated by user input (`input: [{type: "text", text: "..."}]`).
  3. **Item:** Atomic event unit (user message, reasoning block, shell command, file diff, approval request) streaming through explicit lifecycle notifications: `item/started` → `item/delta` → `item/completed`.
- **Bidirectional Server-Initiated Approvals:** Unlike unidirectional REST APIs, `app-server` pauses execution and emits JSON-RPC requests *back* to the client (e.g., `item/commandExecution/requestApproval`), blocking until the CLI, Desktop App, or IDE extension returns an explicit allow/deny decision.

```mermaid
flowchart LR
    subgraph Clients["Client Surfaces"]
        CLI["Codex CLI (codex-tui / codex-exec)"]
        Desktop["Codex Desktop App (Multi-Thread Command Center)"]
        IDE["IDE Extensions (VS Code / JetBrains / Xcode)"]
        SDK["TypeScript / Python SDKs"]
    end

    subgraph Core["codex-rs Stateful Daemon"]
        AppServer["codex app-server (JSON-RPC 2.0 over stdio / UDS / WS)"]
        Engine["codex-core (Thread / Turn / Item Loop)"]
        MCPClient["MCP Client (stdio / HTTP)"]
        Sandbox["OS Kernel Sandbox Enforcer"]
    end

    subgraph Enforcers["Native OS Isolation"]
        Mac["macOS Seatbelt (sandbox-exec .sbpl)"]
        Linux["Linux Landlock + Bubblewrap + seccomp-bpf"]
        Win["Windows AppContainer + Restricted Token + Job Object"]
    end

    CLI <-->|"JSON-RPC 2.0 (JSONL)"| AppServer
    Desktop <-->|"JSON-RPC 2.0"| AppServer
    IDE <-->|"JSON-RPC 2.0"| AppServer
    SDK <-->|"JSON-RPC 2.0"| AppServer

    AppServer <--> Engine
    Engine <--> MCPClient
    Engine --> Sandbox
    Sandbox --> Mac
    Sandbox --> Linux
    Sandbox --> Win
```

### 1.2 Approval Policies, Legacy Modes & Configuration (`config.toml`)

Codex evolved from three coarse early CLI presets (`suggest`, `auto-edit`, `full-auto`) into an orthogonal two-axis security model configured in `~/.codex/config.toml` (global), `.codex/config.toml` (project), and locked down for enterprises via **`requirements.toml`** (which can prohibit overrides such as `danger-full-access`):

- **Legacy / High-Level Modes:**
  - `suggest`: Read-only analysis; proposes patches/commands for explicit user approval.
  - `auto-edit` (Auto Mode): Equivalent to `sandbox_mode = "workspace-write"` + `approval_policy = "on-request"`. Autonomously edits workspace files and runs safe local commands while gating escalations.
  - `--full-auto`: Unattended execution preset (`codex exec --full-auto` runs planning, editing, and testing autonomously inside `workspace-write` bounds; pairing `approval_policy = "never"` with `sandbox_mode = "danger-full-access"` yields unrestricted "YOLO" execution, recommended only inside disposable VMs/containers).
- **Granular `approval_policy` Axis:**
  - `untrusted` *(Retired in mid-2026)*: Previously auto-approved only known-safe read commands and prompted on everything else; setting it in newer releases causes startup failure.
  - `on-failure`: Executes commands inside the OS sandbox first; prompts the human to rerun with elevated privileges only if a sandbox boundary blocks execution.
  - `on-request` *(Default)*: Commands execute sandboxed unless the model explicitly requests privilege escalation (e.g., outbound network or outside-workspace writes).
  - `never`: Suppresses all escalation prompts; the agent must complete work strictly within its current sandbox boundary.

### 1.3 Sandbox Policies & Native OS Enforcement

Codex enforces three `sandbox_mode` tiers down the entire spawned process tree at the OS kernel level:

1. **`read-only`**: Allows filesystem reads within scope; blocks all writes and outbound network sockets.
2. **`workspace-write`**: Permits writes strictly inside the active workspace directory (and temp paths); blocks writes elsewhere and disables outbound network by default (`CODEX_SANDBOX_NETWORK_DISABLED=1`, often paired with sinkhole proxy variables like `*_PROXY=127.0.0.1:9`).
3. **`danger-full-access`**: Disables OS sandbox isolation entirely (full host filesystem and network access).

**Kernel Primitives by Platform:**
- **macOS:** Apple **Seatbelt** invoked via `/usr/bin/sandbox-exec` with generated Sandbox Profile Language (`.sbpl`) deny-by-default rules restricting filesystem paths and sockets.
- **Linux:** **Landlock** (unprivileged kernel filesystem access control), **Bubblewrap** namespace isolation, and **`seccomp-bpf`** system call filters.
- **Windows:** Native Windows sandbox utilizing **AppContainer** boundaries, **restricted process tokens**, and **Job Objects** to constrain child process filesystem writes and network egress.

### 1.4 Model Selector & Reasoning Effort

In `config.toml` (and the CLI/Desktop pickers), developers tune both model selection and inference depth:
```toml
model = "gpt-5"
model_reasoning_effort = "high"   # "low" | "medium" | "high" | "xhigh"
sandbox_mode = "workspace-write"
approval_policy = "on-request"
```
`model_reasoning_effort` directly trades latency and token quota against deep planning/debugging thoroughness.

### 1.5 Worktrees, Cloud Container Tasks & Async Offload

- **Desktop App & Native Git Worktrees:** The Codex Desktop App acts as a multi-threaded command center. To eliminate file-edit race conditions and lockfile collisions when running multiple local agents concurrently, each thread can be backed by its own **Git worktree** linked to the repository—allowing parallel feature builds, local testing, diff review, and independent commits without disrupting the developer's active checkout.
- **Codex Cloud Container Tasks:** Heavy or long-running tasks can be offloaded to OpenAI-managed ephemeral cloud sandboxes (accessible from Desktop, Web, and Mobile). Crucially, Codex Cloud uses a **two-phase network lifecycle**:
  1. *Setup Phase:* User-defined container startup scripts run with internet access to install dependencies (`npm`, `pip`, `apt`, private registries).
  2. *Agent Execution Phase:* Network access is locked down (`CODEX_SANDBOX_NETWORK_DISABLED=1`) unless explicitly permitted by workspace/org admin policy, mitigating prompt-injection data exfiltration while the agent edits code and runs tests.

### 1.6 MCP, Skills, Multi-Agent Subagents & the Undo/Checkpoint Gap

- **MCP & Skills:**
  - MCP servers are configured under `[mcp_servers.<name>]` in `config.toml` or via CLI (`codex mcp add <name> -- <cmd>` for stdio, `--url <https-url>` for remote HTTP).
  - Portable **Agent Skills** (`SKILL.md` + references) live under `.agents/skills/` or `.codex/skills/`, complemented by repository policy files (`AGENTS.md`).
- **Multi-Agent / Subagents (`spawn_agent`):**
  - Coordinators can spawn specialized subagents (built-in `worker`, `explorer`, or project-configured custom roles) to parallelize investigation and implementation.
  - *Known Architectural Friction (`openai/codex#23095`):* Historically, `spawn_agent` lacked an explicit `cwd`/`workspace_path` parameter, forcing coordinators managing Git worktrees to instruct subagents via natural language—occasionally causing workers to apply patches against the root directory instead of their isolated worktree.
- **Checkpoints & the Retired "Ghost Commit" `/undo` Experiment:**
  - Early Codex CLI versions experimented with automatic rollback (`undo` / `ghost_snapshot`) by running background `git add -A` and writing dangling "ghost commit" objects into `.git`.
  - **Why it was un-shipped:** Ghost commits bloated repository packfiles by gigabytes, collided with active user staging indexes, and failed to cleanly reverse untracked shell side effects. OpenAI removed `/undo` from the CLI; developers instead rely on Git worktree isolation, Desktop App diff review/discard panes, or manual Git state management.

---

## 2. GitHub Copilot Agent (VS Code Agent Mode + Coding Agent)

### 2.1 VS Code Agent Window UX ("Agent HQ" & Three Execution Targets)

VS Code evolved from a single sidebar chat into **Agent HQ**—a unified mission control (`Agent Sessions` / `Agents` window, positioned via `chat.agentSessionsViewLocation`) managing concurrent sessions across **three execution targets**:

1. **Local Agents:** Interactive Agent Mode inside the active VS Code window with direct access to open editor buffers, LSP diagnostics, integrated terminal, and local MCP servers.
2. **Background Agents:** Driven locally by the **Copilot CLI harness** running out-of-process (surviving VS Code restarts). Each background session runs in its own isolated **Git worktree** so multiple parallel agents never collide with the developer's active branch.
3. **Cloud Agents (Copilot Coding Agent):** Fully asynchronous GitHub Actions container runs that push to isolated branches and open Draft PRs.

Developers can seamlessly escalate or shift work mid-conversation using **Session Handoffs (`Continue In` / `/delegate`)**—for example, drafting a plan locally and delegating implementation to a Background worktree or Cloud agent without losing thread context.

### 2.2 Checkpoint & Restore Architecture (Transactional Non-Git Journaling)

VS Code's **Chat Checkpoints** (`chat.checkpoints.enabled`, default `true`; `chat.checkpoints.showFileChanges`) solve the exact rollback problem that broke Codex's Git ghost commits by keeping snapshots completely **decoupled from `.git`** at the editor session layer.

- **Core Internals (`ChatEditingSession`):**
  - `ChatEditingSession` (`chatEditingSession.ts`) manages the session working set of `ModifiedFileEntry` records, editor text models, and disk synchronization.
  - Before executing an AI request or tool batch, `ChatEditingSession` captures a **pre-state snapshot** (`createSnapshot`) storing file baselines, hashes, and modification states, indexed against the discrete chat turn (`requestId` in v1 storage schemas; `stopId` / `undoStopId` + `recentSnapshot` in v2+ timeline schemas).
  - Snapshots persist across window reloads via `storeState` and rehydrate via `_initEntries` / `restoreFromSnapshot`.
- **Synchronized File + Conversation Rollback (`Restore Checkpoint`):**
  - Rolling back workspace files without rolling back chat history desynchronizes the LLM's mental model of the codebase. Clicking **Restore Checkpoint** on any prior turn executes a **two-part atomic rollback**:
    1. **Workspace Reversion:** Reads historical snapshots for that `undoStopId` and restores all affected buffers and on-disk files via `restoreSnapshot`.
    2. **Conversation Tree Truncation:** Prunes all subsequent user prompts, assistant turns, and tool calls after that checkpoint node.
  - **Redo & Forking:** VS Code retains forward timeline state so an accidental restore can be reversed via **Redo**, and developers can **Fork** a session from a checkpoint to explore an alternative approach without destroying the original branch.

```mermaid
sequenceDiagram
    actor Dev as Developer
    participant UI as VS Code Chat UI
    participant CES as ChatEditingSession
    participant FS as Editor Buffers & Disk

    Dev->>UI: Send Prompt (Turn N, requestId / undoStopId)
    UI->>CES: Begin Turn N
    CES->>FS: Read baseline content of target files
    CES->>CES: createSnapshot(undoStopId=N) [Non-Git Ledger]
    CES->>FS: Apply multi-file edits (ModifiedFileEntry)
    FS-->>UI: Render inline diff hunks & changed-files pill

    Note over Dev,FS: Developer dislikes Turn N & N+1 edits

    Dev->>UI: Click "Restore Checkpoint" at Turn N-1
    UI->>CES: restoreSnapshot(undoStopId=N-1)
    CES->>FS: Write historical snapshot contents to buffers & disk
    CES-->>UI: Truncate conversation tree after Turn N-1 (Keep Redo stack)
    UI-->>Dev: Synchronized code + chat state restored
```

**Layered Recovery Hierarchy in VS Code:**
1. **Buffer Undo (`Ctrl+Z`):** Micro-level single-file typing undo.
2. **Inline Reject / Undo Pending Edits (`Alt+Delete`):** Discards individual hunks or files while **preserving** the chat conversation.
3. **Restore Checkpoint:** Reverts multi-file working set **and** prunes chat history to an earlier turn (reversible via Redo).
4. **Git Source Control:** Repository-level hard fallback (`git checkout` / `git reset`).

### 2.3 Diff Review, Keep/Undo Hunks & Approval Controls

- **Granular Diff Review:** Multi-file edits appear in the changed-files pill, Changes sidebar, `MultiDiffEditor`, and inline editor diff zones. Developers can **Keep** or **Undo** at the individual **hunk**, **file**, or **all-changes** level, with `chat.editing.revealNextChangeOnResolve` auto-advancing the cursor to the next pending hunk.
- **Auto-Approve Policies:**
  - Terminal execution is gated by **`chat.tools.terminal.autoApprove`** (superseding legacy `github.copilot.chat.agent.terminal.allowList`), configured as a command/regex-to-boolean map:
    ```json
    "chat.tools.terminal.autoApprove": {
      "npm run lint": true,
      "git status": true,
      "/^rm -rf/": false
    }
    ```
  - Global/tool-level gates (`chat.tools.autoApprove`) govern MCP and built-in tool confirmations to balance developer velocity against prompt-injection risk.

### 2.4 Model Picker, Auto Routing & BYOK

- **Multi-Vendor Picker:** Native dropdown supporting OpenAI (GPT/Codex), Anthropic (Claude), and Google (Gemini) models directly inside Copilot Chat and Agent Mode.
- **Auto Model Selection:** Dynamically routes prompts based on task complexity, latency, and service health (often carrying a ~10% usage-cost incentive on paid tiers).
- **BYOK (Bring Your Own Key):** Individuals and enterprise admins can connect custom API keys for Anthropic, OpenAI, Google Gemini, Amazon Bedrock, or xAI under unified enterprise governance.

### 2.5 MCP Registry, `.vscode/mcp.json` & Custom Agents (`.github/agents/*.agent.md`)

- **MCP Integration & Registry:**
  - Workspace servers are declared in **`.vscode/mcp.json`** (using the `servers` root key; global Copilot CLI/portable config uses `~/.copilot/mcp-config.json` with `mcpServers`), supporting local `stdio` and remote HTTP/SSE endpoints.
  - The **MCP Registry** (discoverable via **`@mcp`** in VS Code Extensions/Chat) lets teams browse, audit, and one-click install vetted MCP servers without hand-authoring configs.
- **Custom Agents & Handoffs (`.github/agents/*.agent.md`):**
  - Repository-checked Markdown files with YAML frontmatter define portable AI personas shared across VS Code, Copilot CLI, and GitHub Cloud:
    ```markdown
    ---
    description: Architectural planner that produces step-by-step specs.
    tools: ["read", "search"]
    model: auto
    handoffs:
      - label: Implement Plan
        agent: implementer
    ---
    You are a Principal Architect...
    ```
  - **`handoffs:`** enables structured multi-agent pipelines (e.g., *Planner → Implementer → Security Reviewer*), isolating tool scopes and keeping each agent's context window focused.

### 2.6 Cloud Coding Agent (GitHub Actions Ephemeral Containers & Draft PRs)

When assigned a GitHub Issue (`@copilot`), invoked from the GitHub.com Agents panel, or delegated from VS Code:

1. **Ephemeral Compute:** Spins up an isolated, short-lived container on **GitHub Actions** (capped at ~59 minutes per session).
2. **Custom Environment Setup (`.github/workflows/copilot-setup-steps.yml`):** Teams define pre-install steps (dependencies, compilers, larger or self-hosted runners). If a setup step fails, the agent logs the error in the session view and continues gracefully where possible.
3. **Firewall & MCP:** Outbound network access is restricted by a configurable **Firewall** allowlist (subject to org governance); repository-configured MCP servers are accessible inside the container.
4. **Live Session Logs & Draft PR (`[WIP]`):** Immediately opens a Draft PR on an isolated **`copilot/`** branch, streaming live reasoning, commands, and test output into dedicated **Session Logs** (cleaner than raw Actions logs), committing incrementally with co-authored attribution, running an internal **self-review**, and iterating automatically when humans leave PR review comments.
5. **CI/CD Security Guardrails:** The agent **cannot push to protected/main branches**, **cannot approve or merge its own PRs**, and **GitHub Actions CI/CD workflows will NOT run automatically on agent-pushed commits until a human explicitly approves the workflow run**—mitigating supply-chain and secret-exfiltration attacks via prompt injection.

---

## 3. Google Antigravity (AGY)

### 3.1 Platform Architecture & Unified Surfaces

Google Antigravity centers on a local **Language Server** (`exa.language_server_pb.LanguageServerService` exposed over HTTP Connect/JSON-RPC at `ANTIGRAVITY_LS_ADDRESS`, authenticated with `x-codeium-csrf-token`), which orchestrates agent trajectories, customizations, permissions, MCP servers, and sidecars across four surfaces:

- **Antigravity 2.0 (Electron Desktop App):** Parallel agent orchestration workspace with a **Left Sidebar** (Conversations, Projects, Scheduled Tasks/cron, Skills & Customizations, Settings), **Chat Canvas** (`/` slash commands, `@` mentions for files/conversations/terminals/rules/MCP, media uploads), and an **HTML Auxiliary Side Pane** (Subagents, Background Tasks, Artifacts, Files Changed, Terminals, MCP Apps, UI Sidecars).
- **Antigravity IDE:** Standalone AI-first IDE (VS Code-based) adding three code modalities: **Passive** (Antigravity Tab / Supercomplete / Tab-to-Jump / Tab-to-Import), **Instructive** (`⌘+I` / `Ctrl+I` inline targeted edits), and **Collaborative** (Sidebar Chat/Agent/Planning Mode, inline Code Lenses, visual diff overlays, diagnostic auto-fix).
- **Antigravity CLI (`agy`):** Lightweight terminal TUI configured via `~/.gemini/antigravity-cli/settings.json`.
- **Antigravity Python SDK (`google-antigravity`):** Ships platform wheels bundling the compiled runtime binary; exposes async `Agent(LocalAgentConfig(...))` (read-only by default unless `CapabilitiesConfig()` is granted) with typed streaming of `response.thoughts` and `response.tool_calls`.

### 3.2 Agent Marketplace, Customization Hierarchy & Plugin Bundles

Antigravity discovers customizations in strict precedence order (highest to lowest): **Workspace Hierarchical** (walking up from CWD to `.git` for `.agents/`, `GEMINI.md`, `AGENTS.md`) → **Workspace Declared JSON** (`skills.json`, `plugins.json`) → **Global Discovery** (`~/.gemini/config/`) → **Built-in Customizations** (mounted by name) → **Global Declared JSON**. To conserve context windows, **Skills** (`SKILL.md`) and `model_decision` rules use **progressive disclosure** (only name + description injected until activated) with path-based deduplication.

- **Atomic Plugin Bundles (`~/.gemini/config/plugins/<dir>/`):**
  - Manifest: **`plugin.json`** (JSONC format supporting `name`, `displayName`, `description`, `version`, `logo`, up to 3 `suggestedPrompts`, `author`, `homepage`, `repository`, `disabled`). Unknown top-level keys are silently dropped; `name` shares a global namespace (first-discovered wins on collision).
  - Bundled Components (enabled/disabled as a single atomic unit):
    - `skills/<skill>/SKILL.md`
    - `agents/<agent>.md`
    - `rules/AGENTS.md` (plain Markdown, always-on while plugin is enabled)
    - `mcp_config.json` (Stdio & **Streamable HTTP** only — legacy HTTP+SSE unsupported; expands `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`; namespaces servers as `<plugin>_<server>`)
    - `hooks.json` (strictly at plugin root; synchronous command hooks across 6 lifecycle events: `SessionStart`, `PreToolUse` with `allow`/`deny`/`ask`/`force_ask` + shallow `overwrite`, `PostToolUse` with `overwriteResult`, `PreInvocation`, `PostInvocation`, and `Stop` with `decision: "continue"`; strict protojson camelCase I/O; user/workspace hooks **fail open**, while org-required/sandbox/MCP policy hooks **fail closed**).
- **Agent Marketplace & Safe Lifecycle Controls:**
  - Agents query the catalog via `search_marketplace` and render one-click installation cards inline using:
    ```markdown
    <plugin-card catalog-id="<marketplace-id>"></plugin-card>
    ```
  - Enabling, disabling, or uninstalling is routed through safe UI links `[<name>](customization://<dir>)` keyed strictly on the install directory name `<dir>` (never `plugin.json` `name`). State-mutation RPCs (`JetboxWriteState`, `DeletePlugin`, `InstallCustomization`) are blocked from `run_command` subprocesses to prevent agents from self-escalating permissions or corrupting `~/.gemini/config/config.json` (mode `0600`, whose `plugins.<dir>.enabled` map overrides `plugin.json`).

### 3.3 Rich Interactive UI: MCP Apps, Generative UI & UI Sidecar Plugins

Antigravity uniquely supports **three complementary interactive UI layers** beyond plain Markdown:

1. **MCP Apps (`SEP-1865` / `@modelcontextprotocol/ext-apps` + AGY Extensions):**
   - MCP tools attach `_meta.ui.resourceUri` pointing to a `ui://` self-contained HTML resource (MIME `text/html;profile=mcp-app`, max 10 MiB; trajectory `CallToolResult` capped at 1 MiB—larger datasets fetched via `visibility: ["app"]` app-only tools hidden from the LLM).
   - **Three Rendering Surfaces** via `_meta["com.google.antigravity/ui"].entrypoints`:
     - *Inline in chat:* Auto-resizes from 150px up to 800px.
     - *Auxiliary Side Pane (`aux_pane`):* Accessible from the `+` menu; finished tool calls can auto-open and update the open pane on subsequent calls so the agent actively drives the UI.
     - *Global Sidebar (`global`):* Full-page standalone view (no conversation context, so `message`/`updateModelContext` capabilities are absent).
   - **Isolation & Bridge:** Each view runs in an **isolated iframe on a fresh unique/opaque origin** (ephemeral storage) with deny-by-default CSP (`default-src 'none'`, opt-in origin lists for `resourceDomains`, `connectDomains`, `frameDomains`, `baseUriDomains`). Communicates over JSON-RPC `postMessage`: host pushes `ontoolinput`, `ontoolresult`, `ontoolcancelled`, and live theme tokens (`onhostcontextchanged`); app invokes `callServerTool()` (own server only, max 24 in-flight), `sendMessage()` (owning or new background conversation), `updateModelContext()` (attaches interactive context pills to the user's next prompt), `openLink()`, and AGY's `com.google.antigravity/toggle-aux-pane` (`fileView`).
2. **Generative UI (Inline & Standalone HTML Artifacts):**
   - Agents author self-contained `.html` files in `<appData>/brain/<conv-id>/` using an allowlisted `gstatic` Tailwind CSS script and host-injected semantic CSS tokens (`--background`, `--card`, `--foreground`, `--chart-1..6`, live `themechange` event).
   - Embedded directly in chat via `<agent-embed src="file:///...">` (capped at 450px mobile / 800px desktop) for compact single-purpose visuals, or linked as full-height standalone side-pane artifacts for dashboards.
3. **UI Sidecar Plugins (`ui-plugin-navigation` & `sidecar://` Pills):**
   - Persistent background helper processes managed (launched, monitored, auto-restarted) by Antigravity via `sidecar.json` under `~/.gemini/config/sidecars/<id>/` or plugin `sidecars/`.
   - Sidecars declaring `has_web_ui: true` and `ui_config.views` with `entrypoint: SIDECAR_UI_ENTRYPOINT_AUX_PANE` expose interactive domain panels (e.g., 3D Biomolecular Structure Viewer). Agents surface one-click toggle pills in chat using `[Label](sidecar://<sidecar-id>/<view-path>)`.

```mermaid
flowchart TB
    subgraph LS["Antigravity Language Server (Connect RPC + CSRF)"]
        Exec["Agent Execution Loop & Trajectory"]
        Perm["Permission Engine (Deny > Ask > Allow) + hooks.json"]
        McpHost["MCP Server Manager (Stdio / Streamable HTTP)"]
        SidecarMgr["Sidecar Process Lifecycle Manager"]
    end

    subgraph Canvas["Antigravity 2.0 / IDE UI Surfaces"]
        Chat["Chat Canvas (<plugin-card>, <agent-embed>, sidecar:// pills)"]
        Aux["Auxiliary Side Pane (Artifacts / Files / Terminals / Apps)"]
        Sidebar["Global Sidebar (Full-Page MCP Apps / Scheduled Tasks)"]
    end

    subgraph SandboxUI["Isolated Webview / Iframe Runtime"]
        McpFrame["MCP App Iframe (Unique Origin, default-src 'none', postMessage JSON-RPC)"]
        GenUI["Generative UI Frame (gstatic Tailwind + Host Theme Tokens)"]
        SidecarUI["UI Sidecar Web Panel (AUX_PANE)"]
    end

    Exec <--> Perm
    Exec <--> McpHost
    McpHost -->|"ui:// HTML (<=10 MiB)"| McpFrame
    McpFrame <-->|"callServerTool / sendMessage / updateModelContext"| McpHost
    Exec -->|"HTML Artifact"| GenUI
    SidecarMgr --> SidecarUI

    McpFrame --> Chat
    McpFrame --> Aux
    McpFrame --> Sidebar
    GenUI --> Chat
    GenUI --> Aux
    SidecarUI --> Aux
```

### 3.4 Artifacts (`implementation_plan`, `walkthrough`, `task`)

Structured deliverables stored in `<appDataDir>/brain/<conversation-id>/` with `ArtifactMetadata` (`UserFacing`, `RequestFeedback`, `Summary`):
- **`implementation_plan.md` (`/plan`):** Created in Planning Mode prior to code edits. Setting `RequestFeedback: true` surfaces Google-Docs-style inline commenting and a **Proceed** button so humans approve architecture before execution.
- **`task.md` & Live Checklists (`update_steps`):** Tracks multi-step execution progress cleanly outside raw tool logs.
- **`walkthrough.md`:** Post-implementation verification report summarizing changes alongside embedded **screenshots and recordings** copied into the artifact directory from browser verification runs.

### 3.5 Swarm Multi-Agent Message Board & Workspace Sharing

Beyond single-delegation `invoke_subagent` and programmatic Python `run_workflow` scripts, Antigravity provides **`/swarm`**:
- **Shared Public Message Board:** Coordinator and named workers communicate asynchronously via `@mention` posts. Workers transition cleanly across states (`waiting` asleep at zero cost, `working`, `stopped` revivable on mention, `killed` permanent).
- **Spawning & Execution Patterns:** Supports single named workers, `fork` (branching an existing member's full conversation history), homogeneous `n` copies (`<name>-1..n`), sharded `tasks`, and live `model` switching on `waiting` workers (e.g., on quota exhaustion) without losing conversation state.
- **Workspace Isolation Modes:**
  - `inherit`: Shares the parent workspace (for readers/auditors/verifiers).
  - `share`: Isolated working copy sharing repository storage (Git worktree-style) for concurrent editors.
  - `branch`: Fully isolated repository clone. *(Note: `kill` deletes `share`/`branch` workspaces, so work must be landed first.)*
- **Swarm UI Overview:** Driven by `.system_generated/swarm/plan.json` (goal, worker tasks, outcome-grouped threads) and standardized `Screenshot: <path> | <caption <=10 words>` timeline markers.

### 3.6 Model Selector & Plan/Execute Two-Model Architecture ("Orchestrator" Mode)

In addition to single-model selection (`Settings > Models`: Gemini Flash/Pro/Next, partner models, personal API keys, quota/AI credit overage controls), Antigravity features a **Two-Model Orchestrator Mode**:
- **Planner Model:** A deep-reasoning model (e.g., Gemini Pro/Carbon/Neon or partner models like Claude Opus) performs read-only codebase exploration, architectural design, and checkpoint/progress reviews.
- **Fast Execution Model:** A low-latency, token-efficient model (e.g., Gemini Flash/Hydrogen) executes routine searches, file edits, builds, and test loops.
- **Dynamic Escalation Loop:** When the Fast Executor encounters unexpected failures or architectural roadblocks, control automatically returns to the Planner to diagnose, revise the plan, and re-delegate execution.

### 3.7 Browser Subagent, Browser Sandbox & Unified Security

- **Browser Subagent & Browser Sandbox:**
  - Frontend verification and live web interaction are delegated to a specialized `browser` subagent (defaulting to the fast `flash` model) operating an isolated built-in webview browser.
  - **Strict Sandboxing:** Zero host shell access and no arbitrary filesystem reads. Caller-provided files must be explicitly staged under `<ArtifactDir>/browser_sandbox/`:
    - `uploads/<filename>`: Used solely for `setInputFiles` / `fileChooser.setFiles`, unreadable via `read_file`, and **automatically wiped on cross-domain navigation or turn exit**.
    - `references/<filename>`: Read-only reference files (mockups, diagrams) inspectable by the browser subagent.
  - **Anti-Spoofing Host Verification (`BROWSER_HOST_FACTS`):** Because untrusted web pages can attempt prompt injection, the browser subagent's text reply is treated as untrusted data. The runtime injects a hidden `BROWSER_HOST_FACTS` system message listing host-verified step-end tab origins, blocked auth/payment origins, user-declined domains, and the latest screenshot path—preventing hallucinated or spoofed browsing claims.
- **Unified Permission Engine & Terminal Sandbox:**
  - Evaluates `action(target)` rules under strict **`Deny > Ask > Allow`** precedence with global and per-project overrides for tool execution (`always-proceed`, `request-review`, `strict`, `proceed-in-sandbox`), non-workspace file access, internet access, command allowlist/denylist, and browser domain allowlist.
  - **Terminal Sandbox** restricts command execution to the workspace and temp directories with network access blocked unless approved.

---

## 4. Key Architectural Trade-Offs & Design Takeaways

1. **Client-Server Decoupling:** OpenAI Codex (`codex app-server` JSON-RPC 2.0) and Google Antigravity (`LanguageServerService` Connect RPC) both decouple the agent loop into a reusable local daemon powering CLI, Desktop, IDE, and SDK surfaces—whereas GitHub Copilot ties interactive editing tightly to VS Code's Extension Host (`ChatEditingSession`) while using the Copilot CLI for out-of-process Background agents and GitHub Actions for Cloud.
2. **State Rollback Engineering:** Codex's retired "Ghost Commit" experiment demonstrates the peril of mutating a user's physical `.git` object store for turn-level undo. VS Code's `ChatEditingSession` proves that **non-Git transactional snapshots paired with synchronized conversation-tree truncation** (`Restore Checkpoint` + `Redo` + `Fork`) is the cleanest UX for interactive single-agent editing, whereas **Git worktrees** (adopted by Codex Desktop, Copilot Background Agents, and AGY Swarm `share` workspaces) are the gold standard for concurrent multi-agent isolation.
3. **Sandboxing Philosophy:** Codex prioritizes **local OS kernel enforcement** (Seatbelt / Landlock+Bubblewrap+seccomp / Windows AppContainer) and network-off cloud containers; GitHub Copilot emphasizes **enterprise CI/CD governance** (Actions ephemeral containers, `copilot/` branch isolation, mandatory human approval before CI runs, firewall allowlists); Antigravity layers **multi-boundary defense-in-depth** across Terminal Sandbox, fail-closed policy hooks, `BROWSER_HOST_FACTS` anti-spoofing, and unique-origin `default-src 'none'` MCP App iframes.
4. **Beyond Text Chat (UI & Extensibility):** While all three converged on **MCP** and **`SKILL.md` / `AGENTS.md`** portability, Antigravity pushes furthest beyond Markdown chat via **SEP-1865 MCP Apps**, **Generative UI (`<agent-embed>`)**, **UI Sidecar panels (`sidecar://`)**, and **two-model Plan/Execute orchestration**; GitHub Copilot leads in **native editor diff/checkpoint UX**, **`.github/agents/*.agent.md` handoffs**, and **PR-native Cloud workflows**; and OpenAI Codex leads in **open-source Rust core transparency**, **cross-platform kernel sandboxing**, and **standardized JSON-RPC daemon embedding**.

---

## 5. Sources & References

### OpenAI Codex (`openai/codex`)
- OpenAI Codex GitHub Repository & `codex-rs` Architecture (`app-server`, `app-server-protocol`, `codex-core`, `codex-tui`, `codex-exec`): https://github.com/openai/codex
- OpenAI Codex App Server Bidirectional JSON-RPC Architecture (InfoQ / OpenAI Engineering / DeepWiki): `thread/start`, `turn/start`, `item/*`, `item/commandExecution/requestApproval`
- OpenAI Codex Security, Approval Policies (`untrusted` retirement, `on-failure`, `on-request`, `never`), `requirements.toml`, & OS Sandboxing (Seatbelt `.sbpl`, Linux Landlock/Bubblewrap/seccomp, Windows AppContainer): OpenAI Codex Docs & Security Guides
- OpenAI Codex CLI Undo / Ghost Commit Removal & Multi-Agent Worktree Coordination (`openai/codex#23095`): GitHub Issues & Community Architecture Discussions
- OpenAI Codex Desktop App, Worktrees, MCP (`[mcp_servers]`, `codex mcp add`), `.agents/skills`, & Codex Cloud Network Lockdown (`CODEX_SANDBOX_NETWORK_DISABLED=1`): OpenAI Codex Documentation

### GitHub Copilot Agent (VS Code + Coding Agent)
- VS Code Copilot Chat Checkpoints (`chat.checkpoints.enabled`, `chat.checkpoints.showFileChanges`) & `ChatEditingSession` (`createSnapshot`, `restoreSnapshot`, `undoStopId`, `requestId`): Visual Studio Code Docs & `microsoft/vscode` repository
- VS Code Agent Mode, Diff Review (`Keep`/`Undo` hunks, `chat.editing.revealNextChangeOnResolve`), Auto-Approve (`chat.tools.terminal.autoApprove`, `chat.tools.autoApprove`), Model Picker (Auto & BYOK), & MCP Registry (`.vscode/mcp.json`, `@mcp`): Visual Studio Code & GitHub Docs
- VS Code Agent HQ & Unified Agent Sessions (`chat.agentSessionsViewLocation`, Local / Background Git Worktree / Cloud targets, `Continue In` / `/delegate`): Visual Studio Code Release Notes & Docs
- GitHub Copilot Coding Agent (GitHub Actions ephemeral containers, `.github/workflows/copilot-setup-steps.yml`, Firewall, Session Logs, `copilot/` Draft PRs, mandatory CI approval gate) & Custom Agents (`.github/agents/*.agent.md`, `handoffs:`): GitHub Docs & GitHub Blog

### Google Antigravity (AGY)
- Local Official Skill Docs:
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/antigravity_guide/SKILL.md` (and `references/app.md`, `references/cli.md`, `references/ide.md`, `references/sdk.md`)
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/agy-customizations/SKILL.md` (and `docs/plugins.md`, `docs/hooks.md`, `docs/mcp_servers.md`)
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/mcp-app-development/SKILL.md`
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/plugin/SKILL.md`
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/ui-plugin-navigation/SKILL.md`
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/generative_ui/SKILL.md`
  - `/Users/kunalkumar/.gemini/antigravity/builtin/skills/swarm_pane/SKILL.md`
- Official Live Docs (`antigravity.google`): Planning Mode (`/plan`, `implementation_plan`, `walkthrough`), Two-Model Orchestrator Mode, Browser Subagent & Sandbox, Permissions Engine (`Deny > Ask > Allow`), Terminal Sandbox, Sidecars.
