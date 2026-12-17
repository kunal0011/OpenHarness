# Epic E04 — Harness Turn Items v2 Protocol, Engine Emission & Replay Persistence

> **Phase:** Phase 1 — Unified Typed Turn-Item Streaming & Cross-Channel Replay  
> **Priorities Covered:** `P0`, `P1`  
> **Story Count:** 4 (`V3-E04-S01` .. `V3-E04-S04`)  
> **Estimated Effort:** 3× `M`, 1× `S`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry`, crash-resilient `JsonlTree`), `E02` (single-UUID permissions)  
> **Exit Gate:** `AgentEngine` emits monotonic `seq` `HarnessEventEnvelopeV2` frames covering all 10 `TurnItem` kinds with interleaved step order, persisted reasoning blocks, `user_message (origin=steer)` drain echoes, and closed terminal items on cancel/fail; `LocalSqliteStorageAdapter` persists replay events in SQLite; `GET /api/sessions/:id/turns` returns live-identical item arrays (with legacy synthesis).

---

## 1. Objective & Out-of-Scope

### Objective
Replace Braid's flat, turn-concatenated event model with the **Harness Turn Items v2** protocol across `@harness/core`, `@harness/storage`, `@harness/tools`, `@harness/gateway`, and `@harness/cli` so every reasoning block, text segment, tool call, inline approval, diff, plan revision, subagent tree, compaction boundary, notice, and checkpoint has a stable item ID, monotonic `seq`, and 1:1 persistence/replay fidelity.

### Out-of-Scope
- Client reducers and React Desktop components (`E05`).
- ProcessManager shell streaming / PTY host (`E06`, `E07` — though `E04-S04` creates the `item.delta field="output"` channel `ProcessManager` will publish to).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `02-G1`, `02-G2`, `02-G5`, `02-G15` | `P0` | No item IDs or ordinals; multi-step text glued without separator; tool lifecycle missing `pending`, `awaiting_approval`, `rejected`, `cancelled` states; `HarnessEvent` lacks per-session `seq`. | `packages/core/src/types.ts:101-335` | `V3-E04-S01` |
| `02-G3`, `02-G4`, `02-G5`, `02-G11`, `02-G12`, `02-G13`, `AUD-P1-01` | `P0`/`P1` | Reasoning blocks dropped in both `AgentEngine` persistence branches (`L1871-1917`, `L2274-2283`); no `step.started`/`retrying`/`completed`; steer drains silently; cancelled turns leave tools spinning; child subagents lack `parentItemId`. | `packages/core/src/agent-engine.ts:1871-1987, 2210-2283`; `packages/core/src/types.ts:217-232` | `V3-E04-S02` |
| `02-G15`, `02-G16`, `ARCH-P0-02`, `AUD-P1-01` | `P0` | `createGatewayRuntime()` omits `LocalSqliteStorageAdapter`, leaving only a 500-event RAM ring; `extractTranscriptMessages` merges assistant steps (`prev + "\n\n" + next`) differing from live stream; no `/turns` item API. | `packages/cli/src/index.ts:1047-1086`; `packages/gateway/src/server.ts:99, 556, 3445-3568, 4534-4660` | `V3-E04-S03` |
| `02-G6`, `02-G7`, `02-G9` | `P1`/`P2` | `ToolContext.emit` unused for streaming progress/output; `tool-input-delta` ignored (`argsJson`); `diff.proposed` lacks `toolCallId` and keys only by path (overwriting earlier edits). | `packages/core/src/types.ts:98, 279-289`; `packages/core/src/agent-engine.ts` | `V3-E04-S04` |

---

## 3. Technical Architecture & Contracts

### 3.1 `HarnessEventEnvelopeV2` & 10 `TurnItem` Kinds (`packages/core/src/types.ts`)
- **Envelope:** `{ v: 2; seq: number; sessionId: SessionId; turnId?: TurnId; itemId?: string; parentItemId?: string; timestamp: number }` — monotonic, gap-free per-session `seq` assigned atomically by `EventBus` / `GatewayServer`.
- **Turn & Step Events:** `turn.started`, `step.started`, `step.retrying`, `step.completed`, `turn.completed { status: "completed" | "interrupted" | "failed", error?, usage, costUsd, durationMs, apiDurationMs, stepCount, retryCount }`, `turn.plan_updated`, `turn.diff_updated`, `turn.usage_updated`.
- **Item Lifecycle Events:** `item.started { item }`, `item.delta { itemId, field: "text" | "summary" | "raw" | "output" | "argsJson", delta, partIndex?, stream? }`, `item.updated { itemId, patch }`, `item.completed { item }` (authoritative full item).
- **10 `TurnItem` Kinds:** `user_message` (`origin: "prompt" | "steer" | "queued_follow_up"`), `agent_message`, `reasoning` (`summary[]`, `raw?`, `redacted?`, `durationMs`), `tool_call` (`toolKind`, `status`, bounded `output`, `resultRef`, inline `approval`, inline `diff`), `plan`, `subagent`, `compaction`, `canvas`, `notice`, `checkpoint`.
- **Tool State Machine:** `pending` → `awaiting_approval` → `in_progress` → `completed | failed | rejected | cancelled` (all non-terminal open items closed on `turn.completed`).

---

## 4. Atomic Stories

### `V3-E04-S01`: Define Turn Items v2 Schema, Monotonic `EventBus` `seq` & Gateway v2→Legacy Adapter
- **User Story:** As a platform client (Desktop, TUI, ACP, Web), I want every event wrapped in a versioned envelope with monotonic per-session sequence numbers and explicit typed item states, with backward-compatible legacy events while clients migrate.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `02-G1`, `02-G2`, `02-G5`, `02-G15`
- **Dependencies:** `V3-E01-S01`, `V3-E02-S04`
- **Exact Files Touched:**
  - `packages/core/src/types.ts` `[EXISTING]`
  - `packages/core/src/event-bus.ts` `[EXISTING]`
  - `packages/tools/src/tool.ts` `[EXISTING]`
  - `packages/gateway/src/v2-legacy-adapter.ts` `[NEW]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Add `HarnessEventEnvelopeV2`, `TurnItem` (10 discriminated kinds), `ItemStatus`, and `ToolKind` (`"read" | "search" | "edit" | "exec" | "web" | "mcp" | "agent" | "canvas" | "other"`) to `packages/core/src/types.ts`; annotate every `ToolDefinition` in `packages/tools/src/tool.ts` with explicit `toolKind`.
  2. Add per-session atomic sequence counters (`nextSeq(sessionId)`) inside `EventBus` (`packages/core/src/event-bus.ts`) hydrated from SQLite `MAX(seq)` on boot.
  3. Create `packages/gateway/src/v2-legacy-adapter.ts` projecting v2 events (`item.started`/`delta`/`completed`, `turn.completed`) onto legacy event shapes (`text.delta`, `thinking.delta`, `tool.call_started/completed`, `turn.cancelled`, `turn.failed`) for thin Web UI & unmigrated channel consumers during Phase 1.
- **Pitfalls & Invariants:** Ensure `v2-legacy-adapter.ts` never breaks existing `packages/channels/src/web/web-ui.ts` or messaging channel unit tests during Phase 1.
- **Testable Acceptance Criteria:**
  - Unit test proves `EventBus` assigns strictly increasing, gap-free `seq` (`1, 2, 3...`) per `sessionId` concurrently across 2 sessions.
  - Legacy adapter unit test verifies a recorded v2 sequence produces valid legacy events cleanly.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/tools packages/gateway`

### `V3-E04-S02`: Upgrade `AgentEngine` to Emit Interleaved `TurnItem`s, Persist Reasoning, & Close All Open Items
- **User Story:** As a user reading an agent's multi-step response, I want thinking blocks, text blocks, tool calls, retries, steering messages, and nested subagents to preserve exact chronological arrival order and always settle cleanly when stopped or cancelled.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `02-G1`..`G5`, `02-G11`, `02-G12`, `02-G13`, `AUD-P1-01`
- **Dependencies:** `V3-E04-S01`, `V3-E01-S04`, `V3-E01-S05`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/orchestration/src/subagent-orchestrator.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Refactor `AgentEngine` (`agent-engine.ts:1871-1987, 2210-2283`) to allocate a ULID `itemId` + monotonic turn `ordinal` for every AI SDK stream part: `reasoning-start/delta/end` -> `reasoning` item with `startedAt`/`endedAt`/`durationMs`; `text-start/delta/end` -> distinct `agent_message` item per text block; `start-step`/`finish-step` -> `step.started`/`step.completed`; retry wrapper -> `step.retrying` + `notice` item.
  2. Persist accumulated `reasoning` parts alongside `text` and `tool-call` parts in **both** message persistence branches (`L1871-1917` final step and `L1885-1917` tool steps), keeping model prompt history byte-stable (`AGENTS.md`).
  3. On `steer` drain (`L1962-1987`), immediately emit `item.completed` (`user_message`, `origin: "steer"`) and persist it in the turn timeline.
  4. Propagate `parentItemId` (spawning `toolCallId`) into `SubagentOrchestrator` (`subagent-orchestrator.ts`) child events and `subagent` TurnItems.
  5. Enforce the **Close-All-Open Invariant** in `finally` before `turn.completed`: emit `item.completed` with `status: "cancelled"` (on abort) or `"failed"` for every open `itemId`, then emit `turn.completed { status, usage, costUsd, durationMs, apiDurationMs, stepCount, retryCount }`.
- **Pitfalls & Invariants:** **Never** spawn duplicate `agent_message` cards on deltas; `item.delta` strictly references the `itemId` opened by `item.started` (`AGENTS.md`). Keep frozen session memory untouched.
- **Testable Acceptance Criteria:**
  - Multi-step turn test (think -> text -> tool -> text) emits distinct ordered ordinals `0..4` with persisted `reasoning` part surviving reload.
  - Aborting mid-turn closes every pending `tool_call` and open `agent_message` with `item.completed(status="cancelled")` prior to `turn.completed(status="interrupted")`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/orchestration`

### `V3-E04-S03`: Wire SQLite Replay Persistence (`LocalSqliteStorageAdapter`), `turn_item` Tree Storage & `/turns` API
- **User Story:** As a user reconnecting after sleep or reloading the app, I want `GET /api/sessions/:id/turns` and `GET /api/sessions/:id/events?sinceSeq=` to replay exact typed turn items seamlessly from SQLite.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `02-G15`, `02-G16`, `ARCH-P0-02`, `AUD-P1-01`
- **Dependencies:** `V3-E04-S01`, `V3-E04-S02`, `V3-E01-S05`
- **Exact Files Touched:**
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/storage/src/storage-adapter.ts` `[EXISTING]`
  - `packages/storage/src/jsonl-tree.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Pass `storageAdapter: new LocalSqliteStorageAdapter(runtime.store)` inside `createGatewayRuntime()` (`packages/cli/src/index.ts:1047-1086`), persisting non-delta lifecycle events and coalesced completed items in `event_replay_log` (indexed by `(sessionId, seq)` with bounded age/count pruning).
  2. Append a new `turn_item` entry type to `JsonlTree` (`packages/storage/src/jsonl-tree.ts`) on every `item.completed` + `turn.completed` so transcript storage stores completed `TurnItem`s alongside immutable model `message` entries.
  3. Add `GET /api/sessions/:id/turns?before=&limit=` returning `{ turns: TurnView[] }`, synthesizing ordered `TurnItem[]` cleanly for legacy `message`-only sessions (never fusing multi-step texts without part boundaries).
  4. Add `GET /api/sessions/:id/events?sinceSeq=` and update SSE `Last-Event-ID` + WS `room.resume`: return missed envelopes or HTTP `410 GONE` when `sinceSeq` predates retention so clients fall back cleanly to `/turns`.
- **Pitfalls & Invariants:** Avoid SQLite write amplification by persisting lifecycle/completed events directly while coalescing high-frequency `item.delta` frames in RAM ring + terminal `item.completed` flush to SQLite.
- **Testable Acceptance Criteria:**
  - Gateway restart test verifies `event_replay_log` survives daemon reboot and `/turns` returns identical ordered items to a recorded live stream.
  - Legacy `JsonlTree` session without `turn_item` entries loads cleanly via `/turns` synthesis with preserved tool/text order.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/storage packages/gateway packages/cli`

### `V3-E04-S04`: Wire `ToolContext.emit` Progress, Streaming `argsJson` Deltas & Item-Scoped `diff` Payloads
- **User Story:** As a user watching edits, searches, and MCP calls execute, I want streamed tool progress, partial argument sizes while big edits stream from the model, and per-edit inline diffs linked directly to each `toolCallId`.
- **Severity & Size:** `P1` | `S`
- **Source Gap IDs:** `02-G6`, `02-G7`, `02-G9`
- **Dependencies:** `V3-E04-S02`
- **Exact Files Touched:**
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/tools/src/streaming-executor.ts` `[EXISTING]`
  - `packages/tools/src/builtin/write.ts` `[EXISTING]`
  - `packages/tools/src/builtin/hashline-edit.ts` `[EXISTING]`
  - `packages/extensibility/src/mcp-manager.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Handle AI SDK `tool-input-start` and `tool-input-delta` in `AgentEngine` to emit `item.started (tool_call, status="pending")` and throttled `item.delta (field="argsJson")`.
  2. Wire `ToolContext.emit({ type: "output", chunk, stream })` in `StreamingToolExecutor` to publish `item.delta (field="output")`, routing MCP progress notifications (`mcp-manager.ts`) through the same channel.
  3. Attach `toolCallId` and structured `{ path, unifiedDiff, hunks, additions, deletions }` directly to `write` and `hashline_edit` tool results (`item.completed.diff`) and emit `turn.diff_updated` so sequential edits to the same file retain distinct per-item diffs while keeping aggregated turn diff accurate.
- **Pitfalls & Invariants:** Throttle `item.delta` emissions (e.g., max 10 Hz / 8 KB chunk) so large writes or noisy tools never saturate Electron IPC/WebSocket serialization.
- **Testable Acceptance Criteria:**
  - Two consecutive edits to `src/foo.ts` in one turn preserve two separate inline diffs keyed by `itemId`/`toolCallId`, plus a cumulative `turn.diff_updated` summary.
  - Streaming mock MCP progress / `ToolContext.emit` produces `item.delta (field="output")` frames before `item.completed`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/core packages/tools packages/extensibility`

---

## 5. Epic Exit Gate Checklist
- [ ] All 10 `TurnItem` kinds, monotonic `seq`, and v2→legacy adapter are typed and tested.
- [ ] `AgentEngine` persists reasoning blocks in both save branches, echoes `steer` drains, and settles all open items on abort/error.
- [ ] `createGatewayRuntime` persists replay logs via `LocalSqliteStorageAdapter`; `/turns` and `/events?sinceSeq=` return identical item shapes.
- [ ] Live `argsJson`, `output` progress, and item-scoped diffs emit cleanly without overflowing sockets.
