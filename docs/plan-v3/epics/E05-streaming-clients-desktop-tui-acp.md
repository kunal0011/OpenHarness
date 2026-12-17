# Epic E05 — Streaming Clients: Reconnecting `DaemonClient`, Interleaved Renderers, TUI & ACP

> **Phase:** Phase 1 — Unified Typed Turn-Item Streaming & Cross-Channel Replay  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 4 (`V3-E05-S01` .. `V3-E05-S04`)  
> **Estimated Effort:** 3× `M`, 1× `S`  
> **Prerequisites:** `E04` (Turn Items v2 protocol, `LocalSqliteStorageAdapter` replay, `/turns` endpoint)  
> **Exit Gate:** Desktop connects over a single persistent auto-reconnecting stream tracking per-session `lastSeq` (`?sinceSeq=`) and per-session `turnItemsReducer` stores; live and reloaded turns render identically in chronological arrival order with inline thinking, inline approvals, inline diffs, hover TurnFooter, and sticky ResizeObserver scroll; TUI, JSON-RPC, and ACP consume Turn Items v2 directly.

---

## 1. Objective & Out-of-Scope

### Objective
Upgrade every user-facing stream client (`apps/desktop`, Ink TUI, JSON-RPC, and ACP) to consume **Harness Turn Items v2** directly—eliminating dual SSE+WS deserialization, background-thread event drops, out-of-order *thinking→tools→text* rendering, and global approval modal blocking.

### Out-of-Scope
- Terminal `CommandCard` ANSI streaming and `PtyHost` dock integration (`E07` — `E05-S02` builds the base `ToolCard` slot `CommandCard` plugs into).
- Global OKLCH CSS tokens, theme generator, and full chrome removal (`E08`, `E09` — `E05` focuses on the turn timeline data model and structural item components).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `02-G15`, `02-G16`, `AUD-P1-01` | `P0`/`P1` | `DaemonClient` opens `/ws` + `/event` simultaneously (double-serializing deltas), drops SSE `id:`, never auto-reconnects, and ignores WS `event` frames; `App.tsx` drops all events when `ev.sessionId !== activeSessionRef.current`. | `apps/desktop/src/lib/daemon-client.ts:211-420`; `apps/desktop/src/App.tsx:557, 1002`; `packages/gateway/src/server.ts:3539-3568` | `V3-E05-S01` |
| `02-G1`, `02-G2`, `02-G3`, `02-G8`, `02-G9`, `02-G11`, `02-G12`, `02-G13` | `P0`/`P1` | Fixed *thinking→tools→text* card loses interleaving; reasoning lacks live timer & summary/raw split; approvals use global modal instead of inline card; diffs lack inline preview; steering & structured turn status missing; subagents not nested. | `apps/desktop/src/App.tsx:556-588, 628-697, 820-987`; `apps/desktop/src/components/AgentChatPane.tsx:491-578` | `V3-E05-S02` |
| `02-G7`, `02-G10`, `02-G14`, `02-G17`, `02-G18`, `02-G19` | `P2` | Partial tool args hidden; plan revisions not inline; compaction/notice/checkpoint hidden; missing TurnFooter (`tokens/cost/steps/retries`); autoscroll ignores ResizeObserver tool/thinking growth; tool grouping spans entire turn by hardcoded names instead of adjacency + `toolKind`. | `apps/desktop/src/components/AgentChatPane.tsx:266-270, 508`; `apps/desktop/src/components/ToolActivityGroup.tsx:16-52`; `apps/desktop/src/App.tsx:514, 534` | `V3-E05-S03` |
| `02-§8` Step 7, `02-§5.10` | `P1`/`P2` | Ink TUI, `JsonRpcServer`, and `AcpAdapter` still consume legacy flat events (`text.delta`, `tool.call_*`), blocking removal of `v2-legacy-adapter.ts`. | `packages/channels/src/cli/App.tsx:1-200`; `packages/channels/src/rpc/json-rpc-server.ts:1-220`; `packages/channels/src/acp/acp-adapter.ts:1-200` | `V3-E05-S04` |

---

## 3. Technical Architecture & Contracts

### 3.1 Single Persistent `DaemonClient` + Per-Session `turnItemsReducer`
```ts
export interface TurnView {
  turnId: string;
  status: "running" | "completed" | "interrupted" | "failed";
  startedAt: number;
  endedAt?: number;
  items: TurnItem[]; // strictly ordered by ordinal
  usage?: TokenUsage;
  costUsd?: number;
  retryCount: number;
  stepCount: number;
  error?: { message: string; code?: string; recoverable?: boolean };
}

export interface SessionTimelineState {
  lastSeq: number;
  turns: TurnView[];
  status: "idle" | "running" | "needs_input" | "failed" | "done_recent";
}
```
- `DaemonClient` maintains **one persistent WebSocket** carrying bidirectional RPC + multiplexed v2 event frames (falling back to SSE only if WS is blocked), with exponential backoff (`250ms` -> `1s` -> `2s` -> `5s`), `sinceSeq` replay cursor per subscribed/active session, and automatic `GET /api/sessions/:id/turns` sync on `410 GONE` or stale reconnect (`AGENTS.md` invariant).
- `turnItemsReducer` batches `item.delta` updates per animation frame (`requestAnimationFrame` coalescing) across `Map<SessionId, SessionTimelineState>` so switching threads never drops background tokens or triggers redundant full reloads.

---

## 4. Atomic Stories

### `V3-E05-S01`: Single Reconnecting `DaemonClient` & Per-Session `turnItemsReducer` Store
- **User Story:** As a Desktop user switching between running threads or waking my laptop from sleep, I want background threads to keep streaming losslessly and missed events to replay automatically without duplicate bubbles.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `02-G15`, `02-G16`, `AUD-P1-01`
- **Dependencies:** `V3-E04-S03`
- **Exact Files Touched:**
  - `apps/desktop/src/lib/turn-items-reducer.ts` `[NEW]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/lib/types.ts` `[EXISTING]`
  - `apps/desktop/src/App.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Remove simultaneous SSE `/event` + `/ws` double subscription in `DaemonClient` (`daemon-client.ts:211-345`); consolidate onto a single persistent WebSocket with jittered exponential backoff reconnect, connection health status emitter (`connected | reconnecting | offline`), and `?sinceSeq=` (with automatic `/turns` snapshot fetch on `410`).
  2. Create pure, unit-testable `turnItemsReducer` (`apps/desktop/src/lib/turn-items-reducer.ts`) keyed by `sessionId -> turnId -> itemId`, storing `SessionTimelineState` for **all** active/cached sessions in the workspace (not only `activeSessionId`), deduplicating by `seq <= state.lastSeq`.
  3. Wire `App.tsx` to update per-session timeline state regardless of active tab selection and expose per-thread live status (`running`, `needs_input`, `done_recent`, `failed`) for Sidebar glyphs.
- **Pitfalls & Invariants:** Strictly honor `AGENTS.md`: single persistent WS connection across thread switches, zero duplicate assistant turn bubbles on replay/reconnect, and zero event drops for non-active threads.
- **Testable Acceptance Criteria:**
  - Unit replay test feeding live v2 events through `turnItemsReducer` matches `GET /api/sessions/:id/turns` snapshot deeply.
  - Dropping 5 events and reconnecting with `sinceSeq` recovers exact state with zero duplicate `TurnBlock`s or `TurnItem`s.
  - Thread B continues accumulating `TurnItem`s in memory while Thread A is focused; switching to Thread B renders complete progress immediately.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck`

### `V3-E05-S02`: Interleaved `TurnBlock`, `ThinkingBlock`, Inline `ApprovalCard`, Inline Diffs & Nested Subagent UI
- **User Story:** As a user reading an agent's work, I want thoughts, text, tool calls, inline diffs, steering messages, and approval prompts rendered in exact chronological order with collapsed-by-default thinking and zero blocking global modals for the active thread.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `02-G1`, `02-G2`, `02-G3`, `02-G8`, `02-G9`, `02-G11`, `02-G12`, `02-G13`
- **Dependencies:** `V3-E05-S01`, `V3-E04-S04`, `V3-E02-S04`
- **Exact Files Touched:**
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW]`
  - `apps/desktop/src/components/ThinkingBlock.tsx` `[NEW]`
  - `apps/desktop/src/components/ApprovalCard.tsx` `[NEW]`
  - `apps/desktop/src/components/AgentChatPane.tsx` `[EXISTING]`
  - `apps/desktop/src/components/ToolActivityGroup.tsx` `[EXISTING]`
  - `apps/desktop/src/components/ApprovalModal.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `TurnBlock.tsx` iterating `turn.items` strictly in `ordinal` order inside a single turn container (`TurnHeader` showing `"Waiting for model..."` / `"Working... 0:42"` / `"Worked for Ns"` -> ordered items -> `TurnFooter`).
  2. Create `ThinkingBlock.tsx` supporting live shimmering last-line preview + elapsed timer while running, collapsing to `"Thought for Ns ▸"` on completion (`showThinkingTraces` setting controls default-expand; bold `summary[]` headings + raw toggle + `"Thinking (redacted)"` state).
  3. Create inline `ApprovalCard.tsx` rendered directly under `awaiting_approval` `tool_call` items (with `Approve ↵`, `Deny esc`, `"Always allow <prefix>"` scope checkbox); reserve `ApprovalModal.tsx` strictly for **background/non-visible session** approval requests.
  4. Render inline mini diff preview (`path +a -d`, 6-line excerpt, click opens Inspector Changes tab), `SteerBubble` (`origin="steer"`, `"sent while running"`), structured `TurnHeader` interrupted/failed error + Retry button, and collapsible nested `SubagentCard` keyed by `parentItemId`.
- **Pitfalls & Invariants:** Memoize `TurnItem` sub-components by `(itemId, status, text.length, output?.length)` so streaming tokens in the active item do not re-render earlier Markdown/diff blocks.
- **Testable Acceptance Criteria:**
  - Interleaved turn `[reasoning, agent_message, tool_call, agent_message]` renders in exact `0, 1, 2, 3` order cleanly.
  - Permission prompt on the active thread renders inline in `ApprovalCard` (no blocking overlay modal) and resolves via `POST /api/permissions/:requestId` with `scope`.
  - Background thread permission still surfaces an accessible alert without hijacking the active thread's timeline.
- **Verification Commands:**
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E05-S03`: Turn Polish — Partial Args Preview, Inline Plan/Notice Cards, `TurnFooter`, Sticky `ResizeObserver` & Adjacency Grouping
- **User Story:** As a user tracking long turns, I want live partial-arg indicators, inline compaction/retry notices, per-turn cost/token footers, smart stick-to-bottom autoscroll that stops fighting me when I scroll up, and clean adjacent read/search grouping.
- **Severity & Size:** `P2` | `S`
- **Source Gap IDs:** `02-G7`, `02-G10`, `02-G14`, `02-G17`, `02-G18`, `02-G19`
- **Dependencies:** `V3-E05-S02`
- **Exact Files Touched:**
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in V3-E05-S02]`
  - `apps/desktop/src/components/AgentChatPane.tsx` `[EXISTING]`
  - `apps/desktop/src/components/ToolActivityGroup.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Render `pending` `tool_call` states with streaming `argsJson` byte progress (`"Preparing edit (2.4 KB)..."`).
  2. Render `plan` revisions inline (`"Plan updated · 3/7"`) while pinning only the latest active plan above `SmartComposer`, plus inline `Notice` pills for `step.retrying`, `compaction` boundaries, and `checkpoint` markers.
  3. Add hover/expandable `TurnFooter` (`tokens in/out/cached`, `$cost`, `steps`, `retries`, *Undo turn*, *Review N files*).
  4. Replace `messages.length` scroll hook in `AgentChatPane.tsx:266-270` with container `ResizeObserver` (`scrollTop` inside `.messages-scroll`, sticking within 48px of bottom, showing `"↓ New activity"` pill when scrolled up — preserving `overflow: clip` invariant).
  5. Update `ToolActivityGroup.tsx:16-52` to group **only consecutive** items where `item.toolKind === "read" || item.toolKind === "search"` without crossing intervening text or reasoning blocks.
- **Pitfalls & Invariants:** Never use `scrollIntoView()` on Allotment panels (`2828741` scroll-jump regression invariant); always mutate `.messages-scroll.scrollTop` directly.
- **Testable Acceptance Criteria:**
  - Unit test on adjacency grouper proves `[read, grep, agent_message, read]` forms **two** groups around the prose block instead of collapsing all 3 tools before text.
  - Scrolling up 120px pauses autoscroll on incoming tool output deltas and displays `"↓ New activity"`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/desktop`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E05-S04`: Migrate Ink TUI, JSON-RPC & ACP Adapters to Turn Items v2 + Deprecate Legacy Delta Adapter
- **User Story:** As a CLI/TUI or IDE (Zed/JetBrains/Neovim) user, I want interleaved thinking, tool lifecycle updates, inline approvals, and `seq`-resumable Turn Items v2 parity outside the Desktop app too.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `02-§5.10`, `02-§8` Step 7
- **Dependencies:** `V3-E04-S01`, `V3-E05-S01`
- **Exact Files Touched:**
  - `packages/channels/src/cli/App.tsx` `[EXISTING]`
  - `packages/channels/src/rpc/json-rpc-server.ts` `[EXISTING]`
  - `packages/channels/src/acp/acp-adapter.ts` `[EXISTING]`
  - `packages/channels/src/web/web-ui.ts` `[EXISTING]`
  - `packages/gateway/src/v2-legacy-adapter.ts` `[NEW in V3-E04-S01]`
- **Step-by-Step Code Changes:**
  1. Update Ink TUI (`packages/channels/src/cli/App.tsx`) to use shared `turnItemsReducer` logic (displaying chronological thinking, tool spinners, `awaiting_approval`, steer echoes, and turn summary footer).
  2. Update `JsonRpcServer` (`packages/channels/src/rpc/json-rpc-server.ts`) and `AcpAdapter` (`packages/channels/src/acp/acp-adapter.ts`) to emit/translate v2 `item/*` and `step/*` notifications with `seq` and `parentItemId` (keeping `v2: true` negotiation flag for older JSON-RPC callers).
  3. Update `web-ui.ts` (`/ui` thin fallback) and messaging adapters (`coalescer.ts`) to consume `item.completed (agent_message, final: true)`, then gate `v2-legacy-adapter.ts` behind a deprecation flag ready for removal.
- **Pitfalls & Invariants:** Verify `harness ask --json` backwards-compatibility tests still pass (`packages/cli`).
- **Testable Acceptance Criteria:**
  - `harness rpc` and `harness acp` tests emit chronological `item.started` / `item.completed` notifications with `toolKind` and `status`.
  - Messaging `coalescer` waits for final `agent_message` without duplicating interim step prose.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/channels packages/cli packages/gateway`

---

## 5. Epic Exit Gate Checklist
- [ ] `DaemonClient` runs one auto-reconnecting WS stream tracking per-session `sinceSeq`.
- [ ] `turnItemsReducer` live stream and `GET /api/sessions/:id/turns` replay produce deeply identical `TurnView[]`.
- [ ] Active thread renders chronological interleaved items, collapsed timing-aware thoughts, inline approvals, and inline diffs.
- [ ] Ink TUI, JSON-RPC, and ACP consume Turn Items v2 cleanly.
