# Extensibility: MCP, Agent Skills, Plugins & Hooks, and Third-Party Connectors

> A cross-harness architectural deep dive comparing how **Claude Code**, **OpenCode**, **OpenClaw**, **Pi**, **Oh My Pi (`omp`)**, **Hermes Agent**, **Amp**, and **`fx`** extend core agent loops with external tools, portable procedural knowledge, lifecycle hooks, and authenticated SaaS integrations. Grounded strictly in the surveyed harness analyses and protocol literature.

---

## Executive Summary

Modern AI agent harnesses have converged on a layered extensibility stack that separates **protocol-level tool/data connectivity (MCP)**, **portable procedural knowledge (`SKILL.md`)**, **in-process runtime interception (Plugins & Hooks)**, and **credential-isolated SaaS access (Connectors & Token Vaults)**.

| Harness | MCP Support | Agent Skills (`SKILL.md`) | Plugin & Hook Runtime | Connectors & Auth Model |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** | Full (`stdio`, `sse`, `http`, `ws`, `sdk`, `in-process`, `sse-ide`/`ws-ide`, `claudeai-proxy`); OAuth (`auth.ts`, `xaa.ts`) + URL elicitation (`-32042`) | Multi-scope (`policySettings`, `userSettings`, `projectSettings`, `plugin`, `bundled`, `mcp`); lazy load + inline shell | Marketplace/bundled/`--plugin-dir`; `PreToolUse`, `PostToolUse`, `PermissionDenied`, `Stop`, etc. | `claudeai-proxy`, `--claude-in-chrome-mcp`, CCR bridge, OAuth 2.1 + URL elicitation |
| **OpenCode** | Local (`stdio`) & Remote (Streamable HTTP + legacy SSE fallback); `opencode mcp auth` | Native progressive loading via `skill` tool | `@opencode-ai/plugin` (`tool.execute.before/after`, `permission.ask`, `chat.params`, `experimental.session.compacting`) | OAuth via `opencode mcp auth` / `auth.json`; ACP (`opencode acp`) & IDE extensions |
| **OpenClaw** | Outbound (`stdio`, `streamable-http`, `sse`, `mcporter`) & Inbound (`openclaw mcp serve`) | `SKILL.md` + **ClawHub** (`openclaw skills verify`: `Pass`/`Review`/`Warn`/`Malicious`) | In-process Gateway plugins (`api.on`, e.g., `before_tool_call`), vendor-neutral bundles, `HOOK.md` scripts | Authenticated HTTP webhooks (GitHub, Gmail/PubSub), 20+ channel adapters |
| **Pi** | Deliberately omitted from core (optional community `pi-mcp-extension` via `session_start`) | Bundled in **Pi Packages** (`npm` / `git:`) | Hot-reloadable TS extensions (`pi.on`: `session_start`, `before_agent_start`, `tool_call`, `pi.setActiveTools`) | Delegated to `bash` + CLI tools or user extensions (`pi-mom` Slack bot) |
| **Oh My Pi (`omp`)** | Native (`discoverMCPServers`, `stdio` / HTTP) | `~/.omp/agent/skills` + SDK discovery modules | Inherits Pi `pi.on(...)` hooks + TUI permission dialogs | 60+ LLM providers, Hindsight memory server, VS Code companion, `robomp` GitHub automation |
| **Hermes Agent** | Configured via `mcp_servers` in `~/.hermes/config.yaml` | `agentskills.io` progressive disclosure + autonomous `skill_manage` (`Observe -> Distill -> Reuse -> Refine`) | `register(ctx)` plugins, single-select Context/Memory providers (Honcho, etc.), `pre_tool_call` (fail-closed) / `post_tool_call` | Nous Portal OAuth (`hermes setup --portal`), CDP browser (`browser_exec`), `x_search`, messaging gateway, cron URL monitors |
| **Amp** | Local (`amp.mcpServers` / `amp mcp add`), remote (HTTP/SSE), skill-bundled `mcp.json`, Enterprise allowlists | `.agents/skills/` lazy disclosure; can bundle `mcpServers` / `mcp.json` | `@ampcode/plugin` (`session.start`, `tool.call`, `tool.result`, `ctx.ui.*`, live reload) + `AMP_TOOLBOX` | GitHub/GitLab (signed commits, PRs, webhooks), Linear (bidirectional sync), Slack/Teams/Google, Enterprise SSO & `/api/v2` |
| **`fx`** | Native (`fx mcp` / `/mcp add`), directory-scoped `/trust`, fail-closed `permissions.zig` + safety review | Open standard (`SKILL.md` / `npx skills`) in `.fx/skills`, `~/.fx/skills`, `.claude/skills`, `.agents/skills` | No proprietary plugin runtime; uses **ACP** (`fx acp`), **`libfx`** (Node/WASM), and Skills + MCP | Vercel AI Gateway, OpenAI/Codex & Grok OAuth, host-isolated credentials, MCP services |

---

## 1. Model Context Protocol (MCP)

MCP standardizes the **agent-to-tool/data** boundary using JSON-RPC 2.0, complementing the **Agent Client Protocol (ACP)** (which governs the editor-to-agent boundary in `OpenCode` and `fx`) and **Agent2Agent (A2A)** (agent-to-peer-agent collaboration).

### 1.1 Transports & Topology
* **Standardized Transports (MCP Spec):** **STDIO** for zero-overhead local subprocesses and **Streamable HTTP** (HTTP `POST`/`GET` + SSE) for remote servers, superseding legacy HTTP+SSE.
* **Claude Code (`services/mcp/client.ts`):** Supports the broadest transport matrix—`stdio`, `sse`, `http` (`StreamableHTTPClientTransport`), `ws`, `sdk` (`SdkControlTransport`), `in-process` (`InProcessTransport`), IDE bridges (`sse-ide`, `ws-ide`), and `claudeai-proxy`. Tools are wrapped as `MCPTool` and refreshed between turns via `refreshTools()`. Subagents can also declare additive `mcpServers` in frontmatter (`initializeAgentMcpServers()`).
* **OpenCode (`packages/opencode/src/mcp`):** Distinguishes `type: "local"` (`stdio` commands in `opencode.json`) from `type: "remote"`, attempting **Streamable HTTP** first with clean fallback to legacy **SSE** so HTTP-only endpoints do not fail with `405 Method Not Allowed`.
* **OpenClaw (Bidirectional MCP):** Supports outbound servers under `mcp.servers` (`stdio`, `streamable-http`, `sse`, managed via `openclaw mcp add/set/doctor` and `mcporter` / `config/mcporter.json`), and uniquely acts as an **inbound MCP server** via `openclaw mcp serve`, exposing OpenClaw's messaging channels and skills to external clients like Claude Code or Codex.
* **Amp, Hermes, `fx`, and `omp`:**
  * **Amp:** Configures local `stdio` servers (`amp.mcpServers`, `amp mcp add`), remote HTTP/SSE servers, and dynamic skill-bundled `mcp.json` / `mcpServers` frontmatter.
  * **Hermes:** Declares external servers under `mcp_servers` in `~/.hermes/config.yaml`.
  * **`omp`:** Integrates native `discoverMCPServers` across `stdio` and HTTP transports.
  * **`fx`:** Manages servers natively via `fx mcp` / `/mcp add`.

### 1.2 Discovery, Trust & Permission Gating
Connecting external tool servers introduces prompt-injection and supply-chain risks, prompting explicit trust boundaries:
* **`fx` Directory-Scoped `/trust` & Safety Review:** MCP servers require directory-level `/trust` approval. In default `auto` mode, sensitive MCP calls trigger a **secondary safety review model** checking for *prompt injection* and *machine harm* before `permissions.zig` allows execution. Subagents fail closed and can never escalate MCP privileges beyond their parent session.
* **Claude Code & OpenCode Permission Pipelines:** MCP tools flow through the same rule-based and hook-mediated permission gates as built-in tools (`PreToolUse` / `canUseTool` in Claude Code; `permission.ask` / `tool.execute.before` in OpenCode).
* **Amp Enterprise Allowlists:** Enterprise deployments enforce **MCP Registry allowlists** to restrict which servers workspace threads can attach.

### 1.3 OAuth 2.1 & URL-Mode Elicitation
* **MCP OAuth 2.1 Specification:** Treats remote MCP servers as OAuth 2.1 Resource Servers, combining **Protected Resource Metadata (RFC 9728)**, **Resource Indicators (RFC 8707)** to bind tokens to specific servers, **Dynamic Client Registration (RFC 7591)**, and Authorization Server Metadata.
* **Elicitation (Multi-Round-Trip Requests):** Allows an MCP server to pause mid-execution and request user input:
  * *Form Mode:* Passes a JSON Schema (`requestedSchema`) for structured UI collection.
  * *URL Mode:* Directs the user out-of-band to authorize a third-party OAuth flow directly with the MCP server so third-party tokens never pass through the MCP client.
* **Harness Implementations:**
  * **Claude Code:** Implements OAuth (`services/mcp/auth.ts`, `xaa.ts`) and URL-mode elicitation (`elicitationHandler.ts`, handling `-32042` JSON-RPC errors).
  * **OpenCode:** Provides CLI-driven OAuth discovery and authorization via `opencode mcp auth [name]`.

### 1.4 Why Pi Avoids Built-In MCP
In deliberate contrast to the other seven harnesses, **Pi** omits native MCP support from its core runtime. Mario Zechner excluded MCP to avoid protocol overhead and context-window bloat from large, eagerly injected tool schemas, advocating standard composable CLI tools invoked via `bash` + `read` instead. Users who still want MCP in Pi can opt in via community extensions (such as `pi-mcp-extension` hooking `session_start`), whereas Pi's fork **Oh My Pi (`omp`)** reversed this choice by building native `discoverMCPServers` directly into core.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Harness as "Agent Harness (Claude Code / OpenCode)"
    participant MCP as "Remote MCP Server (Streamable HTTP)"
    participant Auth as "OAuth 2.1 Auth Server (RFC 9728 / 7591)"
    participant ThirdParty as "Third-Party SaaS OAuth"

    Harness->>MCP: "Initialize / POST Streamable HTTP"
    MCP-->>Harness: "401 Unauthorized + Protected Resource Metadata (RFC 9728)"
    Harness->>Auth: "Discover AS Metadata & Dynamic Client Registration (RFC 7591)"
    Harness->>User: "Open browser for OAuth 2.1 + PKCE (Resource Indicator RFC 8707)"
    User->>Auth: "Approve consent"
    Auth-->>Harness: "Scoped Access Token (bound to MCP Resource)"
    Harness->>MCP: "tools/call (Bearer token)"
    alt "Server needs downstream SaaS credentials"
        MCP-->>Harness: "JSON-RPC Error -32042 / URL-Mode Elicitation"
        Harness->>User: "Surface out-of-band authorization URL"
        User->>ThirdParty: "Authorize directly with MCP server"
        ThirdParty-->>MCP: "Store downstream token server-side"
        Harness->>MCP: "Retry tools/call"
    end
    MCP-->>Harness: "Tool result (tokens never exposed to LLM)"
```

---

## 2. Agent Skills (`SKILL.md` / `agentskills.io`)

The **Agent Skills** open standard (`agentskills.io`, donated to the AgenticAI Foundation) packages procedural knowledge as portable directories containing a required `SKILL.md` (YAML frontmatter with `name` [≤64 chars], `description` [≤1024 chars], optional `license`, `compatibility`, `metadata`, and experimental `allowed-tools`, followed by Markdown instructions) plus optional `scripts/`, `references/`, and `assets/`.

### 2.1 Three-Stage Progressive Disclosure
To prevent "context rot" and KV-cache invalidation from stuffing dozens of procedures into the system prompt, compliant harnesses (`Claude Code`, `OpenCode`, `Hermes`, `Amp`, `fx`, `OpenClaw`, `omp`) load skills in three stages:
1. **Discovery:** Startup scans ingest *only* `name` and `description` (~minimal token cost).
2. **Activation:** When a user task matches a skill's `description`, the harness loads the full `SKILL.md` body on demand (e.g., via `SkillTool` in Claude Code or the `skill` tool in OpenCode).
3. **Execution:** The agent reads `references/` or executes bundled `scripts/` only when needed.

### 2.2 Autonomous Skill Creation & Patching (`Hermes`)
While most harnesses treat skills as static, human-authored assets, **Hermes Agent** closes the procedural learning loop via the `skill_manage` tool under `~/.hermes/skills/`:
* **Observe → Distill → Reuse → Refine:** After completing a recurring multi-step workflow (typically 3+ times), Hermes autonomously distills the trajectory into a new `SKILL.md` file, reuses it in future sessions, and patches it when edge cases or errors occur.
* **Safety & Hygiene:** Supports a `write_approval` human-in-the-loop gate to stage autonomous skill mutations for review before committing, paired with an automated background **Curator** that prunes stale or failing skills. External skills can also be installed via `hermes skills install`.

### 2.3 ClawHub & Supply-Chain Verification (`OpenClaw`)
Because skills can instruct agents to run shell commands or bundled scripts, **OpenClaw** pairs its skill ecosystem with **ClawHub**—a community registry backed by CLI verification (`openclaw skills verify`) and explicit audit statuses (`Pass`, `Review`, `Warn`, `Malicious`).

### 2.4 Multi-Source, Plugin-Bundled & MCP-Generating Skills
* **Claude Code (`skills/loadSkillsDir.ts`):** Aggregates skills across six precedence/source layers—`policySettings`, `userSettings` (`~/.claude/skills`), `projectSettings` (`.claude/skills`), `plugin`, `bundled`, and `mcp` (`mcpSkillBuilders.ts`)—deduplicating symlinks via `realpath()` (`getFileIdentity()`). Frontmatter supports `allowed-tools`, `model`, `effort`, `hooks`, and inline shell execution (`executeShellCommandsInPrompt()`).
* **Amp:** Discovers skills in `.agents/skills/` and user/workspace settings; skills can bundle `mcpServers` frontmatter or `mcp.json` so activating a skill dynamically attaches its required MCP servers.
* **`fx` & `omp` & `Pi`:** `fx` auto-discovers skills from `.fx/skills`, `~/.fx/skills`, `.claude/skills`, and `.agents/skills` (plus `npx skills`); `omp` loads from `~/.omp/agent/skills`; `Pi` distributes skills alongside extensions and themes inside **Pi Packages** (`npm` or `git:` URLs).

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Harness as "Agent Harness (Claude Code / Hermes / OpenCode)"
    participant Registry as "Skill Loader (.claude/skills, ~/.hermes/skills, ClawHub)"
    participant LLM as "LLM Context Window"
    participant Manage as "skill_manage & Curator (Hermes)"

    Note over Harness,Registry: "Stage 1: Discovery (Startup)"
    Harness->>Registry: "Scan SKILL.md frontmatter (deduplicate symlinks)"
    Registry-->>Harness: "Return name + description metadata only"
    Harness->>LLM: "Inject compact skill index into system prompt"

    User->>Harness: "Submit task matching skill description"
    Note over Harness,LLM: "Stage 2: Activation (On-Demand)"
    LLM->>Harness: "Invoke Skill tool / select skill"
    Harness->>Registry: "Read full SKILL.md body (+ optional mcp.json)"
    Registry-->>LLM: "Inject procedural instructions into turn context"

    Note over Harness,LLM: "Stage 3: Execution"
    LLM->>Harness: "Read references/ or execute bundled scripts/"

    opt "Hermes Autonomous Learning Loop (3+ recurring workflows)"
        LLM->>Manage: "skill_manage(create / patch SKILL.md)"
        opt "write_approval enabled"
            Manage->>User: "Request approval for skill mutation"
            User-->>Manage: "Approve"
        end
        Manage->>Registry: "Persist updated SKILL.md"
    end
```

---

## 3. Plugins & Lifecycle Hooks

Lifecycle hooks allow plugins and extensions to intercept, mutate, gate, or audit the core agent loop without forking the harness.

| Harness | Plugin Package / Entry | Tool Interception Hooks | Permission, Prompt & Lifecycle Hooks |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `utils/plugins/pluginLoader.ts`, `plugins/builtinPlugins.ts` (`plugin@marketplace`, `--plugin-dir`, `hooks/hooks.json`) | `PreToolUse` (allow, deny, `hookUpdatedInput`, stop), `PostToolUse`, `PostToolUseFailure` | `PermissionRequest`, `PermissionDenied` (auto-mode retry), `SubagentStart`, `Stop` (`stopHookActive`), `StopFailure`, `PreCompact`/`PostCompact` |
| **OpenCode** | `@opencode-ai/plugin` (`.opencode/plugin[s]/`, `~/.config/opencode/plugin/`) | `tool.execute.before` (mutate `output.args` or throw), `tool.execute.after` (enrich `title`/`output`/`metadata`) | `permission.ask` (`allow`/`deny`), `chat.params` (`temperature`, `topP`, etc.), `chat.message`, `experimental.session.compacting` |
| **Pi** | Hot-reloadable TS modules & Pi Packages (`npm` / `git:`) | `tool_call` (mutate `event.input` or block execution) | `session_start`, `before_agent_start` (modify prompt/inject context), `pi.setActiveTools` |
| **`omp`** | Inherits Pi TS extensions + SDK discovery | `tool_call` | `session_start`, `pi.setActiveTools`, TUI permission dialogs, custom slash commands |
| **OpenClaw** | In-process Gateway plugins + vendor-neutral bundles + `HOOK.md` | `api.on("before_tool_call", ...)` | Gateway channel/tool registration, `HOOK.md` event scripts (`command:new`, `agent:bootstrap`) |
| **Hermes** | Python `register(ctx)` plugins | `pre_tool_call` (fail-closed on timeout), `post_tool_call` (name, args, result, duration, status) | Single-select Context Engines & Memory Providers (Honcho, Supermemory, Mem0, Hindsight, etc.) |
| **Amp** | `@ampcode/plugin` (`.amp/plugins/*.ts`, live reload) + `AMP_TOOLBOX` | `tool.call`, `tool.result` | `session.start`, UI interventions (`ctx.ui.confirm`, `ctx.ui.notify`) |
| **`fx`** | No proprietary plugin runtime | N/A (handled by `permissions.zig` + safety review model) | Embeddable via **`libfx`** (Node/WASM) and **ACP** (`fx acp`) |

### Notable Architectural Patterns
* **Fail-Closed vs. Mutation Semantics:** Both **Claude Code** (`PreToolUse`) and **Hermes** (`pre_tool_call`) enforce fail-closed behavior on policy/timeout errors, while **Claude Code**, **OpenCode** (`tool.execute.before`), and **Pi** (`tool_call`) allow hooks to rewrite tool arguments in-flight before execution.
* **Headless & Policy Hardening (`Claude Code`):** Supports `loadAllPluginsCacheOnly()` for headless/SDK/CCR modes and `isRestrictedToPluginOnly()` to lock down execution environments. Plugins bundle `commands/`, `agents/`, `skills/`, `hooks/hooks.json`, and MCP servers as a single unit.
* **Memory & Context Engine Swappability (`Hermes` & `OpenCode`):** Hermes plugins can replace the entire memory/context subsystem via single-select providers (e.g., `hermes-plugin-honcho` running background dialectic reasoning), while OpenCode's `experimental.session.compacting` lets plugins inject persistent context or override summarization prompts.

```mermaid
sequenceDiagram
    autonumber
    participant Loop as "Agent Turn Loop"
    participant Pre as "Pre-Tool Hook (PreToolUse / tool.execute.before / tool_call / pre_tool_call)"
    participant Perm as "Permission Gate (canUseTool / permission.ask / permissions.zig)"
    participant Exec as "Tool Runtime (Built-in / Sandbox / MCP)"
    participant Post as "Post-Tool Hook (PostToolUse / tool.execute.after / post_tool_call)"

    Loop->>Pre: "Dispatch tool_name + input_args"
    alt "Blocked by policy / guardrail / timeout (fail-closed)"
        Pre-->>Loop: "Deny / Throw error (tool never executes)"
    else "Allowed (optionally mutated: hookUpdatedInput / output.args / event.input)"
        Pre-->>Perm: "Pass validated/mutated args"
        Perm->>Perm: "Evaluate allow/ask/deny rules (+ secondary safety review if fx auto)"
        alt "Denied (or PermissionDenied hook declines retry)"
            Perm-->>Loop: "Return permission denial"
        else "Allowed"
            Perm->>Exec: "Execute tool (host / sandbox / MCP)"
            Exec-->>Post: "Return result, duration, status"
            Post->>Post: "Audit log, telemetry, auto-format, or enrich metadata"
            Post-->>Loop: "Yield final tool_result (+ additionalContext)"
        end
    end
```

---

## 4. Third-Party Web Connectors & Auth

Production harnesses separate **inbound authentication** (verifying users/clients calling the harness or MCP server) from **outbound authentication** (acquiring, refreshing, and scoping third-party SaaS tokens on a user's behalf).

### 4.1 OAuth Token Vaults & Outbound Auth
* **Token Vault Pattern (Auth0 Token Vault, Nango):** Externalizes multi-tenant OAuth token storage, rotation, and refresh outside the LLM runtime so agents never handle raw secrets or long-lived bearer keys.
  * **Inbound Auth (e.g., Auth0 Auth for MCP):** Acts as an OAuth 2.1 Authorization Server with Dynamic Client Registration (RFC 7591), metadata discovery, resource-scoped JWTs (RFC 8707), and enterprise audit trails.
  * **Outbound Connectors (e.g., Nango, Auth0 Token Vault):** Pair unified token vaults with code-owned integration syncs and MCP generic routing (PKCE + DCR), complemented by MCP URL-mode elicitation for out-of-band user consent.
* **Host-Side Credential Isolation (`fx`):** `fx` explicitly keeps OAuth tokens (Vercel AI Gateway, OpenAI/Codex OAuth, Grok OAuth) on the host, excluding them from persisted session state and sandboxed child environments.

### 4.2 Webhooks, Gateways & Proactive Triggers
* **OpenClaw Gateway:** Exposes authenticated HTTP ingress/egress webhook endpoints for external triggers (GitHub, Gmail/PubSub, custom automation) alongside 20+ channel adapters (WhatsApp via Baileys, Telegram via grammY, Slack via Bolt Socket Mode, Discord, Signal, iMessage, WebChat), gated by zero-trust `dmPolicy` pairing codes and `allowlist` rules.
* **Hermes Gateway & Cron:** Multiplexes Telegram, Discord, Slack, WhatsApp, Signal, Email, and Microsoft Teams into a shared `AIAgent` runtime, provisioned via Nous Portal OAuth (`hermes setup --portal`) for both LLM and Tool Gateway capabilities (web search, image gen, TTS, CDP browser `browser_exec` + Camofox, `x_search`). Its `cronjob` tool supports deterministic pre-check scripts, URL monitors, and `no_agent: true` flags that only wake the LLM on anomalies.

### 4.3 Enterprise & SaaS Integrations (`Amp`)
* **Deep Developer & Collaboration Connectors:** Amp provides native integrations for **GitHub & GitLab** (private repo cloning, branch push, signed commits via encrypted SSH keypairs, PR/MR creation, webhook-triggered threads), **Linear** (bidirectional issue sync), and **Slack / MS Teams / Google**.
* **Enterprise Governance:** Pairs connectors with SSO, directory sync, minimal data retention policies, workspace-shared remote runners ("orbs"), model allowlists, MCP Registry allowlists, and an External API (`/api/v2`).
