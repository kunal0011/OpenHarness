# Pi (`pi-mono` / `pi-coding-agent`) — Technical Architecture & E2E Analysis

## 1. Overview & Repo Details

- **Repositories & Packages:** Originally `badlogic/pi-mono` (also maintained under `earendil-works/pi` and documented at `pi.dev`), created by **Mario Zechner** (creator of libGDX). Published on npm under `@mariozechner/pi-coding-agent` (and `@earendil-works/pi-coding-agent`), `@mariozechner/pi-ai`, `@mariozechner/pi-agent-core`, `@mariozechner/pi-tui`, and `@mariozechner/pi-web-ui`.
- **Language & Runtime:** TypeScript monorepo using npm workspaces on Node.js.
- **Philosophy ("Radical Minimalism & Malleability"):**
  - Documented in Mario Zechner's blog post *"What I learned building an opinionated and minimal coding agent"*, Pi was built as a transparent, lightweight alternative to feature-heavy "spaceship" coding assistants.
  - **4-Tool Core:** Ships with only four built-in tools—`read`, `write`, `edit`, and `bash`—paired with a minimal system prompt (sub-1000 tokens; ~150 words at launch).
  - **Context Engineering over Feature Bloat:** Avoids hidden prompt injections or unpredictable background context updates, keeping full transparency over what enters the LLM context window.
  - **"YOLO Mode" by Default:** Omits artificial permission theater out of the box when an agent already has code-execution capability, relying instead on explicit observability, context boundaries, or user-authored extension gates.
  - **Malleability:** Rather than baking every workflow into core, Pi relies on hot-reloadable TypeScript extensions and shareable **Pi Packages** (`npm` or `git:` URLs).

---

## 2. Functional Requirements

| Capability | Details |
| :--- | :--- |
| **Interactive TUI** | Custom retained-mode, differential-rendering terminal UI (`pi-tui`, ~600 lines) with fast text editing, keyboard protocols, and live mid-run steering/queuing. |
| **Print / JSON Mode** | Single-prompt headless execution writing directly to `stdout` for scripting and automation. |
| **RPC Mode** | JSON-line protocol over `stdin`/`stdout` for process-level integration and custom frontend wrappers. |
| **SDK Mode** | Programmatic embedding of `pi-agent-core` / `pi-coding-agent` directly into custom TypeScript/Node.js applications. |
| **Session Branching / Tree** | Durable **JSONL session tree** where every entry has an `id` and `parentId`. Users can branch/fork in place (`/tree` or `/branch-here`) without duplicating files. |
| **Compaction & Branch Summaries** | Automatic or manual (`/compact`) summarization via `CompactionEntry` (storing summary, token metrics, and `firstKeptEntryId`). Switching branches can generate a `BranchSummaryEntry` (`branch_summary`) with `readFiles` / `modifiedFiles` metadata to carry context across pivots. |

---

## 3. Architecture

### Monorepo Package Layering
`pi-mono` enforces a strict layered dependency graph:

1. **Foundation Layer (`pi-ai`)**
   - Unified multi-provider LLM abstraction normalizing requests around four wire protocols: *OpenAI Completions*, *OpenAI Responses*, *Anthropic Messages*, and *Google Generative AI* (plus local models via Ollama).
   - Auto-generated model catalog mapping streaming, tool calling, authentication, and cost/token tracking across providers.
2. **Core Framework Layer**
   - **`pi-agent-core`**: Stateful `Agent` runtime and deterministic event-driven `while` loop (`agent_start`, `turn_start`, `tool_execution_start`, `agent_end`), decoupled from any UI.
   - **`pi-tui`**: Lightweight differential-rendering terminal UI library.
   - **`pi-web-ui`**: Pre-built web components and chat panel elements for browser-based UIs and remote session control.
3. **Application & Ecosystem Layer**
   - **`pi-coding-agent`**: Flagship CLI stitching together `SessionManager`, built-in tools (`read`, `write`, `edit`, `bash`), settings, skills, prompt templates, and execution modes.
   - **`pi-mom`**: Slack bot harness mapping team Slack messages directly to the coding agent.
   - **`pi-pods`**: Infrastructure CLI for deploying and managing vLLM instances on remote GPU pods/clusters.

### State & Session Tree (`SessionManager`)
- Persisted as append-only **JSONL** files where each line is a node linked via `id` and `parentId`.
- To reconstruct the active LLM context, `SessionManager` walks backward from the current leaf node to the root.
- **Compaction (`CompactionEntry`)** clips older nodes from active context injection via `firstKeptEntryId` while preserving full history on disk.
- **Branching (`BranchSummaryEntry`)** summarizes abandoned paths when navigating `/tree` so prior findings and modified files aren't lost.

### Extension & Hook System (`pi.on(...)`)
Extensions are hot-reloadable TypeScript modules that subscribe to lifecycle events and can mutate state, inject context, or gate tools:
- `session_start`: Fired on fresh start, resume, reload, or fork; used to initialize session state, UI components, or external bridges.
- `before_agent_start`: Fired right after prompt submission before the agent loop; can inspect/modify prompts or inject system/context messages.
- `tool_call`: Fired before tool execution (`bash`, `read`, `write`, `edit`); handlers can mutate `event.input` in place or block execution (e.g., blocking `git push --force`).
- Extensions can also call `pi.setActiveTools` to dynamically manage the active toolset, register slash commands, or wrap execution in sandboxes (such as Gondolin micro-VMs).

---

## 4. User Flow (E2E)

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as "TUI / RPC / SDK"
    participant Ext as "Extensions (pi.on)"
    participant Core as "pi-agent-core Loop"
    participant LLM as "pi-ai Provider"
    participant Tools as "Core Tools (read/write/edit/bash)"
    participant Store as "SessionManager (JSONL Tree)"

    User->>UI: Submit prompt
    UI->>Ext: Fire before_agent_start
    Ext-->>Core: Modified prompt / injected context
    Core->>Store: Append user node (id, parentId)

    loop Agent Execution Loop
        Core->>LLM: Stream request with active tree context
        LLM-->>UI: Stream assistant tokens / tool_call deltas

        alt Tool calls requested
            loop Each tool call
                Core->>Ext: Fire tool_call hook
                alt Blocked by extension
                    Ext-->>Core: Return error/block result
                else Allowed (optionally mutated)
                    Core->>Tools: Execute read / write / edit / bash
                    Tools-->>Core: Tool output
                end
            end
            Core->>Core: Poll getSteeringMessages() (Enter)
            Note right of Core: "one-at-a-time" (default) or "all"
            opt Steering message queued
                Core->>Store: Append steering user node
                Core->>Core: Inject before next LLM call
            end
        else No tool calls (turn complete)
            Core->>Core: Poll getFollowUpMessages() (Alt+Enter)
            opt Follow-up message queued
                Core->>Store: Append follow-up node & continue loop
            end
        end
    end

    Core->>Store: Append final assistant node
    Core-->>UI: Emit agent_end / RPC JSON-line events
```

---

## 5. Key Capabilities

### Tool Calling & Queue Handling (`steer` vs. `followUp`)
When the agent is actively streaming or executing tools, sending a plain prompt normally errors (`Agent is already processing`) unless queued via `streamingBehavior`:
- **Steering (`steer` / `Enter`):** Retrieved via `getSteeringMessages()` **after the current tool execution batch finishes**, right before the next LLM call. Used for mid-flight course correction.
- **Follow-Up (`followUp` / `Alt+Enter`):** Retrieved via `getFollowUpMessages()` **only after the agent naturally stops (`agent_end`)**, chaining a sequential task without interrupting the current run.
- **Queue Modes:** Both support `"one-at-a-time"` (default, pops one message per evaluation boundary to avoid overwhelming context) or `"all"` (flushes the entire queue at once).

### Subagents & Orchestration
- **Deliberate Core Omission:** Pi intentionally omits built-in subagents, plan modes, and background daemons from its core.
- **How Users Do It:** Subagents and background tasks are spawned natively via `bash` / `tmux` or implemented as lightweight TypeScript extensions / Pi Packages.

### Extensibility: Extensions, Skills, Prompts, Themes & MCP
- **Pi Packages:** TypeScript extensions, custom prompt templates, skills, and themes can be bundled and installed via `npm` or `git:` (`pi install git:...`).
- **Why Pi Avoids MCP in Core:** Mario Zechner deliberately omitted native MCP support to avoid protocol overhead and context-window bloat from large tool schemas, advocating standard CLI tools (`bash` + `read`) instead. Users who want MCP can add it via community extensions (e.g., `pi-mcp-extension` using `session_start` hooks).

### Multi-Channel & Embedding
- **TUI:** `pi-coding-agent` interactive terminal via `pi-tui`.
- **Headless / RPC:** Print/JSON mode and `stdin`/`stdout` JSON-line RPC mode for IDE wrappers or CI/CD.
- **SDK:** Direct TypeScript/Node embedding of `pi-agent-core` and `pi-coding-agent`.
- **Web & Chat:** `pi-web-ui` for browser-based chat/remote control and `pi-mom` for Slack bot workflows.
