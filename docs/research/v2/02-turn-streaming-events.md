# 02 — Core Agent Turn Rendering: Typed Item Streams

> Research-only deliverable (no source changes). Owner: `streaming`.
> Scope: how one agent turn is represented as a stream of **separate typed items** in the main agent panel, how Braid does it today, every gap, and a concrete target protocol + rendering spec.

---

## 1. TL;DR

- **Every reference product has converged on the same model:** a turn is an *ordered list of typed items* (user message, reasoning, agent text, tool call, file change, plan, approval, error…), each with a **stable id** and its own **lifecycle** (`started → delta* → completed`). The UI renders items **in arrival order**, so text → tool → text interleaving is preserved, and the same item list is what gets persisted and replayed.
- **Braid today has a flat, turn-scoped event stream with no item ids**: `text.delta` / `thinking.delta` carry only `turnId`, and the desktop reducer concatenates *all* text for the turn into one `asst-${turnId}` card, all thinking into one string, and all tools into one `toolCalls[]` array. The card then renders in a fixed order *thinking → tools → text* regardless of what actually happened.
- Consequences: lost interleaving, step texts glued together without separators, thinking not persisted (vanishes on reload), tool output never streams, approvals are a global modal instead of inline, diffs live in a separate bar instead of next to the edit, steering messages are invisible until reload, retries are silent, and although `GatewayServer` already assigns a monotonic `eventId` with a replay buffer, `HarnessEvent` carries no `seq`, `DaemonClient` discards SSE `id:` / WS `event` frames without reconnecting, and `App.tsx` drops events for non-active threads.
- **Proposal (§5):** a v2 "Turn Item" protocol modelled on Codex app-server `item/*` notifications + Claude Code's per-content-block normalization: envelope with per-session `seq`, `item.started / item.delta / item.updated / item.completed`, 11 item kinds, explicit tool states (`pending → awaiting_approval → running → completed|failed|rejected|cancelled`), `step.*` and `turn.retrying` events, and an items-based persistence/replay API. Old events remain emitted via an adapter during migration.

---

## 2. Reference implementations

### 2.1 Claude Code (local source, `~/Desktop/src`, read-only)

| Concept | How it works | Source |
|---|---|---|
| Turn = list of messages split per content block | `normalizeMessages()` splits every assistant message so **each content block (thinking / text / tool_use) becomes its own UI message** with a derived UUID (`deriveUUID(parent, index)`). That is what makes interleaving render naturally. | [utils/messages.ts L725-L823](file:///Users/kunalkumar/Desktop/src/utils/messages.ts#L725-L823) |
| Tool result placement | `reorderMessagesInUI()` groups `tool_use` + pre-hooks + `tool_result` + post-hooks by tool-use id and re-emits them adjacent, so a result always renders under its call even if parallel calls finish out of order. | [utils/messages.ts L854-L900](file:///Users/kunalkumar/Desktop/src/utils/messages.ts#L854-L900) |
| Tool status derivation | `buildMessageLookups()` builds `resolvedToolUseIDs`, `erroredToolUseIDs`; component also receives `inProgressToolUseIDs`. State = **queued** (not in progress, not resolved → dim ●), **running** (animated loader), **resolved ok / error**, plus "Waiting for permission…" and "classifier checking…" sub-states. Unresolved tool_use at interruption is force-marked errored. | [utils/messages.ts L1158-L1340](file:///Users/kunalkumar/Desktop/src/utils/messages.ts#L1158-L1340), [AssistantToolUseMessage.tsx](file:///Users/kunalkumar/Desktop/src/components/messages/AssistantToolUseMessage.tsx) |
| Per-tool renderers | `Tool` interface has `renderToolUseMessage`, `renderToolUseProgressMessage` (streaming progress), `renderToolResultMessage`, `renderToolUseRejectedMessage`, `renderToolUseErrorMessage`, `renderGroupedToolUse`, `isSearchOrReadCommand` (drives collapsing of read/search runs), `getActivityDescription`. | [Tool.ts L429-L700](file:///Users/kunalkumar/Desktop/src/Tool.ts#L429-L700), [CollapsedReadSearchContent.tsx](file:///Users/kunalkumar/Desktop/src/components/messages/CollapsedReadSearchContent.tsx) |
| Streaming | `handleMessageFromStream()` consumes raw Anthropic `content_block_start/delta/stop`; sets spinner mode (`thinking` / `responding` / `tool-use`), keeps a separate *streaming text* buffer and *streaming tool uses* (partial JSON input) that are replaced by the final block on `message_stop`. | [utils/messages.ts ~L2930-L3100](file:///Users/kunalkumar/Desktop/src/utils/messages.ts#L2930-L3100) |
| Thinking | Collapsed by default as `∴ Thinking (ctrl+o to expand)`; full markdown in transcript/verbose mode; redacted thinking shows `✻ Thinking…`. Duration shown in the spinner row: `thought for Ns`. | [AssistantThinkingMessage.tsx](file:///Users/kunalkumar/Desktop/src/components/messages/AssistantThinkingMessage.tsx), [SpinnerAnimationRow.tsx L172](file:///Users/kunalkumar/Desktop/src/components/Spinner/SpinnerAnimationRow.tsx#L172) |
| Interruption | Synthetic user message `[Request interrupted by user]` / `…for tool use` is inserted at the interruption point and persisted. | [utils/messages.ts L207, L550](file:///Users/kunalkumar/Desktop/src/utils/messages.ts#L207) |
| SDK wire protocol (headless) | Discriminated union with `uuid` + `session_id` on every message and `parent_tool_use_id` for subagent nesting: `assistant`, `user`, `stream_event` (raw deltas), `tool_progress {tool_use_id, elapsed_time_seconds}`, `tool_use_summary {summary, preceding_tool_use_ids}`, `system/api_retry {attempt, max_retries, retry_delay_ms, error_status}`, `system/compact_boundary`, `system/status`, `system/hook_started|progress|response`, `system/task_started|progress|notification` (subagents/background tasks), `system/session_state_changed {idle|running|requires_action}`, `result {duration_ms, duration_api_ms, num_turns, total_cost_usd, usage, modelUsage, permission_denials, stop_reason}`. | [entrypoints/sdk/coreSchemas.ts L1347-L1780](file:///Users/kunalkumar/Desktop/src/entrypoints/sdk/coreSchemas.ts#L1347-L1780) |
| Other inline message types | Plan approval, compact boundary, rate-limit, API error, hook progress, task assignment — each a dedicated component. | [components/messages/](file:///Users/kunalkumar/Desktop/src/components/messages) |

### 2.2 OpenAI Codex (open source, `github.com/openai/codex`)

Two wire formats share one item model (`codex-rs/app-server-protocol`, `codex-rs/exec`):

- **`codex exec --json` (JSONL):** `thread.started {thread_id}`, `turn.started`, `item.started | item.updated | item.completed {item: {id, type, …}}`, `turn.completed {usage}`, `turn.failed`, `error`. Item types: `agent_message`, `reasoning`, `command_execution {command, aggregated_output, exit_code, status: in_progress|completed|failed}`, `file_change {changes[], status}`, `mcp_tool_call`, `web_search`, `todo_list {items[{text, completed}]}`, `error`. (Docs: <https://developers.openai.com/codex/noninteractive>, `codex-rs/exec/src/exec_events.rs`.)
- **`codex app-server` (JSON-RPC, powers the Codex desktop app + VS Code extension):** (README: <https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md>)
  - Lifecycle: `thread/started`, `turn/started`, `turn/completed {turn: {id, status: completed|interrupted|failed, error?}}`.
  - Items: `item/started`, `item/completed` with `ThreadItem` = `userMessage | agentMessage | reasoning {summary[], content[]} | commandExecution | fileChange | mcpToolCall | webSearch | imageView | enteredReviewMode | exitedReviewMode | contextCompaction`.
  - Deltas (per item id): `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/reasoning/summaryPartAdded` (new summary section), `item/reasoning/textDelta` (raw CoT, only if enabled), `item/commandExecution/outputDelta`, `item/fileChange/outputDelta`, `item/mcpToolCall/progress`.
  - Turn-level aggregates: `turn/plan/updated {explanation?, plan[{step, status: pending|inProgress|completed}]}`, `turn/diff/updated {diff}` (aggregated unified diff of the whole turn), `thread/tokenUsage/updated {total, last}` (incl. cached + reasoning tokens).
  - Approvals are **server→client requests** tied to an item: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` `{threadId, turnId, itemId, reason}`; the item stays `inProgress` until answered (`accept | acceptForSession | decline | cancel`).
  - Control: `turn/interrupt` (turn finalizes with `status: interrupted`), `turn/steer {expectedTurnId, input}` (inject input into the running turn), `thread/resume` / `thread/read` return the thread **with its turns and items** → replay uses the same item shapes as live.
- Desktop UX: reasoning summaries shown as collapsible bold-titled sections ("**Inspecting config** …"), "Worked for 1m 12s" collapsible turn header grouping all intermediate items, final agent message shown expanded, inline command cards with live output tail, per-turn diff summary card with "Review"/"Undo".

### 2.3 Google Antigravity (agy)

(<https://antigravity.google/docs>, Google Developers Blog launch post; observed product behaviour.)
- Agent panel renders a turn as interleaved **thinking blocks** (collapsible, "Thought for Ns"), **tool steps** (file view/edit, terminal command with live output and inline "Run / Reject" approval, browser actions), and **agent text**; long runs are wrapped in **task boundaries** (task name + status + summary that update live: `task_boundary` → progress row at the top of the turn).
- **Artifacts** (implementation plan, task list, walkthrough, screenshots/recordings) are first-class items in the stream with review/comment/"Proceed" affordances — i.e. approval is attached to an *item*, not a modal.
- File edits render inline as diff chips that open the review pane; terminal approvals render in-place where the command appears.
- Mid-turn user messages are queued and shown inline as the next user bubble when consumed.

### 2.4 Others (brief)

| Product | Relevant model | Source |
|---|---|---|
| **opencode** (sst) | `MessageV2` with typed **parts**: `text`, `reasoning {time:{start,end}}`, `tool {callID, state: pending → running {input, title, metadata} → completed {output, time} | error}`, `step-start`, `step-finish {tokens, cost}`, `patch`, `snapshot`, `agent`, `file`. Bus events `message.part.updated {part, delta?}`; parts persisted individually → identical replay. | `packages/opencode/src/session/message-v2.ts` (github.com/sst/opencode) |
| **GitHub Copilot agent mode (VS Code)** | Chat response parts: markdown, `progress`, tool invocation parts with "Run / Continue / Skip" inline confirmations, inline "edited file" pills with Keep/Undo, collapsed "Used N references". | VS Code `chatParticipant` / LM tools API docs |
| **Cursor** | Thinking collapsible "Thought for Ns"; tool rows (Read / Grep / Edit with mini diff, Run terminal with inline approve/skip); "Stop" leaves partial items; queued messages shown as chips above composer. | product behaviour |
| **Amp** | Thread = alternating assistant text + tool blocks; tool blocks collapsed by default with status glyph; subagent ("Task") results nested under the calling tool. | ampcode.com manual |
| **pi** (`pi-mono`) & **oh-my-pi** (`omp`) | `pi-agent-core` emits typed lifecycle events (`agent_start`, `turn_start`, `message_start/update/end`, `tool_execution_start/update/end`, `turn_end`, `agent_end`) over a durable JSONL session tree (`id`/`parentId`); explicit `steer` (drained at tool boundary) vs `followUp` (drained at `agent_end`) user message nodes. | `@mariozechner/pi-agent-core`, [docs/research/harnesses/pi.md](file:///Users/kunalkumar/Desktop/harness/docs/research/harnesses/pi.md) |
| **fx** (`vercel-labs/fx`) | `fx ask --stream-events` emits typed JSONL turn/tool events; `@ai-sdk/harness-fx` projects turns directly to AI SDK `UIMessage` part streams (`toUIMessageStream`). | `github.com/vercel-labs/fx`, [docs/research/harnesses/fx.md](file:///Users/kunalkumar/Desktop/harness/docs/research/harnesses/fx.md) |

### 2.5 Cross-product consensus

1. **Item = unit of rendering, persistence, and replay**, keyed by a stable id.
2. **Arrival order is display order** within a turn (no fixed section layout).
3. **Tool lifecycle is explicit** and includes queued/pending, awaiting-approval, running(+progress), success, error, rejected, cancelled.
4. **Reasoning is a timed item** (start/end → "Thought for Ns"), collapsed by default, summary vs raw distinguished.
5. **Approvals are attached to the item that needs them** and render inline (plus a global affordance).
6. **Turn footer/summary** carries duration, tokens, cost, retries; interrupted/failed status is a turn status, not a free-text system bubble.
7. **Subagent work nests** under the spawning tool call (`parent_tool_use_id`).
8. **Live and replay share one shape** (Codex `thread/read`, opencode parts, Claude JSONL transcript).

---

## 3. Braid today

### 3.1 Event schema ([types.ts L101-L326](file:///Users/kunalkumar/Desktop/harness/packages/core/src/types.ts#L101-L326))

Turn-related events: `turn.started|completed|failed|cancelled`, `text.delta {turnId, delta}`, `thinking.delta {turnId, delta}`, `tool.call_started {toolCallId, toolName, args}`, `tool.call_completed {ok, durationMs, resultPreview?, error?}`, `permission.requested|resolved {requestId}`, `plan.updated {steps}`, `diff.proposed {path, …}`, `context.updated`, `compaction.triggered`, `subagent.spawned|completed`, `session.queued`, `error`. `HarnessEvent` itself carries no per-session `seq` (though `GatewayServer` wraps outbound SSE/WS frames with a global `eventId` at [server.ts L3430-L3568](file:///Users/kunalkumar/Desktop/harness/packages/gateway/src/server.ts#L3430-L3568)), no item/step ids, no message ids on deltas, no tool progress, and no retry event.

### 3.2 Engine emission ([agent-engine.ts](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts))

- Text deltas only carry `turnId` ([L2210-L2222](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts#L2210-L2222)); reasoning deltas likewise ([L2274-L2283](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts#L2274-L2283)). Step boundaries are not signalled.
- Leaked-tool-call prefix buffering delays the first text delta (fine), but nothing tells the UI "a model call is in flight / waiting for first token".
- Persisted assistant message contains only plain `text` on the final no-tool step ([L1871-L1882](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts#L1871-L1882)) and `text` + `tool-call` parts on tool steps ([L1885-L1917](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts#L1885-L1917)) — **reasoning is dropped** in both branches (`executeSingleStep` emits `thinking.delta` at [L2274-L2283](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts#L2274-L2283) without accumulating reasoning blocks, even though [server.ts L4629-L4630](file:///Users/kunalkumar/Desktop/harness/packages/gateway/src/server.ts#L4629-L4630) already checks `part.type === "reasoning"` on read).
- Steer messages drained at tool boundaries are persisted but **no event is emitted** ([L1962-L1987](file:///Users/kunalkumar/Desktop/harness/packages/core/src/agent-engine.ts#L1962-L1987)).
- AI SDK `maxRetries` retries silently; `turn.failed.recoverable` is the only retry signal.
- `ToolContext.emit` exists ([types.ts L98](file:///Users/kunalkumar/Desktop/harness/packages/core/src/types.ts#L98)) but there is no event type for tool progress/output streaming.

### 3.3 Desktop reducer ([App.tsx handleHarnessEvent L507-L993](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/App.tsx#L507-L993))

- `turn.started` creates one `asst-${turnId}` message; `text.delta` appends to `.text`, `thinking.delta` appends to `.thinking`, `tool.call_*` upserts into `.toolCalls[]` (L510-L819).
- Events for non-active sessions are dropped (`if (ev.sessionId !== activeSessionRef.current) break;` at [L557, L568, L667, L699, L746](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/App.tsx#L557)) → switching threads mid-turn loses live state until a refetch, which only contains persisted (completed-step) content. Meanwhile [daemon-client.ts L254-L345, L380-L413](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/lib/daemon-client.ts#L254-L345) discards SSE `id:` headers in its token-authenticated `fetch` stream, never reconnects with `Last-Event-ID`/`lastEventId`, and ignores WS `{type:"event", eventId, event}` frames — leaving `GatewayServer`'s existing replay buffer ([server.ts L3466-L3568, L3709-L3731](file:///Users/kunalkumar/Desktop/harness/packages/gateway/src/server.ts#L3466-L3568)) unused by Desktop.
- `turn.cancelled` does not settle running tool cards (only `completed`/`failed` do).
- `permission.requested` → single global `pendingPermission` modal (L950-L977); `diff.proposed` → `diffs` keyed by path for the WorkingSetBar (L820-L840); `subagent.*` → separate inbox (L924-L948); `compaction.triggered` and `error` not rendered in chat at all.

### 3.4 Rendering ([AgentChatPane.tsx L491-L578](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/AgentChatPane.tsx#L491-L578), [ToolActivityGroup.tsx](file:///Users/kunalkumar/Desktop/harness/apps/desktop/src/components/ToolActivityGroup.tsx))

- One `<article>` per message; inside an assistant card the order is hard-coded: `ThinkingBlock` → `ToolActivityGroup` → markdown text.
- `ThinkingBlock` is a plain toggle with no timing/live state; `ToolActivityGroup` groups consecutive read-only tools (`READ_ONLY_TOOL_NAMES`) into a "read group" and shows other tools as cards with `running|completed|failed` and a truncated `output`.
- Plan is pinned at top of the scroll area (not in the turn); usage is `in/out` tokens in the header only when `showTokenUsage`.
- Autoscroll is keyed on `messages.length` + last text only — tool/thinking growth doesn't scroll.

### 3.5 Persistence & replay ([server.ts extractTranscriptMessages L4534+](file:///Users/kunalkumar/Desktop/harness/packages/gateway/src/server.ts#L4534))

- `GET /api/sessions/:id/messages` rebuilds `ChatMessageItem`s from the session tree: consecutive assistant entries are **merged into one item** (`prev.text + "\n\n" + text`, tools concatenated), tool status is only `completed|failed`, no durations, no usage, no diffs, no approvals, no thinking (since not persisted), no interruption marker.
- Live and replay shapes differ (live text has no `\n\n` between steps; replay does) → visible "jump" on reload.

---

## 4. Gap list

Severity: **P0** = visibly wrong / data loss, **P1** = parity feature missing, **P2** = polish.

| # | Gap | Where | Sev | Reference behaviour |
|---|---|---|---|---|
| G1 | No item ids; all text of a turn merged into one card → **text/tool interleaving lost**; fixed render order thinking→tools→text misrepresents what happened. | types.ts, App.tsx L567, AgentChatPane L531-L575 | P0 | CC `normalizeMessages`, Codex `item/*`, opencode parts |
| G2 | Multi-step text concatenated **without separator** live (`existing.text + ev.delta`) but with `\n\n` on replay → glued sentences + reload jump. | App.tsx L584 vs server.ts L4649 | P0 | per-item text |
| G3 | **Reasoning not persisted** → thinking vanishes on reload; no start/end timing → no "Thought for Ns"; no summary vs raw distinction; multiple reasoning blocks merged. | agent-engine L1871-L1917, L2274-L2283, App.tsx L556 | P0 | CC thinking blocks + `thought for Ns`; Codex `reasoning.summary[]` + `summaryPartAdded` |
| G4 | No **step/model-call boundaries** or "waiting for first token" state; retries silent. | agent-engine | P1 | CC `system/api_retry`, spinner modes; opencode `step-start/finish` |
| G5 | Tool lifecycle limited to running/completed/failed — no **pending/queued** (args streaming), **awaiting_approval**, **rejected**, **cancelled**; cancel leaves cards spinning. | types.ts, App.tsx L628 | P0 | CC queued/waiting-for-permission/rejected; opencode `pending→running→completed|error` |
| G6 | **No streaming tool output/progress** (exec stdout, long reads, MCP progress); only `resultPreview` at end. | types.ts (no event), ToolContext.emit unused for this | P1 | Codex `commandExecution/outputDelta`, CC `tool_progress` + `renderToolUseProgressMessage` |
| G7 | Tool args not streamed (no partial-input display while the model writes a big edit). | engine `tool-input-delta` ignored | P2 | CC streaming tool uses |
| G8 | **Approvals are a global modal**, not inline at the tool card; only one pending at a time; no "allow for session" in-stream record. | App.tsx L950-L987 | P1 | Codex item-scoped requestApproval; agy/Copilot inline Run/Skip |
| G9 | **Diffs not inline**: `diff.proposed` lacks `toolCallId`, keyed by path only → can't show the edit's diff under its tool card; later edits to same path overwrite earlier. | types.ts L279-L289, App.tsx L820 | P1 | Codex `fileChange` item + `turn/diff/updated`; Cursor/Copilot inline diff pills |
| G10 | **Plan not in turn timeline** (pinned only; no history of plan revisions; cleared on turn start). | App.tsx L514, L534 | P2 | Codex `turn/plan/updated` rendered inline; agy task list artifact |
| G11 | **Steering/queued messages invisible** until reload (persisted, no event); `session.queued` only reports depth. | agent-engine L1962-L1987 | P1 | Codex `turn/steer` → userMessage item; Cursor queued chips |
| G12 | **Interrupt/fail are free-text system bubbles**; turn status not structured; empty assistant card deleted. | App.tsx L628-L697 | P1 | Codex `turn.status: interrupted`, CC interrupt marker |
| G13 | **Subagents not nested** in the turn (no `parentToolCallId`/`turnId` on `subagent.*`). | types.ts L217-L232 | P1 | CC `parent_tool_use_id`, Amp nested Task |
| G14 | Compaction, `error` events, hook activity **not rendered** in chat. | App.tsx default branch | P2 | CC compact boundary, hook progress |
| G15 | **Client ignores gateway replay cursor & drops non-active session events**: `GatewayServer` has `eventId` + `replayBuffer`/SQLite `listEventsSince`, but `HarnessEvent` has no `seq`, `DaemonClient` drops SSE `id:` / WS `event` frames with no reconnect loop, and `App.tsx` drops background-thread events. | types.ts L102, daemon-client.ts L254-L345, App.tsx L557 | P0 | Codex `thread/resume`; CC JSONL transcript |
| G16 | Replay shape ≠ live shape (merged items, no durations/status/usage). | server.ts L4534 | P0 | single item model |
| G17 | Per-turn **duration/tokens/cost/retries footer** missing (only optional in/out in header; cost lives in composer telemetry). | AgentChatPane L508 | P2 | CC `result`, Codex "Worked for 1m", opencode `step-finish.cost` |
| G18 | Autoscroll ignores tool/thinking growth; no "stick to bottom unless user scrolled" logic. | AgentChatPane L266-L270 | P2 | all |
| G19 | Read-grouping is name-based (`READ_ONLY_TOOL_NAMES`) and spans the entire turn's tools even if text separated them. | ToolActivityGroup L16-L52 | P2 | CC `isSearchOrReadCommand` + group only adjacent items |

---

## 5. Proposed protocol: Harness Turn Items v2

### 5.1 Principles

1. **One envelope, monotonic `seq` per session** (assigned by the gateway EventBus) → resumable streams (`?sinceSeq=`), idempotent client reducers.
2. **Items are the unit** of render, persistence, and replay. Every item has `itemId` (ULID), `turnId`, `ordinal` (position within turn), `kind`, `status`.
3. **Deltas are item-scoped**; completion events carry the **full final item** (so a client that missed deltas is still correct).
4. **Turn-level aggregates** (plan, turn diff, usage) are separate events *and* are snapshotted into items so they appear in the timeline.
5. Fail-closed / KV-cache invariants untouched: this is a presentation + transcript layer; model messages remain as today.

### 5.2 Envelope

```ts
interface HarnessEventEnvelopeV2 {
  v: 2;
  seq: number;              // per-session monotonic, gap-free
  sessionId: SessionId;
  turnId?: TurnId;
  itemId?: string;          // present on item.* events
  parentItemId?: string;    // subagent nesting: the spawning tool_call item
  timestamp: number;
}
```

### 5.3 Turn & step events

| Event | Payload | Notes |
|---|---|---|
| `turn.started` | `{ userItemId, modelId, effort?, channel }` | user_message item is emitted right after with `ordinal: 0` |
| `step.started` | `{ stepIndex, requestId }` | one model call; UI shows "Waiting for model…" until first delta |
| `step.retrying` | `{ stepIndex, attempt, maxRetries, delayMs, errorStatus?, message }` | from AI SDK retry hook / own retry wrapper |
| `step.completed` | `{ stepIndex, finishReason, usage: TokenUsage, costUsd? }` | |
| `turn.completed` | `{ status: "completed" \| "interrupted" \| "failed", error?: {message, code?, recoverable}, usage, costUsd, durationMs, apiDurationMs, stepCount, retryCount }` | replaces `turn.cancelled`/`turn.failed` (kept via adapter) |
| `turn.plan_updated` | `{ itemId, steps: PlanStepItem[], explanation? }` | also upserts a `plan` item |
| `turn.diff_updated` | `{ unifiedDiff, files: {path, additions, deletions}[] }` | aggregated turn diff for the WorkingSetBar / turn summary card |
| `turn.usage_updated` | `{ last: TokenUsage, total: TokenUsage, contextWindow, utilizationPct, costUsd }` | supersedes `context.updated` |

### 5.4 Item events

| Event | Payload |
|---|---|
| `item.started` | `{ item: TurnItem }` (status `in_progress` or `pending`) |
| `item.delta` | `{ itemId, field: "text" \| "summary" \| "raw" \| "output" \| "argsJson", delta: string, partIndex?: number, stream?: "stdout" \| "stderr" }` |
| `item.updated` | `{ itemId, patch: Partial<TurnItem> }` (status transitions, progress, title) |
| `item.completed` | `{ item: TurnItem }` (final, authoritative) |

### 5.5 Item kinds

```ts
type ItemStatus =
  | "pending" | "awaiting_approval" | "in_progress"
  | "completed" | "failed" | "rejected" | "cancelled";

interface ItemBase {
  itemId: string; turnId: TurnId; ordinal: number; stepIndex?: number;
  parentItemId?: string; status: ItemStatus; startedAt: number; endedAt?: number;
}

type TurnItem =
  | (ItemBase & { kind: "user_message"; text: string; attachments?: string[];
                  origin: "prompt" | "steer" | "queued_follow_up" })
  | (ItemBase & { kind: "agent_message"; text: string; final?: boolean })
  | (ItemBase & { kind: "reasoning"; summary: string[]; raw?: string;
                  redacted?: boolean; durationMs?: number })
  | (ItemBase & { kind: "tool_call"; toolCallId: ToolCallId; toolName: string;
                  toolKind: "read" | "search" | "edit" | "exec" | "web" | "mcp"
                          | "agent" | "canvas" | "other";
                  title?: string;            // "Read src/App.tsx", "Run bun test"
                  args: Record<string, unknown>;
                  output?: string;           // streamed tail (bounded, e.g. 64KB)
                  outputTruncated?: boolean; resultRef?: string; // offloaded artifact
                  exitCode?: number; error?: string;
                  approval?: { requestId: string; reason?: string;
                               decision?: PermissionDecision; scope?: "once" | "session" };
                  diff?: { path: string; unifiedDiff: string; hunks: DiffHunk[];
                           additions: number; deletions: number } })
  | (ItemBase & { kind: "plan"; steps: PlanStepItem[]; explanation?: string; revision: number })
  | (ItemBase & { kind: "subagent"; childSessionId: SessionId; role: string;
                  summary?: string; usage?: TokenUsage })
  | (ItemBase & { kind: "compaction"; tier: "micro" | "auto" | "handoff";
                  tokensBefore: number; tokensAfter: number })
  | (ItemBase & { kind: "canvas"; canvasId: string; title: string; entrypoint: CanvasEntrypoint })
  | (ItemBase & { kind: "notice"; level: "info" | "warning" | "error";
                  code?: string; message: string })       // retries, hook output, errors
  | (ItemBase & { kind: "checkpoint"; checkpointId: string; commitHash?: string });
```

### 5.6 Tool call state machine

```mermaid
stateDiagram-v2
    [*] --> pending: item.started (args streaming)
    pending --> awaiting_approval: permission required
    pending --> in_progress: auto-allowed
    awaiting_approval --> in_progress: approved
    awaiting_approval --> rejected: denied
    in_progress --> completed: ok
    in_progress --> failed: error
    pending --> cancelled: turn interrupted
    awaiting_approval --> cancelled: turn interrupted
    in_progress --> cancelled: turn interrupted
    completed --> [*]
    failed --> [*]
    rejected --> [*]
    cancelled --> [*]
```

Invariant: on `turn.completed` the engine must emit `item.completed` for **every** non-terminal item (status `cancelled` if interrupted, `failed` if turn failed) — the client never has to guess (fixes G5's spinning cards).

### 5.7 Example turn sequence (text → tool w/ approval → text, with steer)

```mermaid
sequenceDiagram
    participant U as Desktop UI
    participant G as Gateway (seq, ring buffer)
    participant E as AgentEngine
    participant T as ToolExecutor
    U->>G: POST /sessions/:id/turns {prompt}
    G->>E: run turn
    E-->>G: turn.started (seq 101)
    E-->>G: item.started user_message ord0 (102)
    E-->>G: step.started step0 (103)
    E-->>G: item.started reasoning ord1 (104)
    E-->>G: item.delta reasoning summary x N (105..)
    E-->>G: item.completed reasoning durationMs=4200
    E-->>G: item.started agent_message ord2
    E-->>G: item.delta text x N
    E-->>G: item.completed agent_message
    E-->>G: item.started tool_call ord3 status=pending
    E-->>G: item.delta argsJson x N
    E->>T: execute(edit)
    T-->>G: item.updated status=awaiting_approval approval.requestId
    G-->>U: (all events forwarded with seq)
    U->>G: POST /permissions/:requestId {allow, scope}
    T-->>G: item.updated status=in_progress approval.decision
    T-->>G: item.delta output (stdout)
    T-->>G: item.completed tool_call diff{...}
    E-->>G: turn.diff_updated
    E-->>G: step.completed step0 usage
    U->>G: POST /sessions/:id/steer {text}
    E-->>G: item.completed user_message ord4 origin=steer
    E-->>G: step.started step1
    E-->>G: item.started agent_message ord5 ... item.completed
    E-->>G: step.completed step1
    E-->>G: turn.completed status=completed usage cost durationMs
    Note over U,G: Reconnect: GET /sessions/:id/events?sinceSeq=N replays from ring buffer,<br/>else GET /sessions/:id/turns returns persisted items (same shapes)
```

### 5.8 Engine mapping (AI SDK `fullStream` → items)

| AI SDK part | v2 emission |
|---|---|
| `start-step` | `step.started` |
| `reasoning-start` / `reasoning-delta` / `reasoning-end` | `item.started reasoning` / `item.delta field=summary` (or `raw` when provider marks raw) / `item.completed` with `durationMs` |
| `text-start` / `text-delta` / `text-end` | new `agent_message` item per text block (after leaked-call prefix resolution) |
| `tool-input-start` / `tool-input-delta` | `item.started tool_call status=pending` / `item.delta field=argsJson` |
| `tool-call` | `item.updated args` (final) |
| executor permission gate | `item.updated awaiting_approval` (+ legacy `permission.requested` with `itemId`) |
| executor start / `ToolContext.emit` progress / finish | `item.updated in_progress` / `item.delta field=output` / `item.completed` (with `diff` for edit tools, `resultRef` when offloaded) |
| `finish-step` | `step.completed` |
| retry (wrap `maxRetries` in own loop or SDK hook) | `step.retrying` + `notice` item |
| steer drain (L1962) | `item.completed user_message origin=steer` |
| abort | close all open items `cancelled`, `turn.completed status=interrupted` |

### 5.9 Persistence & replay

- **Store items, not just model messages.** Append a `turn_item` entry type to the session tree (alongside existing `message` entries, which stay the model's source of truth and remain byte-stable) containing the final `TurnItem` on each `item.completed`. Reasoning text is persisted here even if not re-sent to the model.
- **New & extended endpoints:** `GET /api/sessions/:id/turns?before=&limit=` → `{ turns: [{ turnId, status, usage, costUsd, durationMs, items: TurnItem[] }] }`; extend `GatewayServer`'s existing `replayBuffer` + SQLite `listEventsSince` ([server.ts L1489-L1545, L3466-L3537, L3800-L3835](file:///Users/kunalkumar/Desktop/harness/packages/gateway/src/server.ts#L3466-L3537)) with per-session `seq` (`GET /api/sessions/:id/events?sinceSeq=` + SSE `Last-Event-ID` + WS `room.resume`), returning `410` when the cursor precedes the retained window so `DaemonClient` falls back cleanly to `/turns`.
- **Legacy sessions:** `/turns` synthesizes items from the old `message` entries (one item per content part, preserving order) so old threads still render with interleaving.
- **Client keeps per-session item stores** (not only the active session) so switching threads mid-turn is lossless; persistent WS/SSE connection is unchanged (AGENTS.md invariant).

### 5.10 Backward compatibility

- Phase 1: engine emits v2 events; an adapter in the gateway derives the legacy events (`text.delta`, `tool.call_*`, `turn.cancelled`, …) so web/channels keep working. Desktop switches to a `turnItemsReducer` keyed `sessionId → turnId → itemId`.
- Phase 2: channels (Slack/Telegram) consume `item.completed agent_message final=true` instead of concatenating deltas.
- Phase 3: remove legacy events.

---

## 6. Rendering spec (Desktop agent panel)

### 6.1 Structure

```
TurnBlock (turnId)
├── UserBubble (user_message ord0)
├── TurnHeader: status glyph · "Working… 0:42" | "Worked for 1m 12s" · [collapse intermediate]
├── Items in ordinal order:
│   ├── ReasoningRow       "Thinking…" (live timer)  → "Thought for 4s" ▸ (collapsed)
│   ├── AgentText          markdown, streams; caret while in_progress
│   ├── ToolGroup          adjacent read/search tool_calls → "Read 5 files, searched 2 patterns" ▸
│   ├── ToolCard           exec/edit/web/mcp: title, status, live output tail, inline diff, approval
│   ├── PlanCard           inline revision ("Plan updated · 3/7") + pinned latest copy
│   ├── SteerBubble        user_message origin=steer, smaller, "sent while running"
│   ├── SubagentCard       nested child items (collapsed, live last-action line)
│   └── Notice             retry "Retrying in 4s (2/5)…", compaction boundary, errors
└── TurnFooter: tokens in/out (cached) · $cost · steps · retries · [Undo turn] [Review N files]
```

### 6.2 Rules

1. **Order = `ordinal`.** Never re-sort by kind. Tool results render inside their tool card (by `toolCallId`), so parallel completion order doesn't matter (CC `reorderMessagesInUI` equivalent is implicit).
2. **Grouping** only merges *adjacent* items of `toolKind ∈ {read, search}` (no intervening text/reasoning). Group header counts by kind; expands to individual rows. Grouping uses `toolKind` from the tool registry, not a hard-coded name set.
3. **Reasoning:** live = shimmering "Thinking…" + elapsed timer, body streams when expanded; completed = "Thought for Ns" collapsed (setting `showThinkingTraces` controls default-expand, not visibility of the row). Summary sections (`summary[]`) render as bold titles; `raw` shown only behind "Show raw". Redacted → "Thinking (redacted)".
4. **Tool card states:** pending (dim dot, "Preparing edit…" + streamed args size), awaiting_approval (amber, inline **Allow once / Allow for session / Deny** + reason; also mirrored as a composer banner and OS notification), in_progress (spinner + elapsed + last 5 output lines), completed (✓ + duration, collapsed output), failed (✗ + error expanded), rejected ("Denied by user"), cancelled ("Interrupted").
5. **Edits:** tool_call with `diff` shows `path +a −d` and a 6-line mini diff; click opens review pane; per-hunk accept/reject stays in review pane (existing `diff.hunk_resolved`).
6. **Final answer emphasis:** when turn completes, intermediate items (reasoning, tool groups, interim agent text) may collapse under the TurnHeader ("Worked for 1m 12s ▸") and the last `agent_message` stays expanded (Codex desktop pattern). User preference: `collapseIntermediateSteps` (default on for long turns > N items).
7. **Interrupted / failed** turns: TurnHeader shows status chip; error renders as `notice level=error` with "Retry" if `recoverable`. No empty assistant card deletion needed — empty turns simply have no agent items.
8. **Autoscroll:** stick-to-bottom while the user is within 48px of bottom; observe content size (ResizeObserver) not `messages.length`; show "↓ New activity" pill otherwise.
9. **Performance:** item components memoized by `(itemId, revision)`; deltas batched per animation frame in the reducer; virtualize turns beyond the last ~6 (existing `is-deferred`).
10. **Accessibility:** status changes announced via `aria-live="polite"` on TurnHeader only (not every delta).

### 6.3 Desktop type sketch

```ts
interface TurnView {
  turnId: TurnId; status: "running" | "completed" | "interrupted" | "failed";
  startedAt: number; endedAt?: number;
  items: TurnItem[];              // sorted by ordinal
  usage?: TokenUsage; costUsd?: number; retryCount: number; stepCount: number;
}
type SessionTimeline = { lastSeq: number; turns: TurnView[] };
```

---

## 7. Gap → fix mapping (for planner)

| Gap | Fix in this proposal |
|---|---|
| G1, G2, G19 | item ids + ordinal; one `agent_message` per text block; adjacency-only grouping |
| G3 | `reasoning` item with timing, persisted as `turn_item` |
| G4, G17 | `step.*`, `step.retrying`, `turn.completed` metrics, TurnFooter |
| G5, G12 | explicit `ItemStatus` + close-all-open-items invariant + structured turn status |
| G6, G7 | `item.delta field=output|argsJson`; wire `ToolContext.emit` |
| G8 | `awaiting_approval` on the tool item + inline controls |
| G9 | `tool_call.diff` + `turn.diff_updated` |
| G10 | `plan` item revisions inline + pinned latest |
| G11 | `user_message origin=steer` emitted at drain time |
| G13 | `parentItemId` on child-session events; `subagent` item |
| G14 | `compaction` / `notice` / `checkpoint` items |
| G15, G16 | envelope `seq`, `/events?sinceSeq`, `/turns` with identical item shapes; per-session client stores |
| G18 | ResizeObserver stick-to-bottom |

## 8. Suggested implementation order

1. Types + envelope `seq` in EventBus (core) and v2→legacy adapter (gateway). 2. Engine emission per §5.8 incl. close-all invariant and steer echo. 3. `turn_item` persistence + `/turns` + `/events?sinceSeq` (with legacy synthesis). 4. Desktop `turnItemsReducer` + per-session stores. 5. New renderers (ReasoningRow, ToolCard states, inline approval, inline diff, TurnHeader/Footer). 6. Tool output streaming for `exec`/MCP. 7. Retire legacy events.

Verification per AGENTS.md: `NO_PROXY=localhost,127.0.0.1 bun test`, `bun run typecheck`, desktop/web typecheck+build; add reducer unit tests replaying recorded v2 event logs (live vs `/turns` snapshot must render identically).
