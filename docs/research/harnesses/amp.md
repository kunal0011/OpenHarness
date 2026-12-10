# Technical Research: Amp (`ampcode.com`)

> [!NOTE]
> **Scope & Open-Source Status:** **Amp** (`ampcode.com`) is a **proprietary** commercial AI coding agent and developer platform built by Sourcegraph (led by Quinn Slack, Thorsten Ball, and team). While its core SaaS platform, cloud thread sync, model routing, and orchestration runner are proprietary, Amp adopts open standards (`AGENTS.md`, `SKILL.md`, Model Context Protocol / `mcp.json`) and publishes developer-facing TypeScript/Python packages (`@ampcode/sdk`, `amp-sdk`, `@ampcode/plugin`, `@ampcode/cli`) and Neovim plugin integrations (`amp.nvim`).

---

## 1. Overview & Details

- **Origin:** Built by **Sourcegraph** (`ampcode.com`) as a successor to chat-based IDE assistants, designed to operate as an autonomous, multi-step coding agent.
- **Runtime & Distribution:**
  - **CLI:** `@ampcode/cli` (formerly `@sourcegraph/amp`), installed via `npm install -g @ampcode/cli` or `curl -fsSL https://ampcode.com/install.sh | bash`.
  - **SDK:** `@ampcode/sdk` (TypeScript/Node.js, formerly `@sourcegraph/amp-sdk`) and `amp-sdk` (Python).
  - **Plugin API:** `@ampcode/plugin` (TypeScript).
  - **Cloud Platform:** Server-synced threads, web composer, activity feed (`ampcode.com/feed`), and remote runners/orbs.
- **Open-Source vs. Proprietary:**
  - **Proprietary:** Core agent orchestration, cloud thread storage/sync, web/mobile UI, remote execution runners ("orbs"), model routing, and enterprise governance.
  - **Open / Extensible Interfaces:** `AGENTS.md` (with `CLAUDE.md` fallback), `SKILL.md` skills, MCP (`mcp.json` / `amp.mcpServers`), Unix-style custom toolboxes (`AMP_TOOLBOX` / `.amp/tools/`), TypeScript plugin hooks (`@ampcode/plugin`), and `amp.nvim`.
- **Core Philosophy:**
  - *"An LLM, a loop, and enough tokens"* ("How to Build an Agent" by Thorsten Ball / Quinn Slack).
  - **Feedback Loops First:** Agents perform best when given end-to-end verification loops (tests, compilers, type checkers, staging/canary logs) rather than restrictive file-access prompts.
  - **Modes Over Models:** Users choose intent/effort modes (`smart`, `rush`, `deep`; plus capability dials `low`, `medium`, `high`, `ultra`) instead of micromanaging raw model IDs.
  - **Detached & Team-First Execution:** Threads are persistent, cloud-synced, shareable team artifacts that can continue running after a laptop closes.

---

## 2. Functional Requirements

### Surfaces
1. **CLI (`amp`):** Interactive terminal TUI and non-interactive/headless runner (`amp --no-tui --share`, `amp tools list`, `amp threads new`, `amp mcp add`).
2. **IDE Integrations:**
   - **VS Code & Cursor:** Dedicated extensions for sidebar chat, inline edits, and linking to active CLI workspaces (`amp --ide`).
   - **Neovim:** `amp.nvim` plugin (plus companion diagnostic script) exposing open buffers, selections, cursor position, and LSP diagnostics to the CLI.
   - **JetBrains:** Legacy `amp --jetbrains` integration (marked deprecated for new workflows).
3. **Web & Mobile (`ampcode.com`):** Web composer, thread viewer (`ampcode.com/threads/<id>`), activity feed (`ampcode.com/feed`), and remote runner selection.
4. **Programmatic SDK & API:** `@ampcode/sdk` / `amp-sdk` (`execute({ prompt, options })`) and External API (`/api/v2`).

### Tools
- **Built-in Tools** (inspectable via `amp tools list`): File read/edit/search, shell execution, `Finder` (local workspace search/indexing), `Painter` (image generation/editing), `Task` (subagent delegation), `Oracle`, `Librarian`, and Sourcegraph code intelligence (`sg_find_references`, commit search).
- **Custom Toolboxes:** Executable Unix-style scripts via `AMP_TOOLBOX` or `.amp/tools/`.

### Sharing & Collaboration
- Every thread has a permanent URL (`ampcode.com/threads/...`) synced server-side across CLI, IDE, and web.
- **Visibility Tiers:** *Private*, *Unlisted* (link + workspace members), *Workspace-shared*, and Enterprise *Group-shared*.
- Team members can view, fork, or reference workspace threads, and share remote runners (`amp --no-tui --share`).

### Permissions
- **Default Trust Model:** Amp does **not** prompt for approval before running built-in tools or shell commands by default, relying on Git and test feedback loops for safety.
- **Guardrails & Overrides:** Supports policy plugins (`tool.call` hooks in `@ampcode/plugin`), legacy `amp.permissions` / `amp.guardedFiles.allowlist` configs, and SDK `dangerouslyAllowAll` options.

---

## 3. Architecture

### Agent Loop & Durable Execution
1. **Context Assembly:** Combines system prompt, `AGENTS.md` / `CLAUDE.md` rules, active mode routing (`smart` / `rush` / `deep`), discovered skill metadata, and thread history.
2. **LLM Reasoning & Tool Loop:** The model emits one or more tool calls (including parallel tool calls). Amp's runtime executes them, captures stdout/stderr/exit codes or file diffs, and feeds observations back into the loop until completion.
3. **Durable Execution:** Long-running threads can execute on remote runners or cloud orbs, surviving local disconnects and supporting remote terminal attachment (`--remote-control-terminal` via `tmux`).

### Thread, State, and Handoff Model
- **Threads:** Server-synced conversation state (prompts, assistant messages, tool calls, file edits) persisted at `ampcode.com/threads/...`.
- **Handoff (Replacing Compaction):** Amp removed lossy `/compact` summary-stacking. Instead, **Handoff** extracts the essential state, goals, and relevant files from a bloated thread to initialize a clean, focused new thread (triggered via editor commands or natural prompts like *"Handoff to implement the plan"*).

### Subagent, Oracle, and Librarian Patterns
- **`Task` Subagents:** Spawned in isolated context windows so heavy search/review output does not pollute the main thread; return concise summaries.
- **The Oracle (`oracle`):** Read-only specialist powered by deep-reasoning frontier models (e.g., OpenAI o-series/o3) for architectural decisions, complex debugging, and code reviews; never edits files directly.
- **The Librarian (`librarian`):** Specialist for researching remote repositories, public GitHub codebases, and external framework documentation.
- **`Finder`:** Specialized local workspace navigation and semantic/structural search.

---

## 4. User Flow (E2E)

```mermaid
sequenceDiagram
    actor User
    participant Surface as "CLI / IDE / Web"
    participant Loop as "Amp Agent Loop"
    participant Tools as "Local/Remote Tools & MCP"
    participant Sub as "Subagent (Task / Oracle / Librarian)"
    participant Cloud as "Amp Cloud Threads"

    User->>Surface: "Submit prompt (mode: smart/rush/deep)"
    Surface->>Cloud: "Sync thread state & load AGENTS.md"
    Surface->>Loop: "Start turn with context & tool schemas"
    loop "Reasoning & Feedback Loop"
        Loop->>Tools: "Execute tool call(s) (read, edit, bash, MCP)"
        Tools-->>Loop: "Return stdout, diffs, test/compiler errors"
        opt "Needs deep review or external research"
            Loop->>Sub: "Delegate via Task / Oracle / Librarian"
            Sub-->>Loop: "Return isolated summary"
        end
    end
    opt "Context window grows large"
        User->>Surface: "Trigger Handoff"
        Surface->>Cloud: "Extract core context into new Thread"
    end
    Loop-->>Surface: "Stream final response & diffs"
    Surface->>Cloud: "Persist thread & update shareable URL"
    Surface-->>User: "Display result"
```

---

## 5. Key Capabilities

- **Tool Calling:** Supports parallel tool execution by frontier models, built-in Sourcegraph code intelligence, Unix-executable custom toolboxes (`AMP_TOOLBOX`), and MCP tools.
- **Race Conditions & Thread Safety:**
  - **Git Worktrees:** Amp runners and web composers spin up isolated Git worktrees/sibling checkouts per thread so concurrent agent threads do not collide on the working tree.
  - **Isolated Subagent Contexts:** Subagents run in separate context windows; read-only specialists (`Oracle`, `Librarian`) cannot mutate files.
- **Subagents & Orchestration:** Built-in `Task` delegation plus specialized `Oracle` (reasoning/review), `Librarian` (external repos/docs), and `Finder` (local search). Programmatic orchestration via `@ampcode/sdk` (`execute()` async iterable yielding `system`, `assistant`, `result` messages).
- **MCP (Model Context Protocol):** Configured locally (`amp.mcpServers`, `amp mcp add` via stdio `command`/`args`/`env`), remotely (HTTP/SSE), or dynamically via skill-bundled `mcp.json`. Enterprise supports MCP Registry allowlists.
- **Skills:** Stored in `.agents/skills/` or user/workspace Amp settings as `SKILL.md` files. Instructions are lazily disclosed only when invoked, keeping base context lean, and can bundle `mcpServers` frontmatter or `mcp.json`.
- **Plugins:** TypeScript modules (`.amp/plugins/*.ts`) using `@ampcode/plugin` (`PluginAPI`). Support lifecycle hooks (`session.start`, `tool.call`, `tool.result`), UI interventions (`ctx.ui.confirm`, `ctx.ui.notify`), personal or workspace-wide distribution, and live reload.
- **Third-Party Connectors & Enterprise:**
  - **Integrations:** GitHub & GitLab (private repo cloning, branch push, signed commits via encrypted SSH keypairs, PR/MR creation, webhook-triggered threads), Linear (bidirectional issue sync), Slack / MS Teams / Google.
  - **Enterprise:** SSO, directory sync, minimal data retention policies, workspace-shared runners, model allowlists, and External API (`/api/v2`).
