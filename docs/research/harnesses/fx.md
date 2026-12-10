# Technical Research: `fx` (`vercel-labs/fx`)

> [!NOTE]
> **Identification & Open-Source Status:** In the context of AI agent harnesses and coding agents, **`fx`** is **`vercel-labs/fx`** ([github.com/vercel-labs/fx](https://github.com/vercel-labs/fx), [fx.sh](https://fx.sh/))—an **open-source (Apache-2.0)**, minimal, native coding agent harness and CLI written in **Zig** by **Vercel Labs**. It is also exposed as an embeddable library (`libfx`) and as an adapter for the Vercel AI SDK (`@ai-sdk/harness-fx`).

---

## 1. Overview & Details

- **Origin:** Built by **Vercel Labs** (`vercel-labs/fx`, `fx.sh`) as a lightweight, model-agnostic alternative to heavy full-screen AI IDEs and Node/Python agent runtimes.
- **Runtime & Footprint:**
  - Written in **Zig**, compiled to a single dependency-free native binary (~7.6–8 MiB) with near-instant cold start (~10 microseconds).
  - **`libfx`:** Embeddable engine distributed via npm as a native Node.js addon and a **WebAssembly (WASM)** build (using JavaScript Promise Integration / JSPI for browser/serverless execution).
  - **`@ai-sdk/harness-fx`:** Official Vercel AI SDK harness adapter (`HarnessAgent`) for running `fx` inside sandboxes (e.g., `@ai-sdk/sandbox-vercel`) and streaming standard AI SDK UI messages.
- **Open-Source Status:** Fully open-source under the **Apache-2.0** license.
- **Core Philosophy:**
  - **Unix Utility First:** Prints directly into normal terminal scrollback instead of taking over the full screen with a heavy TUI, making it native to `tmux`, shell pipes, and CI/CD.
  - **Embeddable & Sandbox-Ready:** Small binary and `libfx` WASM/native bindings make it ideal for ephemeral sandboxes, serverless functions, and programmatic harnesses.
  - **Model Agnostic:** Works with Vercel AI Gateway, OAuth sign-ins (e.g., ChatGPT/Codex, Grok subscriptions), and OpenAI-compatible endpoints (Ollama, OpenRouter).

---

## 2. Functional Requirements

### Surfaces
1. **Interactive CLI (`fx`):** Scrollback-native terminal agent with session commands (`fx sessions`, `fx sessions --live`, `fx -r` resume, `fx -c` continue, `fx session fork`, `/trace`, `/permissions remember`, `/trust`, `/mcp add`).
2. **Scriptable CLI (`fx ask`):** Headless single-shot or CI execution (`fx ask --json`, `fx ask --stream-events` emitting JSONL events, `--resume`).
3. **Editor Protocol (`fx acp`):** Runs as an **Agent Client Protocol (ACP)** server over `stdio`, allowing compliant editors/clients to drive `fx` without proprietary extensions.
4. **Programmatic Library (`libfx` & `@ai-sdk/harness-fx`):** Embeds the identical agent loop in Node.js, browsers (WASM/JSPI), or AI SDK `HarnessAgent` pipelines.

### Tools
- **Built-in ("Batteries Included"):**
  - File discovery, reading, and editing.
  - Login-shell command execution (inherits user `$PATH`, aliases, and env vars; injects `AI_AGENT=fx` into child processes).
  - Web search and URL fetching/reading.
  - Byte-range tool result handles (`read_tool_result`) to keep large outputs out of the main context window.
  - Subagent delegation.
- **External Tools:** Model Context Protocol (MCP) servers and custom tools injected via `libfx`.

### Sharing & State
- **Local Persistence:** Sessions are stored locally (SQLite + structured directories under `~/.fx/sessions/`), with usage/trace logs in JSONL (`~/.fx/usage.jsonl`, `fx ask --stream-events`, `/trace`).
- **Durable `libfx` Sessions:** Designed to survive process crashes, redeploys, or function timeouts; sessions can be resumed (`--resume`, `-r`, `-c`) or forked (`fx session fork`).

### Permissions
- **Fail-Closed Core (`src/core/permissions/permissions.zig`):**
  - **`auto` (Default):** Routine read/search/local dev commands run directly; dynamic shell commands, out-of-workspace writes, or MCP calls trigger a **secondary safety review model** checking for *prompt injection* and *machine harm*. If held, the agent is asked to try another approach or falls back to a manual prompt.
  - **`ask`:** Requires explicit user approval at safety boundaries.
  - **`full-access` (`yolo`):** Bypasses the permission engine for trusted/sandboxed environments.
- **Policy & Trust:** Supports `.fx.json` limits, glob/command allow/deny rules, `fx permissions`, `/permissions remember`, and directory-scoped `/trust` for MCP servers.
- **Credential Isolation:** Auth tokens stay on the host and are excluded from persisted lifecycle state or sandbox environments.

---

## 3. Architecture

### Agent Loop & Step Caps
- Standard LLM reasoning $\rightarrow$ tool execution $\rightarrow$ observation feedback loop implemented natively in Zig.
- **Runaway Prevention:** Turns enforce **safety step caps** (bounding total steps including nested subagent actions) to prevent infinite retry loops and budget exhaustion.
- **Sandbox Execution (`@ai-sdk/harness-fx`):** When paired with `@ai-sdk/sandbox-vercel`, `fx` runs directly inside the sandbox boundary (executing filesystem and shell tools natively without an external bridge process), projecting events to the host via AI SDK streams (`toUIMessageStream`).

### Subagent & Delegation Pattern
- `fx` spawns child agent sessions for independent or parallel sub-tasks.
- **Privilege Bounding:** `permissions.zig` enforces that subagents **never inherit more authority than their parent session** (subagents, MCP tools, and dynamic tools fail closed).
- Each subagent can configure its own model/effort parameters while sharing the parent's step budget constraints.

---

## 4. User Flow (E2E)

```mermaid
sequenceDiagram
    actor User
    participant CLI as "fx CLI / ACP / libfx"
    participant Perm as "Permission Engine (permissions.zig)"
    participant Loop as "Zig Agent Loop"
    participant Tools as "Shell / FS / Web / MCP"
    participant Sub as "Subagent Session"
    participant Store as "SQLite & JSONL Store"

    User->>CLI: "fx / fx ask / ACP prompt"
    CLI->>Store: "Load/create session & AGENTS.md / Skills"
    CLI->>Loop: "Initialize turn (with step cap)"
    loop "Bounded Reasoning Loop"
        Loop->>Perm: "Check tool call (auto / ask / full-access)"
        alt "Dynamic shell or sensitive MCP in auto mode"
            Perm->>Perm: "Secondary safety review (injection / harm)"
        end
        Perm-->>Loop: "Allow / Hold / Prompt User"
        Loop->>Tools: "Execute tool (AI_AGENT=fx)"
        Tools-->>Loop: "Return output (or byte-range handle)"
        opt "Parallel or isolated subtask"
            Loop->>Sub: "Spawn bounded subagent (<= parent perms)"
            Sub-->>Loop: "Return subagent result"
        end
        Loop->>Store: "Persist turn & JSONL trace"
    end
    Loop-->>CLI: "Stream final output (--json / scrollback / ACP)"
    CLI-->>User: "Display result"
```

---

## 5. Key Capabilities

- **Tool Calling:** Native file/shell/web tools, byte-range `read_tool_result` for large outputs, `AI_AGENT=fx` child-env signaling, and custom JS/host tools via `libfx`.
- **Race Conditions & Thread Safety:**
  - **Concurrency:** Supports concurrent background dev servers/watchers, `fx sessions --live` tracking, and parallel subagent delegation.
  - **Safety:** Local SQLite state tracking, fail-closed permission checks (`permissions.zig`), and step-cap bounds across parent + subagent trees.
- **Subagents & Orchestration:** Native child-session delegation with per-subagent model/effort settings and strict non-escalation of permissions; external orchestration via `@ai-sdk/harness-fx` (`HarnessAgent`).
- **MCP (Model Context Protocol):** Native MCP server support managed via `fx mcp` / `/mcp add`, gated by directory-level `/trust` and fail-closed permission checks.
- **Skills:** Open Agent Skills standard (`SKILL.md` / `npx skills`), auto-discovered from `.fx/skills`, `~/.fx/skills`, `.claude/skills`, and `.agents/skills`, alongside nested/root `AGENTS.md` and `~/.fx/AGENTS.md`.
- **Plugins & Extensibility:** Rather than a proprietary plugin runtime, `fx` emphasizes open protocols and embedding: **ACP (`fx acp`)** for editors, **`libfx` (Node/WASM)** for embedding custom tools/loops, and **Skills + MCP** for modular workflows.
- **Third-Party Connectors:** Built-in model/gateway connectors (Vercel AI Gateway, OpenAI/Codex OAuth, Grok OAuth, OpenRouter, Ollama) plus any external service exposed via MCP (e.g., Slack, databases) or hosted inside `@ai-sdk/sandbox-vercel`.
