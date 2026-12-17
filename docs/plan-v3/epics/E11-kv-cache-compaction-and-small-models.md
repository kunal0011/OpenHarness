# Epic E11 — KV-Cache Prefix Hygiene, LLM Compaction & Local/Small-Model Reliability

> **Phase:** Phase 4 — Shared Daemon, KV-Cache Efficiency & Small-Model Reliability  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 5 (`V3-E11-S01` .. `V3-E11-S05`)  
> **Estimated Effort:** 4× `M`, 1× `S`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry`, non-fatal tool isolation), `E04` (`TurnItem` `compaction`/`notice`/`reasoning`), `E10` (model/telemetry plumbing)  
> **Exit Gate:** Anthropic calls attach explicit `cacheControl: { type: "ephemeral" }` breakpoints and achieve `cacheReadTokens > 0` across multi-step turns; toggling `planMode` or discovering tools via `ToolSearch` keeps `systemPrompt` & base tool list byte-identical (w/ prompt-cache break warnings); `CompactionPipeline` executes a real LLM summarizer (w/ 3-failure breaker, `413` reactive compaction & `session_search`); Ollama `/api/show` sets true `context_length` + dynamic `contextBudget`, parses `<think>`, recovers fenced/XML/preamble tool calls across read & mutating tools, repairs args across all built-in tools, offers simple `edit`, stops 3× loops, and passes an offline `inkling-2-mini` fixture suite.

---

## 1. Objective & Out-of-Scope

### Objective
Eliminate Braid's massive prompt-cache waste, lossy regex-only compaction, and compound failure modes on local/small models (`ollama/inkling-2-mini`, Qwen, Llama).

### Out-of-Scope
- Shared daemon discovery lockfiles (`E10-S01`) and Onboarding UI (`E10-S03`).
- Two-model Plan/Act routing (`E13-S04`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `ARCH-P0-03` (cache part), `ARCH-P1-03` (prefix part), `ARCH-P2-01` (detector) | `P0`/`P1`/`P2` | Zero Anthropic `cacheControl` breakpoints in `streamText`; `planMode` toggles mutate system suffix (`agent-engine.ts:1694-1697`); mid-turn `ToolSearch` alters active tool definitions; `MEMORY.md` / ancestor `AGENTS.md` walk lacks 200-line / 25 KB caps; missing prompt-cache break detector (`ARCH-P2-01`). | `packages/core/src/agent-engine.ts:1014-1044, 1537-1565, 1694-1697, 1796, 1836-1845, 2179-2189`; `packages/core/src/memory.ts:7, 38-45` | `V3-E11-S01` |
| `ARCH-P0-03` (compaction part), `ARCH-P1-03` (`session_search` / `413`) | `P0`/`P1` | `createRuntime` omits LLM `summarize` callback -> `deterministicSummary` slices 10×160 chars; no 3-failure circuit breaker; `contextBudget` ignores `maxOutputTokens` headroom; no reactive `413` overflow compaction; in-place `micro` pruning breaks prefix hashes; no `session_search` FTS5 tool. | `packages/core/src/compaction.ts:67-233`; `packages/cli/src/index.ts:837-855`; `packages/storage/src/sqlite-store.ts` (`messages_fts`) | `V3-E11-S02` |
| `AUD-P0-08` (ctx/`<think>`), `ARCH-P0-05` (ctx/`<think>`) | `P0` | `discoverOllamaModels()` & `resolveCapabilities()` hardcode `128_000` context window without calling `/api/show`; `contextBudget.maxTokens` (`cli/index.ts:843`) stays static `123_904` across `setModel()`; `num_ctx`/`temperature` omitted; `<think>...</think>` unparsed on `@ai-sdk/openai-compatible`. | `packages/core/src/model-registry.ts:455-535, 1055-1076, 1120`; `packages/cli/src/index.ts:834-845`; `packages/core/src/agent-engine.ts:1390` | `V3-E11-S03` |
| `AUD-P0-08` (recovery/alias/loop), `ARCH-P0-05`, `ARCH-P1-06` | `P0`/`P1` | `repairToolCallArgs` only fixes `glob`; `extractLeadingLeakedToolCall` requires `{` at idx 0 & blocks trailing text; `tryRecoverLeakedReadOnlyToolCall` blocks mutating tools & forces hallucination; `hashline_edit` trips small models (no simple `edit` tool); no `3×` loop breaker across `maxSteps = 50`. | `packages/core/src/agent-engine.ts:240, 424-461, 657-664, 739-882, 1865-1868, 2238-2397`; `packages/tools/src/builtin/hashline-edit.ts` | `V3-E11-S04` |
| Plan Phase 4 regression gate | `P1` | No offline regression fixture test protecting small-model recovery, `<think>` parsing, arg repair, and loop breaking from future refactors. | `packages/core/src/__tests__/` | `V3-E11-S05` |

---

## 3. Atomic Stories

### `V3-E11-S01`: Anthropic `cacheControl` Breakpoints, Prefix-Stable `planMode`/`ToolSearch` & Cache-Break Detector
- **User Story:** As a user running multi-step Claude/Anthropic or frontier turns, I want system prompts, frozen memory, and tool schemas to hit the KV cache cleanly without `planMode` toggles or deferred tool loads busting my cached prefix.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `ARCH-P0-03` (cache), `ARCH-P1-03` (prefix/rules), `ARCH-P2-01` (break detector)
- **Dependencies:** `V3-E01-S01`, `V3-E04-S02`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/core/src/memory.ts` `[EXISTING]`
  - `packages/core/src/types.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Attach AI SDK `providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } }` breakpoints in `agent-engine.ts:2179-2189` onto: (a) frozen system/memory block, (b) static tool definitions tail, and (c) penultimate user/assistant turn boundary.
  2. Keep `systemPrompt` and active tool-definition prefix **100% byte-stable** per session (`AGENTS.md` invariant!): deliver `planMode` transitions, loaded `ToolSearch` schemas (append-only after breakpoint or delivered via tool result schema injection without reordering base tools), and workspace reminders as **tail `<system-reminder>` blocks** inside user messages instead of mutating `L1694-1697` or `L1014-1044`.
  3. Update `packages/core/src/memory.ts:7, 38-45`: walk ancestor directories up to git root for `AGENTS.md` / `CLAUDE.md` / `.agents/rules/*.md` with deterministic caps (`200` lines per `MEMORY.md`, `25 KB` combined frozen rule budget).
  4. Add a prompt-cache break detector hashing `(systemHash, toolsHash, prefixHash)` between steps: emit `cacheReadTokens` / `cacheWriteTokens` / section breakdown in `turn.usage_updated` and log/emit a warning `notice` when cached prefix hash unexpectedly changes mid-session.
- **Pitfalls & Invariants:** Never mutate prior turns' text content (`micro` pruning must keep prior prefix hash intact when `cacheReadTokens` active—only trigger compaction past threshold or append clear tool-cleared tail stubs when needed).
- **Testable Acceptance Criteria:**
  - Mock Anthropic adapter test asserts `cacheControl: { type: "ephemeral" }` is present and `systemPrompt` + base tool prefix hash remain byte-identical when toggling `planMode` on/off or invoking `tool_search`.
  - Unexpected prefix hash mutation triggers cache-break diagnostic log/event cleanly.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core`

### `V3-E11-S02`: LLM-Backed `CompactionPipeline`, `413` Reactive Recovery & `session_search` FTS5 Tool
- **User Story:** As a user running deep multi-hour sessions, I want compaction to produce structured LLM summaries (preserving decisions, edited files, and errors) with safe circuit-breaking on failure, recover automatically from `413`/context-overflow errors, and let the agent query archived history via `session_search`.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `ARCH-P0-03` (compaction), `ARCH-P1-03` (`413` & `session_search`)
- **Dependencies:** `V3-E11-S01`, `V3-E11-S03`
- **Exact Files Touched:**
  - `packages/core/src/compaction.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `packages/tools/src/builtin/session-search.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire a real LLM `summarize` callback inside `createRuntime()` (`packages/cli/src/index.ts:837-855`) using `CacheSafeParams` / structured summary prompt (keeping `deterministicSummary` only as emergency fallback after `MAX_CONSECUTIVE_FAILURES = 3` circuit breaker trips).
  2. Update `CompactionPipeline` (`packages/core/src/compaction.ts:60-264`): subtract reserved `maxOutputTokens` headroom (e.g. `min(20_000, ctx * 0.25)`) from effective trigger threshold; append summary cleanly as a new turn boundary + emit `compaction` `TurnItem`.
  3. Add reactive `413` / `"prompt is too long"` / context-length-exceeded error handler in `AgentEngine`: automatically compact older turns once (up to 1 retry per step) before failing the turn.
  4. Create `packages/tools/src/builtin/session-search.ts` (`read-only` tool querying `SqliteStore` `messages_fts` across compacted/historical turns so the model can retrieve dropped exact error traces or decisions on demand).
- **Pitfalls & Invariants:** Guard `compaction.ts` circuit breaker (`3` consecutive summarizer failures -> lock out LLM compact for that turn/session and degrade cleanly to deterministic head/tail trim rather than looping).
- **Testable Acceptance Criteria:**
  - Reaching compaction threshold invokes LLM summarizer, preserves modified filenames & latest test error, emits a `compaction` `TurnItem`, and stops retrying after 3 mock summarizer failures.
  - Simulated HTTP `413` error triggers 1 reactive compaction pass and retries the step cleanly.
  - `session_search({ query: "ShadowGit" })` returns ranked FTS5 matches from compacted sessions.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/tools packages/cli`

### `V3-E11-S03`: Real Ollama `/api/show` Context Discovery, Dynamic `contextBudget`, `num_ctx` & `<think>` Stream Parsing
- **User Story:** As a user running local models like `ollama/inkling-2-mini`, I want Braid to detect my model's actual context window from Ollama `/api/show`, pass `num_ctx` cleanly, trigger compaction before silent truncation, and parse `<think>...</think>` blocks into `reasoning` items.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P0-08`, `ARCH-P0-05`
- **Dependencies:** `V3-E01-S01`, `V3-E04-S02`
- **Exact Files Touched:**
  - `packages/core/src/model-registry.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Update `discoverOllamaModels()` & `resolveCapabilities()` (`packages/core/src/model-registry.ts:455-535, 1055-1076`): call `POST /api/show` (with `NO_PROXY=localhost,127.0.0.1` safe loopback fetch, cached per model tag) to read `model_info["*.context_length"]` or `parameters` `num_ctx` instead of hardcoding `128_000` (default conservative `16_384` or `8_192` only if `/api/show` omits context length).
  2. Forward explicit Ollama `options: { num_ctx, temperature }` via `@ai-sdk/openai-compatible` / Ollama provider adapter (`temperature <= 0.15` default for tool-calling local models when unset) so Ollama never silently defaults `num_ctx = 4096` on larger models (`inkling-2-mini` 16K).
  3. Recompute `sessionRuntime.contextBudgetTokens` dynamically in `AgentEngine` whenever a session's model is initialized or switched (`agent-engine.ts:1390`, removing static `cli/index.ts:843` lock). Also ship a compact system prompt + tiered tool preset option for small-context (`<= 16K`) models so workspace/system overhead stays `< 2.5K` tokens.
  4. Add a stateful streaming `<think>...</think>` tag parser on OpenAI-compatible / local text streams inside `AgentEngine` (`L1120` adapter boundary) converting `<think>` tokens cleanly into `reasoning` `TurnItem` deltas rather than leaking XML into `agent_message`.
- **Pitfalls & Invariants:** Stream `<think>` tag detection must handle chunk splits cleanly (e.g. `"<thi"` + `"nk>"`) via a small bounded tag lookahead buffer without holding normal text hostage!
- **Testable Acceptance Criteria:**
  - Mock Ollama `/api/show` returning `llama.context_length: 16384` updates `ModelCapabilities.contextWindow = 16384` and dynamically updates `SessionRuntimeState.contextBudgetTokens`.
  - Streaming chunked `"<thi" + "nk>step 1</th" + "ink>Answer"` produces `reasoning` item `"step 1"` and `agent_message` `"Answer"` cleanly.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/cli`

### `V3-E11-S04`: Tolerant Tool-Call Recovery, All-Tool Arg Alias Repair, Simple `edit` Tool & `3×` Loop Breaker
- **User Story:** As a user testing `inkling-2-mini` or other local models, I want fenced JSON / XML tool calls, parameter name quirks (`file_path` vs `path`), and complex hashlines to recover or route cleanly without hallucination loops or 50-step spins.
- **Severity & Size:** `P0`/`P1` | `M`
- **Source Gap IDs:** `AUD-P0-08`, `ARCH-P0-05`, `ARCH-P1-06`
- **Dependencies:** `V3-E11-S03`, `V3-E02-S04`, `V3-E01-S04`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/tools/src/builtin/edit.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts` `[EXISTING]`
  - `packages/tools/src/builtin/hashline-edit.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Replace narrow `extractLeadingLeakedToolCall` (`agent-engine.ts:739-882, 2238-2397`) with tolerant extraction supporting leading/fenced ```` ```json ```` blocks, XML `<tool_call>{...}</tool_call>`, and harmless prose preamble + JSON object (retaining preamble prose before tool execution cleanly).
  2. **Remove the read-only hallucination trap (`L1865-1868, L2380`)**: route **both** read-only and mutating recovered tool calls (`bash`, `write`, `edit`, `hashline_edit`) through `StreamingToolExecutor` (subject to **all** normal `ApprovalPolicyEngine` / `PathGuard` / interactive prompt gates—never bypassing permissions!).
  3. Expand `repairToolCallArgs` (`agent-engine.ts:424-461`) across **all** built-in tools (`read`/`write`/`edit`/`hashline_edit`: `file_path|file|filepath -> path`, coerce numeric string `"10" -> 10` for `offset`/`limit`; `bash`: `cmd|script -> command`; `grep`: `query|regex -> pattern`, `dir -> path`; `glob`: `glob|dir -> pattern|path`).
  4. Create `packages/tools/src/builtin/edit.ts` (standard `oldString` / `newString` fuzzy-whitespace search-and-replace integrated with `FileTime`, `PathGuard`, and inline diffs), exposing `edit` by default for local/small models (hiding `hashline_edit` when `capabilities.preferSimpleEdit` is set while keeping `hashline_edit` for models that excel at anchors).
  5. Add a per-turn `ActionSignature` loop detector in `AgentEngine`: if the exact `(toolName, canonicalArgsHash)` repeats `>= 3` times (or fails identically `3` times), inject a corrective `<system-reminder>` breaking the loop or terminate cleanly with a helpful diagnostic error rather than running 50 identical steps.
- **Pitfalls & Invariants:** Leaked mutating tool calls MUST pass full `StreamingToolExecutor` schema validation and `ApprovalPolicyEngine` interactive checks (`AGENTS.md` fail-closed rule). Never extract JSON examples inside markdown documentation code blocks unless shaped like an explicit tool invocation (`name` in `ToolRegistry` + `parameters`/`arguments`).
- **Testable Acceptance Criteria:**
  - Fenced ```` ```json {"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}``` ```` triggers `StreamingToolExecutor` authorization & execution (prompting user in `manual` mode) cleanly.
  - `repairToolCallArgs` fixes `file_path`, `cmd`, `query`, and stringified `limit: "25"` across `read`, `bash`, `grep`, `write`, and `edit`.
  - Simple `edit` updates target text cleanly with `FileTime` staleness guard & unified diff emission.
  - Repeating `glob({})` 3 times triggers the loop circuit breaker on attempt #3 instead of running 50 steps.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/tools`

### `V3-E11-S05`: Offline `inkling-2-mini` / Qwen / Llama Malformed-Output Regression Test Suite
- **User Story:** As a maintainer, I want a permanent offline `bun test` fixture suite covering every small-model quirk so future refactors to frontier providers never silently break local models.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** Plan Phase 4 verification gate
- **Dependencies:** `V3-E11-S03`, `V3-E11-S04`
- **Exact Files Touched:**
  - `packages/core/src/__tests__/small-model-fixtures.test.ts` `[NEW]`
- **Step-by-Step Code Changes:**
  1. Create `packages/core/src/__tests__/small-model-fixtures.test.ts` testing recorded real failure patterns from sessions #35–#43 (`inkling-2-mini` / `llama3.2` / `qwen`):
     - `glob {}` empty/aliased args + `ToolSearch` JSON leak.
     - Fenced ```` ```json ```` and `<tool_call>` XML with `parameters: { allowedTools: "[]" }`.
     - Streamed chunked `<think>...</think>` reasoning followed by prose + leaked `read` with `file_path`.
     - Mutating leaked `write` blocked in `manual` mode until approved.
     - `3×` duplicate failing `grep` regex triggering loop breaker cleanly.
     - Ollama `/api/show` `context_length: 16384` triggering LLM compaction before overflow.
- **Pitfalls & Invariants:** 100% deterministic offline mocks (zero network or live Ollama daemon required in CI/unit tests).
- **Testable Acceptance Criteria:**
  - All >= 8 regression fixture scenarios pass reliably under `NO_PROXY=localhost,127.0.0.1 bun test packages/core/src/__tests__/small-model-fixtures.test.ts`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core`

---

## 5. Epic Exit Gate Checklist
- [ ] Anthropic `cacheControl` breakpoints active; `planMode`/`ToolSearch` preserve `systemPrompt` byte stability; cache-break detector & hierarchical `AGENTS.md` caps wired.
- [ ] Real LLM `CompactionPipeline` + `3`-failure breaker + reactive `413` + `session_search` tool pass tests.
- [ ] Ollama `/api/show` drives real `contextBudget`, `num_ctx`, and `<think>` stream extraction.
- [ ] Tolerant fenced/XML tool recovery, all-tool arg repair, simple `edit`, and `3×` loop breaker pass offline fixture suite.
