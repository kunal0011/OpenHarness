# Epic E14 — Live Extensibility, Cloud Remote Spaces (`envd` + GCE Spot), Messaging Channels & Prod Ops

> **Phase:** Phase 6 — Live Extensibility, Cloud Remote Spaces, Channels & Production Ops  
> **Priorities Covered:** `P0`, `P1`, `P2`  
> **Story Count:** 7 (`V3-E14-S01` .. `V3-E14-S07`)  
> **Estimated Effort:** 6× `M`, 1× `S`  
> **Prerequisites:** `E01` (`SessionRuntimeRegistry`), `E02` (`X-Harness-UI-Cap`, `PathGuard`), `E04` (`TurnItem`), `E08` (OKLCH tokens), `E10` (`CronScheduler` SQLite persistence), `E11` (KV-cache prefix stability)  
> **Exit Gate:** `McpManager` preserves full remote JSON Schemas via AI SDK `jsonSchema()`, auto-connects `.mcp.json` / plugin manifests, and offers `/api/mcp` + Desktop Settings UI; `SkillLoader` freezes `<available_skills>` index into `AgentEngine` with `activate_skill`/`skill_manage`; installed Marketplace plugins live-load `PluginHost` hooks (`pre_tool_call`, `post_tool_call`, `chat_params`, `session_compacting`) & `render_canvas` renders inline OKLCH-synced SEP-1865 widgets; `harness mcp-serve`, opt-in `AutoDream`, and `EgressProxy` work; `environment: "cloud"` sessions provision `SpaceSandboxSession` (`DockerBackend` or `GceSpotGvisorProvider` + `envd`) or fail closed (`503`); `EnvdServer` supports FS RPC, port forwarding, idle timer & 30s Spot preemption flush; `RoomActor` Yjs snapshots persist across scale-to-zero; `cloud-entry.ts`, concrete GCP/budget-guard clients, and signed Telegram/Slack/Discord/WhatsApp webhooks run cleanly.

---

## 1. Objective & Out-of-Scope

### Objective
Bridge the final extensibility, generative canvas, remote ephemeral cloud Space (`<$40/mo` GCP budget), multiplayer collaboration, and external messaging channel islands into a cohesive flagship runtime.

### Out-of-Scope
- Re-architecting Electron shell chrome (`E09`).

---

## 2. Major & Minor Gaps Addressed

| Gap ID | Sev | Summary | Source Evidence (`file:line`) | Mapped Story |
| :--- | :---: | :--- | :--- | :--- |
| `ARCH-P0-08` (MCP), `AUD-P1-03` (MCP) | `P0`/`P1` | `McpManager` erases every remote `inputSchema` to `z.record(z.unknown())` (`L1019-1031`); zero `.mcp.json` boot discovery; `GET /api/mcp` always `[]` w/ no `POST`/`DELETE` connect routes or Desktop MCP config UI. | `packages/extensibility/src/mcp-manager.ts:1019-1031`; `packages/tools/src/tool.ts`; `packages/tools/src/builtin/tool-search.ts`; `packages/cli/src/index.ts:748-755`; `packages/gateway/src/server.ts:3375-3387` | `V3-E14-S01` |
| `ARCH-P0-08` (Skills), `AUD-P1-03` (Skills) | `P0`/`P1` | `SkillLoader` lists skills on `/api/skills` only—never injects `<available_skills>` index into `AgentEngine`, never registers `activate_skill` or `skill_manage` (`createSkillManageTool`). | `packages/extensibility/src/skill-loader.ts:1-260`; `packages/cli/src/index.ts:728-736`; `packages/gateway/src/server.ts:3359-3373` | `V3-E14-S02` |
| `AUD-P1-03` (Plugins), `ARCH-P1-09` | `P1` | `pluginHost.loadPlugin()` never called on boot or `MarketplaceManager.installPlugin`; `cli/index.ts:882, 896` passes random `crypto.randomUUID()` instead of `toolCallId`; `runChatParams` & `runSessionCompacting` unwired; no `render_canvas` tool or inline OKLCH canvas embeds. | `packages/extensibility/src/plugin-host.ts:1-447`; `packages/extensibility/src/marketplace-manager.ts`; `packages/cli/src/index.ts:710-727, 878-906`; `apps/desktop/src/components/CanvasHost.tsx:55-250` | `V3-E14-S03` |
| `AUD-P2-04`, `ARCH-P2-03` (`AutoDream`) | `P2` | `McpServer` (`mcp-serve`), `McpbLoader` (`.mcpb`), `AutoDreamConsolidator`, and `EgressProxy` have zero live CLI/runtime call sites. | `packages/extensibility/src/mcp-server.ts`; `mcpb-loader.ts`; `packages/core/src/auto-dream.ts:1-501`; `packages/sandbox/src/egress-proxy.ts:1-800` | `V3-E14-S04` |
| `ARCH-P0-09`, `AUD-P2-01` (Spaces part) | `P0` | `environment: "cloud"` / `Spaces` threads ignore `"cloud"` in `POST /api/sessions` (`server.ts:1645-1691`) and silently execute on the local host; `SpaceManager.buildSpaceContextBlock()` is never injected. | `packages/gateway/src/server.ts:1645-1691`; `packages/core/src/spaces.ts:68-419`; `apps/desktop/src/App.tsx:1323-1329`; `SpacesView.tsx:29-71` | `V3-E14-S05` |
| `ARCH-P1-10` | `P1` | `apps/envd` exposes only `GET /health`, `POST /shutdown`, WS (no `fs.read/write/stat` RPC, no port-forwarding proxy, no idle timer, no 30s Spot preemption flush); `RoomActor` `Y.Doc` is RAM-only (lost on Cloud Run scale-to-zero) and unwired in Desktop `SpacesView`. | `apps/envd/src/index.ts:318-366`; `packages/gateway/src/room-actor.ts:173-215`; `apps/desktop/src/components/SpacesView.tsx` | `V3-E14-S06` |
| `AUD-P2-01`, `AUD-P2-03`, `ARCH-P2-03` (`budget-guard`) | `P2` | `cloud-entry.ts` boots with `agentEngine: undefined`, `authMiddleware: undefined`, `storageAdapter: undefined`; zero concrete Firestore/GCS or GCE Spot/Cloud Run REST clients; `deploy/budget-guard` lacks HTTP/Pub/Sub server; `POST /webhooks/:source` bypasses Telegram/Slack/Discord/WhatsApp adapters & omits inbound polling. | `packages/gateway/src/cloud-entry.ts:104-167`; `packages/storage/src/cloud-adapter.ts:69-120`; `packages/sandbox/src/backends/gce-spot.ts:30-85`; `deploy/budget-guard/index.ts:26-60`; `packages/gateway/src/server.ts:1905-1969`; `packages/cli/src/index.ts:607-636` | `V3-E14-S07` |

---

## 3. Atomic Stories

### `V3-E14-S01`: Preserve MCP `inputSchema` (`jsonSchema()`), Auto-Load `.mcp.json` & `/api/mcp` + Desktop Settings UI
- **User Story:** As a developer connecting MCP tools, I want Braid to auto-connect workspace `.mcp.json` / plugin MCP servers, keep full parameter schemas intact so models call MCP tools accurately, and let me add/authenticate/remove MCP servers in Desktop Settings.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P0-08`
- **Dependencies:** `V3-E02-S03` (`X-Harness-UI-Cap`), `V3-E11-S01`
- **Exact Files Touched:**
  - `packages/extensibility/src/mcp-manager.ts` `[EXISTING]`
  - `packages/tools/src/tool.ts` `[EXISTING]`
  - `packages/tools/src/builtin/tool-search.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/components/SettingsView.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Fix `McpManager.connect()` (`mcp-manager.ts:1019-1031`): preserve `remoteTool.inputSchema` using AI SDK's `jsonSchema(...)` helper instead of overwriting it with `z.record(z.unknown())`; teach `ToolRegistry` (`tool.ts`) and `ToolSearch` (`describeZodSchema` in `tool-search.ts`) to describe and validate raw JSON Schema alongside Zod schemas.
  2. Auto-discover and connect `mcpServers` on daemon boot (`cli/index.ts:748-755`) from `.mcp.json`, `.harness/mcp.json`, `~/.harness/mcp.json`, and trusted installed plugin manifests (respecting `TrustPolicy`), setting `shouldDefer: true` cleanly via `ToolSearch` past schema threshold without busting `AgentEngine` prefix.
  3. Add `X-Harness-UI-Cap`-gated `POST /api/mcp`, `DELETE /api/mcp/:name`, and OAuth 2.1 PKCE callback endpoints in `GatewayServer` (`server.ts:3375-3387`), wired to Desktop Settings → Extensions MCP manager panel.
- **Pitfalls & Invariants:** Isolate unreachable or slow MCP server startup (per-server connect timeout + non-blocking startup failure warning) so one offline MCP server never blocks daemon boot!
- **Testable Acceptance Criteria:**
  - Connecting a mock MCP server with `create_issue({ title: string, labels: string[] })` preserves `title` & `labels` properties inside `ToolRegistry.toAiSdkTools()` and `tool_search`.
  - Valid `.mcp.json` in workspace root auto-connects on boot and populates `GET /api/mcp`.
  - Adding/removing an MCP server from Settings updates available tools live without restarting daemon.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/extensibility packages/tools packages/gateway packages/cli`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E14-S02`: Freeze `SkillLoader` `<available_skills>` Index & Wire `activate_skill` / `skill_manage` Tools
- **User Story:** As a user with domain `SKILL.md` skills, I want the agent to see a lightweight index of installed skills at session start and load full instructions on demand via `activate_skill` without bloating my context window.
- **Severity & Size:** `P0` | `S`
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P0-08`
- **Dependencies:** `V3-E11-S01`, `V3-E02-S01`
- **Exact Files Touched:**
  - `packages/extensibility/src/skill-loader.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `packages/tools/src/builtin/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Build a deduplicated `<available_skills>` summary index (`name`, 1-line `description`, `path` — never full markdown body!) from `SkillLoader.discover()` and freeze it per session in `AgentEngine`'s startup KV-cache-stable context.
  2. Register `activate_skill` (returns sanitized full `SKILL.md` markdown body inside tool result) and approval-gated `createSkillManageTool(skillLoader)` inside `createRuntime()` (`cli/index.ts:728-736`).
- **Pitfalls & Invariants:** Freeze the discovered skills index per session in memory so mid-session skill edits never invalidate active Anthropic KV cache (`AGENTS.md`); require interactive approval for `skill_manage` writes (`fail closed`).
- **Testable Acceptance Criteria:**
  - Workspace containing `.harness/skills/deploy/SKILL.md` freezes only `deploy` name + summary into startup context; calling `activate_skill({ name: "deploy" })` returns the full skill body.
  - `skill_manage` write prompt is gated by `ApprovalPolicyEngine`.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/extensibility packages/core packages/cli`

### `V3-E14-S03`: Live-Load Installed Plugins into `PluginHost` & Ship `render_canvas` + Inline OKLCH Canvas Embeds
- **User Story:** As a user installing Marketplace plugins or asking Braid for interactive diagrams/widgets, I want installed plugins to activate their hooks/MCPs/skills immediately and `render_canvas` to display interactive CSP-sandboxed widgets synced to my theme directly inside the turn.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `AUD-P1-03`, `ARCH-P1-09`
- **Dependencies:** `V3-E14-S01`, `V3-E14-S02`, `V3-E08-S01`, `V3-E05-S02`
- **Exact Files Touched:**
  - `packages/extensibility/src/plugin-host.ts` `[EXISTING]`
  - `packages/extensibility/src/marketplace-manager.ts` `[EXISTING]`
  - `packages/extensibility/src/mcpb-loader.ts` `[EXISTING]`
  - `packages/extensibility/src/canvas-bridge.ts` `[EXISTING]`
  - `packages/tools/src/builtin/render-canvas.ts` `[NEW]`
  - `packages/tools/src/builtin/index.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `apps/desktop/src/components/CanvasHost.tsx` `[EXISTING]`
  - `apps/desktop/src/components/TurnBlock.tsx` `[NEW in V3-E05-S02]`
- **Step-by-Step Code Changes:**
  1. Load enabled Marketplace plugins (and `.mcpb` bundles via `McpbLoader`) into `PluginHost` on daemon boot **and** immediately post-`MarketplaceManager.installPlugin()` (subject to `TrustPolicy`), refreshing `SkillLoader` and `McpManager` dynamically.
  2. Fix `cli/index.ts:882, 896` to pass the authentic `toolCallId` (replacing `crypto.randomUUID()`) to `runPreToolCall`/`runPostToolCall`, and wire `PluginHost.runChatParams` + `runSessionCompacting` into `AgentEngine` (`cli/index.ts:710-727`).
  3. Create `packages/tools/src/builtin/render-canvas.ts` emitting `canvas` `TurnItem`s; upgrade `CanvasHost.tsx` to render inline auto-resizing embeds inside `TurnBlock.tsx` (preserving `default-src 'none'` CSP `srcdoc` sandboxing + `AppBridgeHost` RPC) and forward live OKLCH theme CSS variables via `onhostcontextchanged`.
- **Pitfalls & Invariants:** Never relax `CanvasHost` `srcdoc` CSP (`default-src 'none'`) or grant untrusted plugins silent un-approved execution bypasses (`TrustPolicy` fail-closed!).
- **Testable Acceptance Criteria:**
  - Installing a test plugin declaring a `pre_tool_call` hook invokes that hook with the exact `toolCallId` on the very next turn without daemon restart.
  - Calling `render_canvas` renders a CSP-isolated widget inline inside the active `TurnBlock` whose CSS theme vars update on Dark ↔ Light switch.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/extensibility packages/tools packages/core`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E14-S04`: Wire `harness mcp-serve` (`McpServer`), `AutoDream` Consolidation & `EgressProxy` Enforcement
- **User Story:** As an advanced operator, I want to expose Braid tools via `harness mcp-serve`, schedule opt-in background `AutoDream` memory consolidation across completed threads, and enforce domain-allowlisted `EgressProxy` filtering on sandboxed network calls.
- **Severity & Size:** `P2` | `M`
- **Source Gap IDs:** `AUD-P2-04`, `ARCH-P2-03` (`AutoDream`)
- **Dependencies:** `V3-E10-S02`, `V3-E14-S01`, `V3-E02-S02`
- **Exact Files Touched:**
  - `packages/extensibility/src/mcp-server.ts` `[EXISTING]`
  - `packages/core/src/auto-dream.ts` `[EXISTING]`
  - `packages/sandbox/src/egress-proxy.ts` `[EXISTING]`
  - `packages/gateway/src/cron.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Wire `harness mcp-serve [--stdio | --port]` in `packages/cli/src/index.ts` binding `McpServer` (`mcp-server.ts`) to `ToolRegistry` with fail-closed non-interactive permission checks.
  2. Wire opt-in `AutoDreamConsolidator` (`auto-dream.ts`) on idle/post-session triggers via `CronScheduler` + `TaskRegistry` (`kind: "dream"`), writing consolidated updates only to `MEMORY.md` on disk while leaving running sessions' frozen memory caches untouched (`AGENTS.md`).
  3. Wire optional `EgressProxy` (`egress-proxy.ts`) into `createRuntime()` when network allowlisting / placeholder secret substitution is configured (`HTTP_PROXY`/`HTTPS_PROXY`), enforcing RFC1918 + GCP metadata (`169.254.169.254`) SSRF blocks.
- **Pitfalls & Invariants:** `AutoDream` MUST never mutate an active session's frozen KV-cache memory buffer (`AGENTS.md`); `EgressProxy` must block SSRF ranges (`169.254.169.254`, `10.0.0.0/8`, `127.0.0.1` except explicit loopback exemption) fail closed.
- **Testable Acceptance Criteria:**
  - `harness mcp-serve --stdio` responds cleanly to MCP `initialize` & `tools/list`.
  - `AutoDream` idle tick updates `MEMORY.md` without changing an open session's frozen memory string.
  - Child process routed via `EgressProxy` returns `403` for `169.254.169.254` and unallowlisted hosts.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/extensibility packages/core packages/sandbox packages/cli`

### `V3-E14-S05`: Wire `environment: "cloud"` & `SpaceSandboxSession` Fail-Closed (`DockerBackend` / `GceSpotGvisorProvider`)
- **User Story:** As a user launching a `"Cloud"` thread or Space, I want tools and shells to run inside an isolated remote/container sandbox with Space context loaded—or fail closed with clear setup guidance if no cloud runtime is configured.
- **Severity & Size:** `P0` | `M`
- **Source Gap IDs:** `AUD-P2-01` (Spaces), `ARCH-P0-09`
- **Dependencies:** `V3-E01-S01`, `V3-E02-S02`
- **Exact Files Touched:**
  - `packages/sandbox/src/space-sandbox-session.ts` `[NEW]`
  - `packages/sandbox/src/backends/docker.ts` `[EXISTING]`
  - `packages/sandbox/src/backends/gce-spot.ts` `[EXISTING]`
  - `packages/core/src/spaces.ts` `[EXISTING]`
  - `packages/core/src/agent-engine.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `apps/desktop/src/components/SpacesView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/Sidebar.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Create `packages/sandbox/src/space-sandbox-session.ts` provisioning/attaching `DockerBackend` (local dev Space) or `GceSpotGvisorProvider` + `createEnvdWssExecClient`, cloning `space.repoUrl` inside the container and routing session `bash` / FS execution through the remote container bridge.
  2. Branch `POST /api/sessions` (`server.ts:1645-1691`) on `environment === "cloud"` or `spaceId`: attach `SpaceSandboxSession` and freeze `spaceManager.buildSpaceContextBlock()` into the session prefix (`agent-engine.ts`). **Fail closed (`503 CLOUD_SANDBOX_UNAVAILABLE`)** when no cloud/Docker Space backend is configured or reachable—never fall back silently to local host execution (`AGENTS.md`).
  3. Update `SpacesView.tsx` & `Sidebar.tsx` using `/health` `capabilities.cloudSpaces` to display live container provisioning state or setup steps honestly.
- **Pitfalls & Invariants:** Never allow `"cloud"` threads to silently execute `bash` or `read` on the host OS if container provisioning fails (`AGENTS.md` fail-closed rule).
- **Testable Acceptance Criteria:**
  - `POST /api/sessions { environment: "cloud" }` with zero configured cloud/Docker runtime returns `503 CLOUD_SANDBOX_UNAVAILABLE`.
  - With a mock/local `DockerBackend` + `envd` endpoint, `environment: "cloud"` executes tool calls inside the sandbox transport and injects `buildSpaceContextBlock()` into the frozen prompt.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/sandbox packages/core packages/gateway`
  - `bun run --cwd apps/desktop typecheck`

### `V3-E14-S06`: Extend `EnvdServer` (FS RPC, Port-Forwarding, Idle Timer, 30s Spot Flush) & Persist `RoomActor` Yjs + Desktop Presence
- **User Story:** As a team collaborating in a Cloud Space under a `<$40/mo` GCP budget, I want fast `envd` file/preview RPCs, automatic idle shutdown, 30-second Spot preemption diff flushing, and persistent multiplayer `RoomActor` presence that survives Cloud Run scale-to-zero.
- **Severity & Size:** `P1` | `M`
- **Source Gap IDs:** `ARCH-P1-10`
- **Dependencies:** `V3-E14-S05`, `V3-E05-S01`, `V3-E09-S04`
- **Exact Files Touched:**
  - `apps/envd/src/index.ts` `[EXISTING]`
  - `packages/gateway/src/room-actor.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/storage/src/sqlite-store.ts` `[EXISTING]`
  - `packages/storage/src/storage-adapter.ts` `[EXISTING]`
  - `apps/desktop/src/lib/daemon-client.ts` `[EXISTING]`
  - `apps/desktop/src/components/SpacesView.tsx` `[EXISTING]`
  - `apps/desktop/src/components/BrowserPreviewPane.tsx` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Extend `apps/envd/src/index.ts` (`L318-366`): add authenticated WS/HTTP `fs.read` / `fs.write` / `fs.stat` / `snapshot.sync` RPCs enforcing `normalizeRelPath`/`resolveSafeCwd`, dev-server HTTP/TCP port-forwarding tunnel (for `BrowserPreviewPane`), configurable idle shutdown heartbeat (`15m` default / `5m` under Tier-1 `$25` alert), and a `SIGTERM` 30-second GCE Spot preemption callback flushing dirty workspace tar/diffs to GCS.
  2. Persist `RoomActor` `Y.Doc` binary snapshots (`getYjsStateSnapshot()`), `fileRevisions`, and pending room approvals into `StorageAdapter` (`SqliteStore` locally, `CloudStorageAdapter` on GCP) and rehydrate cleanly on actor wake after Cloud Run `min_instances = 0`.
  3. Wire `room.join`, `room.yjs_update`, and `room.awareness` inside `DaemonClient` + `SpacesView.tsx` (and live presence avatars / shared lease badges).
- **Pitfalls & Invariants:** Enforce strict `normalizeRelPath`/`resolveSafeCwd` on every new `envd` FS RPC (`apps/envd/src/index.ts:145-161, 414-422`); guard port-forwarding proxy strictly to localhost/explicit container loopback ports (`127.0.0.1` inside sandbox).
- **Testable Acceptance Criteria:**
  - `EnvdServer` tests verify `fs.read`/`fs.write` reject `../`, idle timer triggers shutdown hook cleanly, and `SIGTERM` invokes preemption flush hook before exiting.
  - Destroying & recreating `RoomActor` against `SqliteStore` restores full `Y.Doc` state & pending approval roster cleanly.
  - Two Desktop WS clients in the same room receive each other's presence awareness updates.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test apps/envd packages/gateway packages/storage`
  - `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`

### `V3-E14-S07`: Productionize Cloud Run `cloud-entry.ts`, Concrete GCP/Budget-Guard Clients & Signed Messaging Webhooks
- **User Story:** As a Braid maintainer deploying to GCP (`<$40/mo` budget-guard) and connecting Telegram/Slack/Discord/WhatsApp channels, I want `cloud-entry.ts`, `budget-guard`, and `/webhooks/:source` wired to concrete adapters with signature verification, chunked replies, and local Telegram long-polling.
- **Severity & Size:** `P2` | `M`
- **Source Gap IDs:** `AUD-P2-01`, `AUD-P2-03`, `ARCH-P2-03` (`budget-guard`)
- **Dependencies:** `V3-E14-S05`, `V3-E14-S06`, `V3-E04-S01`, `V3-E05-S04`
- **Exact Files Touched:**
  - `packages/gateway/src/cloud-entry.ts` `[EXISTING]`
  - `packages/gateway/src/server.ts` `[EXISTING]`
  - `packages/storage/src/gcp-clients.ts` `[NEW]`
  - `packages/storage/src/cloud-adapter.ts` `[EXISTING]`
  - `packages/sandbox/src/backends/gcp-compute-client.ts` `[NEW]`
  - `packages/sandbox/src/backends/gce-spot.ts` `[EXISTING]`
  - `packages/sandbox/src/backends/cloud-run-job.ts` `[EXISTING]`
  - `packages/channels/src/messaging/telegram.ts` `[EXISTING]`
  - `packages/channels/src/messaging/slack.ts` `[EXISTING]`
  - `packages/channels/src/messaging/discord.ts` `[EXISTING]`
  - `packages/channels/src/messaging/whatsapp.ts` `[EXISTING]`
  - `packages/cli/src/index.ts` `[EXISTING]`
  - `deploy/budget-guard/server.ts` `[NEW]`
  - `deploy/budget-guard/index.ts` `[EXISTING]`
- **Step-by-Step Code Changes:**
  1. Implement `packages/storage/src/gcp-clients.ts` (metadata-server OAuth + REST `FirestoreClientLike` & `GcsBucketLike` for `CloudStorageAdapter`) and `packages/sandbox/src/backends/gcp-compute-client.ts` (GCE Spot + Cloud Run Jobs REST client), wiring `agentEngine`, `authMiddleware`, and `CloudStorageAdapter` into `createCloudGatewayFromEnv()` (`cloud-entry.ts:104-167`, failing fast if required auth/storage config is absent).
  2. Create `deploy/budget-guard/server.ts` HTTP/Pub/Sub push entrypoint wiring `$25` / `$35` / `$40` `evaluateAndEnforceBudget` actions to concrete GCP Compute/Cloud Run Admin REST APIs (preserving `bun test deploy/budget-guard`).
  3. Update `POST /webhooks/:source` (`server.ts:1905-1969`) to route verified payloads through `TelegramAdapter` / `SlackAdapter` / `DiscordAdapter` / `WhatsAppAdapter` `handleUpdate()` with cryptographic webhook signature verification (`X-Slack-Signature`, Discord Ed25519, Telegram secret header, WhatsApp HMAC) and chunked outbound replies (`chunker.ts`), plus optional `getUpdates` long-polling for local Telegram (`telegram.ts` + `cli/index.ts`).
- **Pitfalls & Invariants:** Preserve `deploy/budget-guard` `<$40` Terraform invariants (`min_instances = 0` Cloud Run, `AGENTS.md` `bun test deploy/budget-guard`). Never allow unsigned webhooks to execute turns (`401 Unauthorized` fail-closed).
- **Testable Acceptance Criteria:**
  - `createCloudGatewayFromEnv()` refuses boot when `HARNESS_AUTH_SECRET` or storage config is missing and executes authenticated turns when configured.
  - `deploy/budget-guard/server.ts` processes a mock Pub/Sub `$35` notification payload and invokes GCE Spot stop + Cloud Run clamp REST calls; `bun test deploy/budget-guard` passes.
  - Unsigned `POST /webhooks/slack` or `POST /webhooks/telegram` returns `401`; signed payloads dispatch through `adapter.handleUpdate()` and send chunked replies.
- **Verification Commands:**
  - `NO_PROXY=localhost,127.0.0.1 bun test packages/gateway packages/storage packages/sandbox packages/channels packages/cli`
  - `bun test deploy/budget-guard`

---

## 5. Epic Exit Gate Checklist
- [ ] MCP preserves remote `inputSchema`, auto-connects `.mcp.json`, and exposes `/api/mcp` + Settings UI.
- [ ] `SkillLoader` freezes `<available_skills>` and registers `activate_skill` + `skill_manage`.
- [ ] `PluginHost` loads installed plugins live (w/ real `toolCallId` + all hooks) and `render_canvas` renders inline OKLCH widgets.
- [ ] `harness mcp-serve`, `AutoDream`, and `EgressProxy` pass unit/integration checks.
- [ ] `environment: "cloud"` provisions `SpaceSandboxSession` or returns `503` fail-closed; `envd` FS/port/idle/Spot flush & `RoomActor` Yjs persistence pass.
- [ ] `cloud-entry.ts`, concrete GCP/budget-guard clients, and signed channel webhooks pass all tests.
