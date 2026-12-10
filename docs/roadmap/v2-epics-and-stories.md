# Harness v2 Engineering Roadmap: Epics, User Stories & Acceptance Criteria

> **Document Scope:** Complete delivery backlog bridging the tested **v1 foundation (Epics 1–5)** in [`packages/`](../../packages) to **v2 production (Epics 6–10 across Phases 5–9)**—covering v1 runtime wiring, live multi-provider routing, 4 approval modes, atomic `/rewind`, custom marketplaces, Tauri v2 Desktop + SEP-1865 Canvases + `@pierre/diffs`, Perplexity-Space remote containers + multiplayer orchestration, GCP `<$40/mo` deployment, 8-target binary distribution, and the Launch Website.
>
> **Related Docs:** [Documentation Hub](../README.md) · [v1 Codebase Gap Analysis](../architecture/v1-codebase-gap-analysis.md) · [GCP Production & Launch Website](../architecture/gcp-production-and-launch-website.md) · [Desktop, Canvas, Diff & ACP](../architecture/desktop-canvas-diff-and-acp.md) · [Remote Containers & Multiplayer](../architecture/remote-containers-and-multiplayer.md)

---

## 1. v1 Baseline Summary (Epics 1–5 — Complete in `packages/`)

| v1 Epic | Packages & Key Implemented Symbols | v1 Status | Remaining Wiring / v2 Bridge |
| :--- | :--- | :---: | :--- |
| **EPIC-1: Core Runtime & Storage** | `@harness/core` (`AgentEngine`, `EventBus`, `LaneScheduler`, `CompactionManager`, `MemoryManager`), `@harness/storage` (`SqliteStore`, `JsonlTree`, `ShadowGit`) | Unit-tested | Unify `JsonlTree` + `ShadowGit` timelines; add `CloudStorageAdapter` (Firestore + GCS/Litestream). |
| **EPIC-2: Streaming Tools & Built-ins** | `@harness/tools` (`StreamingToolExecutor`, `ToolRegistry`, `ResultOffloader`, `FileTime`, `read`, `write`, `hashline_edit`, `bash`, `execute_code`, `glob`, `grep`, `web_search`, `tool_search`) | Unit-tested | Wire `StreamingToolExecutor` to permissions/hooks/sandbox; emit structured diffs from `write`/`hashline_edit`. |
| **EPIC-3: Sandbox & Extensibility Libraries** | `@harness/sandbox` (`PermissionEngine`, `SafetyReviewer`, `SeatbeltBackend`, `BwrapBackend`, `DockerBackend`, `MicroVmBackend`), `@harness/extensibility` (`PluginHost`, `SkillLoader`, `McpManager`, `McpServer`, `TokenVault`) | **Unwired in CLI** | Wire into `packages/cli/src/index.ts`; add Marketplace Reconciler, `.agent.md` registry, concrete GCE Spot provider. |
| **EPIC-4: Multi-Agent & Gateway** | `@harness/orchestration` (`SubagentOrchestrator`, `ForkAgent`, `WorktreeManager`, `CoordinatorMode`), `@harness/gateway` (`GatewayServer`, `PairingManager`, `CronScheduler`) | **Partially Wired** | Wire orchestration + cron into CLI; upgrade Gateway with Firebase Auth RBAC, Multiplayer Rooms, Cloud Run mode. |
| **EPIC-5: Multi-Channel Surfaces & CLI** | `@harness/channels` (`App.tsx` Ink TUI, `commands.ts`, `JsonRpcServer`, `AcpAdapter`, `LspClient`, `web-ui.ts`, Telegram/Slack/Discord/WhatsApp), `@harness/cli` (`index.ts`) | **Partially Wired** | Replace `resolveModel()` stub; wire `LspClient` & messaging adapters; upgrade ACP; build Tauri v2 Desktop App. |

---

## 2. v2 Phase Dependency & Critical Path Overview

```mermaid
flowchart LR
    V1["v1 Baseline (Epics 1–5)<br/>9 Tested Workspace Packages"] --> E6["EPIC-6 (Phase 5 · 34 pts)<br/>Wire v1 Gaps, Live LLMs,<br/>4 Approval Modes & /rewind"]
    E6 --> E7["EPIC-7 (Phase 6 · 26 pts)<br/>Custom Marketplaces &<br/>Agent/Skill/Plugin/MCP Registries"]
    E6 --> E8["EPIC-8 (Phase 7 · 39 pts)<br/>Tauri v2 Desktop, SEP-1865 Canvas,<br/>@pierre/diffs & ACP/LSP"]
    E7 --> E8
    E6 --> E9["EPIC-9 (Phase 8 · 42 pts)<br/>Agentic Remote Spaces,<br/>Multiplayer Rooms & Shared Memory"]
    E8 --> E9
    E7 --> E10["EPIC-10 (Phase 9 · 34 pts)<br/>GCP <$40/mo IaC, 8-Target Binaries<br/>& Launch Website"]
    E8 --> E10
    E9 --> E10
```

| Epic | Phase | Theme | Total Story Points | Primary Packages / Apps |
| :--- | :---: | :--- | :---: | :--- |
| **EPIC-6** | Phase 5 | Wire v1 Gaps, Live Multi-Provider Routing, 4 Approval Modes & Atomic `/rewind` | **34** | `cli`, `core`, `tools`, `sandbox`, `storage`, `gateway`, `channels` |
| **EPIC-7** | Phase 6 | Custom Marketplaces & Agent/Skill/Plugin/MCP Registries | **26** | `extensibility`, `cli`, `gateway`, `channels` |
| **EPIC-8** | Phase 7 | Cross-Platform Tauri v2 Desktop App, SEP-1865 Canvas Plugins, `@pierre/diffs` & ACP | **39** | `apps/desktop`, `core`, `tools`, `channels`, `extensibility` |
| **EPIC-9** | Phase 8 | Perplexity-Space Remote Containers, Multiplayer Room Orchestrator & Shared Memory Artifacts | **42** | `core`, `storage`, `sandbox`, `orchestration`, `gateway`, `apps/envd` |
| **EPIC-10** | Phase 9 | GCP `<$40/mo` IaC Deployment, 8-Target Cross-Platform Binaries & Launch Website | **34** | `storage`, `gateway`, `cli`, `apps/desktop`, `apps/web`, `deploy/`, `.github/` |
| **Total** | **Phases 5–9** | **Full v2 Production Release** | **175** | **Monorepo + Desktop + Web + GCP IaC** |

---

## 3. EPIC-6 (Phase 5): Wire v1 Gaps, Live Multi-Provider Routing, 4 Approval Modes & Atomic `/rewind`

**Goal:** Eliminate the four structural v1 cross-cutting gaps so the `harness` binary runs end-to-end with real LLM providers, sandboxed/approved tool execution, live model switching, and unified conversation+workspace checkpoints.

| Story ID | Title | Pts | Dependencies | Target Package / File Paths |
| :--- | :--- | :---: | :--- | :--- |
| **E6-S1** | Wire Sandbox, Extensibility, Orchestration, Cron & LSP into CLI/Gateway Runtime | **5** | v1 Epics 1–5 | `packages/cli/src/index.ts`, `packages/gateway/src/server.ts`, `packages/tools/src/builtin/bash.ts`, `packages/tools/src/builtin/execute-code.ts` |
| **E6-S2** | Live Multi-Provider LLM Adapters, `ModelRegistry`, Effort/FastMode & 529 Fallback | **8** | E6-S1 | `package.json`, `packages/core/src/model-registry.ts`, `packages/core/src/agent-engine.ts`, `packages/cli/src/index.ts`, `packages/channels/src/cli/commands.ts` |
| **E6-S3** | Integrate Permission, Safety, Plugin Hooks & Sandbox Into `StreamingToolExecutor` | **5** | E6-S1 | `packages/tools/src/streaming-executor.ts`, `packages/extensibility/src/plugin-host.ts`, `packages/gateway/src/server.ts` |
| **E6-S4** | 4-Mode `ApprovalMode` State Machine, Prompt-Cached Classifier & TUI/ACP Approval UI | **8** | E6-S2, E6-S3 | `packages/sandbox/src/permission-engine.ts`, `packages/sandbox/src/safety-reviewer.ts`, `packages/storage/src/sqlite-store.ts`, `packages/channels/src/cli/App.tsx`, `packages/channels/src/acp/acp-adapter.ts` |
| **E6-S5** | Unify `JsonlTree` + `ShadowGit` + `FileHistory` into Atomic `CheckpointManager` (`/rewind`) | **8** | E6-S1 | `packages/storage/src/shadow-git.ts`, `packages/storage/src/jsonl-tree.ts`, `packages/storage/src/sqlite-store.ts`, `packages/storage/src/checkpoint-manager.ts`, `packages/core/src/agent-engine.ts`, `packages/channels/src/cli/commands.ts` |

### Story Acceptance Criteria

- **E6-S1 — Wire Unwired v1 Packages into CLI & Gateway**
  - `createRuntime()` in `packages/cli/src/index.ts` instantiates `SandboxBackend` (via `createSandboxBackend()`), `PermissionEngine`, `SafetyReviewer`, `PluginHost`, `SkillLoader`, `McpManager`, `TokenVault`, `SubagentOrchestrator`, `CoordinatorMode`, `CronScheduler`, and messaging adapters (`telegram`, `slack`, `discord`, `whatsapp`).
  - `bash` and `execute_code` delegate execution to the injected `SandboxBackend` when configured rather than raw host execution.
  - `bun test` and `bunx --bun tsc --noEmit` pass across all 9 packages, and an integration test runs `harness ask` through the wired runtime.

- **E6-S2 — Live Multi-Provider Routing & `ModelRegistry`**
  - Install `@ai-sdk/anthropic`, `@ai-sdk/openai`, `@ai-sdk/google`, `@ai-sdk/amazon-bedrock`, and `@ai-sdk/openai-compatible` (Ollama/vLLM/LM Studio/OpenRouter).
  - Replace the `resolveModel()` string cast in `packages/cli/src/index.ts` with `ModelRegistry.resolve()` supporting capability metadata (context window, reasoning/thinking, vision, prompt caching, pricing per 1M tokens) and enterprise `availableModels` allowlists.
  - Support live mid-session switching via `/model`, `HARNESS_MODEL`, per-subagent role overrides (e.g., `opusplan` planner/executor split), `EffortLevel` (`low | medium | high | max`), `FastMode` cooldown, and 529/429 fallback that discards orphaned `StreamingToolExecutor` queues and strips provider-specific thinking signatures before retrying.
  - Track estimated USD spend per turn/session via `TokenUsage` + `ModelRegistry` pricing and enforce configurable session spend caps.

- **E6-S3 — Full Tool Execution Pipeline in `StreamingToolExecutor`**
  - `StreamingToolExecutor.executeEntry()` executes the ordered pipeline: (1) `PermissionEngine.evaluateDetailed()` + persistent scoped grants, (2) `PluginHost` `permission.ask` hook, (3) `SafetyReviewer` / classifier when decision is `"ask"` or auto-classified, (4) interactive prompt via `GatewayServer.requestPermission()` / channel callback, (5) `PluginHost` `pre_tool_call` (arg rewrite/block), (6) tool execution in `SandboxBackend`, and (7) `PluginHost` `post_tool_call` + `TokenVault` output redaction.
  - Fail-closed behavior on timeout, disconnect, or hook throw is verified by unit tests.

- **E6-S4 — 4-Mode `ApprovalMode` Policy Engine & UI**
  - Implement first-class `ApprovalMode = "manual" | "agent_auto" | "classifier_auto" | "full_auto"` switchable via `/mode`, `Shift+Tab`, CLI flag, and RPC, with policy killswitches (`disableFullAuto`, `disableClassifierAuto`).
  - Persist agent-scoped grants (`allow_once`, `allow_session`, `allow_tool_prefix`, `always_deny`) in a `permission_grants` table in `SqliteStore`.
  - Implement the `classifier_auto` 2-stage prompt-cached XML safety classifier (omitting assistant prose to prevent prompt injection) backed by a fast model adapter + `DENIAL_LIMITS` (`3` consecutive denials or `20` total denials trips fallback to `manual`).
  - Gate `full_auto` strictly behind an active non-host `SandboxBackend` (`Seatbelt`, `Bwrap`, `Docker`, or `MicroVM`).
  - Render interactive `permission.requested` approval cards in `App.tsx` (Ink TUI) and forward via `AcpAdapter`.

- **E6-S5 — Atomic Turn Checkpoints & `/rewind`**
  - Replace linear `commits[]` truncation in `ShadowGit` with ref-tagged commits (`refs/harness/checkpoints/<entryId>`), adding non-destructive `checkoutSnapshot(commitHash)` and `diffSnapshots(fromHash, toHash)`.
  - Append `checkpoint` nodes (`preTurnCommitHash`, `postTurnCommitHash`, `filesChanged[]`, `promptPreview`) to `JsonlTree` and mirror them in a `checkpoints` table in `SqliteStore`.
  - Implement `CheckpointManager.rewind(sessionId, targetEntryId, scope)` under `LaneScheduler` + `SnapshotQueue` locks supporting `scope: "both" | "conversation" | "workspace"`, Redo, Fork, `partialCompact`, `messages_fts` rebuild, and `session.rewound` event emission.
  - Add `/rewind` interactive checkpoint picker in CLI/TUI.

---

## 4. EPIC-7 (Phase 6): Custom Marketplaces & Agent/Skill/Plugin/MCP Registries

**Goal:** Deliver a declarative, cryptographically verifiable, multi-source registry ecosystem for Plugins, Skills (`SKILL.md`), Agents (`.agent.md`), and MCP servers (`.mcpb`/`.dxt` + OAuth).

| Story ID | Title | Pts | Dependencies | Target Package / File Paths |
| :--- | :--- | :---: | :--- | :--- |
| **E7-S1** | Zod v4 Catalog/Manifest Schemas, Trust Policies & Anti-Impersonation Guard | **5** | E6-S1 | `packages/extensibility/src/schemas.ts`, `packages/extensibility/src/trust-policy.ts` |
| **E7-S2** | Intent-vs-State `MarketplaceReconciler` (9 Marketplace / 6 Plugin Sources) & CLI | **8** | E7-S1 | `packages/extensibility/src/reconciler.ts`, `packages/extensibility/src/marketplace-manager.ts`, `packages/cli/src/index.ts`, `packages/channels/src/cli/commands.ts` |
| **E7-S3** | Declarative `.agent.md` Registry, `.mcpb`/`.dxt` Bundles & `TokenVault` Secret Routing | **8** | E7-S1, E7-S2 | `packages/extensibility/src/agent-registry.ts`, `packages/extensibility/src/mcpb-loader.ts`, `packages/extensibility/src/plugin-host.ts`, `packages/extensibility/src/token-vault.ts` |
| **E7-S4** | Gateway Registry API & Multi-Source Custom Team/Org Registries | **5** | E7-S2, E7-S3 | `packages/gateway/src/server.ts`, `packages/storage/src/sqlite-store.ts` |

### Story Acceptance Criteria

- **E7-S1 — Schemas & Security Policies**
  - Define Zod schemas for `MarketplaceManifest` (`marketplace.json`), `PluginManifest` (`plugin.json`), `AgentDefinition` (`.agent.md`), and `SkillManifest`. Unknown top-level fields strip gracefully; nested `userConfig`, `channels`, and `lspServers` validate `.strict()`.
  - Enforce official-name anti-impersonation checks, `strictKnownMarketplaces` / `blockedMarketplaces` (`hostPattern`, `pathPattern`), and SHA-256 checksum / semver lockfile verification.

- **E7-S2 — `MarketplaceReconciler` & CLI Lifecycle**
  - Implement declarative intent (`settings.json` cascade + `--add-dir`) vs. materialized state (`known_marketplaces.json`, `installed_plugins.json`, versioned cache dir) reconciliation with git worktree canonicalization.
  - Support all 9 marketplace sources (`url`, `github` sparse-cone checkout, `git`, `npm`, `file`, `directory`, `settings`, `hostPattern`, `pathPattern`) and 6 plugin source variants.
  - Ship `harness marketplace search|install|update|remove|verify` CLI subcommands and interactive `/plugin` TUI browser.

- **E7-S3 — Agent Registry, `.mcpb` & Security Stripping**
  - Parse `.agent.md` manifests (role, model/effort, tool allowlists, permissions, skills, MCP refs, `handoffs:` pipelines) and register them into `SubagentOrchestrator` / `CoordinatorMode`.
  - Support `.mcpb`/`.dxt` MCP bundle unpacking and route plugin `userConfig` secrets directly into `TokenVault` (`AES-256-GCM`) without writing plaintext to settings files.
  - **Security Boundary:** Automatically strip `permissionMode`, `hooks`, and `mcpServers` overrides when loading agents from untrusted third-party plugins unless explicitly elevated by user policy.

- **E7-S4 — Gateway Registry Endpoints**
  - Expose `GET /api/marketplace/catalog`, `POST /api/marketplace/install`, and `POST /api/marketplace/registries` on `GatewayServer` so Desktop and Web UI share one installation backend with CLI.

---

## 5. EPIC-8 (Phase 7): Cross-Platform Tauri v2 Desktop App, SEP-1865 Canvas Plugins, `@pierre/diffs` & ACP

**Goal:** Build the lightweight Tauri v2 Desktop companion decoupled over the daemon protocol, featuring first-class `@pierre/diffs` code review, sandboxed SEP-1865 MCP App canvases, and full bidirectional ACP + LSP IDE integration.

| Story ID | Title | Pts | Dependencies | Target Package / File Paths |
| :--- | :--- | :---: | :--- | :--- |
| **E8-S1** | Tauri v2 Rust Shell, `externalBin` Bun Sidecar Supervisor, `harness://` Deep Links & Ed25519 Updater | **8** | E6-S1, E7-S4 | `apps/desktop/src-tauri/tauri.conf.json`, `apps/desktop/src-tauri/src/main.rs`, `apps/desktop/src-tauri/src/sidecar.rs` |
| **E8-S2** | React/Vite Workbench UI (Multi-Session Sidebar, Agent Inbox, `xterm.js`, Mode/Model/Rewind Drawers) | **8** | E8-S1, E6-S4, E6-S5 | `apps/desktop/src/App.tsx`, `apps/desktop/src/components/Sidebar.tsx`, `apps/desktop/src/components/TerminalPane.tsx`, `apps/desktop/src/components/ApprovalModal.tsx`, `packages/channels/src/rpc/json-rpc-server.ts` |
| **E8-S3** | Structured Diff Events (`write`/`hashline_edit`) & `@pierre/diffs` + Monaco Interactive Review | **8** | E8-S2, E6-S5 | `packages/core/src/types.ts`, `packages/tools/src/builtin/write.ts`, `packages/tools/src/builtin/hashline-edit.ts`, `apps/desktop/src/components/DiffViewer.tsx` |
| **E8-S4** | 3-Tier Plugin Canvas Host (`SEP-1865` MCP Apps `ui://` Iframe, Generative UI, `sidecar://`) | **8** | E8-S2, E7-S3 | `packages/core/src/types.ts`, `packages/extensibility/src/mcp-manager.ts`, `apps/desktop/src/components/CanvasHost.tsx`, `packages/channels/src/web/web-ui.ts` |
| **E8-S5** | Bidirectional ACP Capabilities (`fs/*`, `terminal/*`, `plan`, `set_model`) & Post-Edit `LspClient` Diagnostics | **7** | E6-S2, E6-S4 | `packages/channels/src/acp/acp-adapter.ts`, `packages/channels/src/acp/lsp-client.ts`, `packages/core/src/agent-engine.ts` |

### Story Acceptance Criteria

- **E8-S1 — Tauri v2 Shell & Sidecar Supervision**
  - Desktop app starts in `<500 ms` with `<80 MB` idle RSS, probes `~/.harness/daemon.sock` / `127.0.0.1:18789`, and spawns the compiled Bun binary via `externalBin` with an ephemeral per-boot bearer token if no daemon is active.
  - Registers OS custom URI scheme `harness://install?...` and `harness://oauth/callback?...`, routing verified Marketplace install intents to a Desktop confirmation modal.
  - Configures `tauri-plugin-updater` with mandatory Ed25519 signature verification (`latest.json`).

- **E8-S2 — Desktop Workbench & RPC Parity**
  - Upgrade `JsonRpcServer` and `GatewayServer` WS/HTTP APIs with bidirectional RPCs for `mode/set`, `model/set`, `checkpoint/list`, `checkpoint/rewind`, `permission/resolve`, and `marketplace/install`.
  - Render multi-session sidebar, subagent run inbox, split Chat + Canvas/Diff workspace, integrated `xterm.js` PTY terminal, `/model` & `/mode` switchers, and interactive `/rewind` timeline slider.

- **E8-S3 — Structured Diffs & `@pierre/diffs` Hunk Review**
  - Emit `diff.proposed` events containing `{ path, before, after, unifiedDiff, hunks[] }` from `write` and `hashline_edit` (and commit-to-commit diffs from `ShadowGit.diffSnapshots()`).
  - Render diffs off the main thread using `@pierre/diffs` (Web Worker + Shiki + Shadow DOM + virtualization) with inline hunk-level `Accept`, `Reject`, and `Comment` annotations, plus one-click toggle into Monaco Editor for manual editing.

- **E8-S4 — SEP-1865 MCP Apps Canvas Host**
  - Add `canvas.render` and `canvas.update` events to `HarnessEvent` (`packages/core/src/types.ts`).
  - Render MCP resources (`_meta.ui.resourceUri`, `ui://...`) inside a strictly sandboxed `<iframe>` (`sandbox="allow-scripts"`, unique origin, `default-src 'none'` CSP) communicating over `AppBridge` JSON-RPC `postMessage`.
  - Intercept guest `tools/call` requests in the host to enforce RBAC and `ApprovalMode` confirmation before forwarding to `McpManager`. Lazy-mount visible canvases and dehydrate off-screen historical iframes.

- **E8-S5 — Bidirectional ACP & LSP Diagnostics**
  - Extend `AcpAdapter` to support client-side `fs/read_text_file`, `fs/write_text_file`, `terminal/*`, `session/request_permission`, `session/set_mode`, `session/set_model`, structured `plan` updates, diff blocks, and `image`/`audio` capability flags.
  - Wire `LspClient` into post-edit tool execution so TypeScript/language diagnostics automatically surface in `AgentEngine` context and Desktop diagnostic gutters.

---

## 6. EPIC-9 (Phase 8): Perplexity-Space Remote Containers, Multiplayer Room Orchestrator & Shared Memory Artifacts

**Goal:** Deliver persistent **Agentic Spaces** backed by gVisor-hardened remote sandboxes, zero-trust credential proxying, and real-time multi-human + multi-agent multiplayer rooms with RBAC/ReBAC memory scoping.

| Story ID | Title | Pts | Dependencies | Target Package / File Paths |
| :--- | :--- | :---: | :--- | :--- |
| **E9-S1** | Persistent `Space` Entity, Blueprints, Reference Docs & Connector Binding | **5** | E6-S1, E7-S3 | `packages/core/src/spaces.ts`, `packages/storage/src/sqlite-store.ts`, `packages/gateway/src/server.ts` |
| **E9-S2** | `harness-envd` Daemon, `GceSpotGvisorProvider`, `CloudRunJobProvider` & Multi-Client PTY/Coalescer | **13** | E9-S1, E8-S2 | `apps/envd/src/index.ts`, `packages/sandbox/src/backends/microvm.ts`, `packages/sandbox/src/backends/gce-spot.ts`, `packages/sandbox/src/backends/cloud-run-job.ts`, `packages/channels/src/messaging/coalescer.ts` |
| **E9-S3** | Zero-Trust eBPF Network Namespace & MITM TLS Egress Secret-Injection Proxy | **8** | E9-S2 | `packages/sandbox/src/egress-proxy.ts`, `deploy/sandbox/netns-ebpf.sh`, `packages/extensibility/src/token-vault.ts` |
| **E9-S4** | Multiplayer Room Orchestrator, Firebase Auth RBAC/ReBAC, Yjs CRDT, Fenced Leases & Swarm Mailboxes | **10** | E9-S1, E8-S3 | `packages/gateway/src/auth-middleware.ts`, `packages/gateway/src/room-actor.ts`, `packages/orchestration/src/mailbox.ts`, `packages/orchestration/src/task-graph.ts`, `packages/orchestration/src/coordinator.ts` |
| **E9-S5** | Shared Memory Artifacts (`etag` Versioning, Provenance Log) & `AutoDream` Consolidation | **6** | E9-S4 | `packages/core/src/memory.ts`, `packages/core/src/shared-artifacts.ts`, `packages/core/src/auto-dream.ts`, `packages/gateway/src/cron.ts` |

### Story Acceptance Criteria

- **E9-S1 — `Space` Entity & Blueprints**
  - Define the `Space` data model (`spaceId`, `name`, `instructions`, `imageHash`, `egressPolicy`, `pinnedDocs[]`, `mcpConnectorIds[]`, `cronTriggers[]`, `ownerId`) persisted in `SqliteStore` / Firestore and managed via `/api/spaces/*` and Desktop UI.

- **E9-S2 — `harness-envd` & Cloud Sandbox Providers**
  - Build `harness-envd` (in-sandbox daemon) multiplexing raw PTY (`openpty` + `SIGWINCH`), `inotify`-debounced unified diffs, and action execution over authenticated WSS.
  - Implement `GceSpotGvisorProvider` (implementing `MicroVmProvider`): boots GCE Spot VM (`e2-medium` / `e2-standard-2`) running Docker + `runsc` (gVisor), syncs workspace + `ShadowGit` packfiles from GCS onto local POSIX disk (never GCS FUSE for mutable code), enforces a 15-minute idle auto-stop, and traps 30s ACPI `SIGTERM` preemption to flush checkpoints back to GCS.
  - Implement `CloudRunJobProvider` for 1–10 min headless cron/batch runs, plus `StreamCoalescer` stripping ANSI codes and throttling updates (1.5–3s ring-buffered cards with inline `Approve`/`Abort` buttons) for Telegram/Slack/Discord.

- **E9-S3 — Zero-Trust Egress & On-the-Wire Secret Injection**
  - Configure default-deny egress inside the sandbox netns (eBPF/nftables) routing all outbound HTTP/HTTPS through `EgressProxy`.
  - Inject only opaque placeholder tokens (e.g., `harness_ph_...`) into container env; `EgressProxy` verifies per-Space domain allowlists, blocks RFC1918/metadata IPs (`169.254.169.254`), terminates TLS via per-Space ephemeral CA, and swaps in real credentials from `TokenVault`/Secret Manager only on matching upstream hosts.

- **E9-S4 — Multiplayer Room Orchestrator & Swarm Coordination**
  - Verify Firebase Auth / Identity Platform JWTs in `GatewayServer`, attaching `actorId`, `actorType: "human" | "agent"`, and Space RBAC (`owner`, `editor`, `viewer`, `approver`).
  - Implement single-writer `RoomActor` serializing turn queues, block-level leases with monotonic `lease_epoch` fencing tokens, HITL approval queues, and shadow-worktree Diff-Preview merges on revision conflicts, alongside embedded `Y.Doc` (Yjs) CRDT sync and volatile `Awareness` agent intent banners (`focus`, `intent`).
  - Upgrade `CoordinatorMode` with file-locked Swarm Mailboxes, a Shared Task Graph, and worker-to-coordinator permission bubbling.

- **E9-S5 — Shared Memory Artifacts & `AutoDream`**
  - Support versioned collaborative artifacts (`etag` optimistic locking, dual-identity `actorId` + `onBehalfOfUserId` + `approvedByUserId` audit log) with **RBAC ∩ ReBAC** pre-retrieval SQL/vector filtering (`WHERE space_id = $1 AND acl_tag = ANY(...)`) to eliminate confused-deputy leaks.
  - Schedule background `AutoDream` consolidation jobs via `CronScheduler` / Cloud Run Jobs to distill episodic thread memories into Space Canon.

---

## 7. EPIC-10 (Phase 9): GCP `<$40/mo` IaC Deployment, 8-Target Cross-Platform Binaries & Launch Website

**Goal:** Ship Harness v2 to production within a hard `<$40/month` GCP credit ceiling, automate signed cross-platform binary releases across all major package managers, and launch the public website & Marketplace portal.

| Story ID | Title | Pts | Dependencies | Target Package / File Paths |
| :--- | :--- | :---: | :--- | :--- |
| **E10-S1** | `CloudStorageAdapter` (Firestore + GCS/Litestream) & Cloud-Mode Gateway Hardening | **8** | E9-S4 | `packages/storage/src/storage-adapter.ts`, `packages/storage/src/cloud-adapter.ts`, `packages/gateway/src/server.ts` |
| **E10-S2** | GCP `<$40/mo` Dockerfiles, Terraform IaC, `e2-micro` Profile & `$25/$35/$40` Budget Guardrails | **8** | E10-S1, E9-S2 | `deploy/docker/gateway.Dockerfile`, `deploy/docker/space-sandbox.Dockerfile`, `deploy/terraform/*.tf`, `deploy/budget-guard/index.ts`, `deploy/gcloud/bootstrap.sh` |
| **E10-S3** | 8-Target `bun build --compile`, macOS/Win Signing, GitHub Releases, Brew/WinGet & `harness upgrade` | **10** | E8-S1 | `.github/workflows/release.yml`, `deploy/signing/entitlements.plist`, `packages/cli/src/upgrade.ts`, `apps/web/public/install.sh`, `apps/web/public/install.ps1` |
| **E10-S4** | Launch Website & Marketplace Portal (Next.js + Fumadocs, 3-Tier OS/Arch Hero, `@pierre/diffs` Showcase, `/llms.txt`) | **8** | E7-S4, E8-S3, E10-S3 | `apps/web/src/app/**`, `apps/web/src/components/DownloadHero.tsx`, `apps/web/src/components/TraceShowcase.tsx`, `apps/web/content/docs/**`, `firebase.json` |

### Story Acceptance Criteria

- **E10-S1 — Hybrid Cloud Storage & Cloud Run Gateway**
  - Extract `StorageAdapter` interface implemented by `SqliteStore` (local) and `CloudStorageAdapter` (Firestore Native for rooms/presence/approvals/registries + GCS Standard & Litestream WAL for transcripts/ShadowGit/artifacts).
  - Update `GatewayServer` to bind `0.0.0.0:$PORT`, support `SIGTERM` graceful WebSocket drain, replay missed events via `lastEventId` from Firestore on reconnect, and emit GCP Cloud Logging structured JSON.

- **E10-S2 — GCP `<$40/mo` IaC & Automated Spend Circuit Breaker**
  - Provision Cloud Run (`--min-instances=0 --max-instances=3 --timeout=3600`, `concurrency=80`), Firestore Native, GCS Standard, Artifact Registry (2-digest cleanup policy), Secret Manager (`<=6` versions), Identity Platform, GCE Spot template, Cloud Logging exclusion filters (`/health`, `DEBUG`), and an optional `$0/mo` solo `e2-micro` + Cloudflare Tunnel Terraform workspace.
  - Deploy the `budget-guard` Cloud Run Function wired to Cloud Billing Pub/Sub alerts enforcing Tier 1 (`$25` warn + 5-min idle shrink), Tier 2 (`$35` stop Spot VMs + `remoteSpacesEnabled=false`), and Tier 3 (`$40` GCP native spend caps + optional billing detach kill switch).
  - Verify dry-run cost projections remain `<$30/mo` for Moderate Active Team usage (`$5.69/mo` Idle/Solo).

- **E10-S3 — 8-Target Binary Pipeline & Package Managers**
  - `.github/workflows/release.yml` cross-compiles all 8 `bun build --compile` CLI targets (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-x64-musl`, `linux-arm64`, `linux-arm64-musl`, `windows-x64`, `windows-arm64`) and builds Tauri v2 `.dmg`, `.msi`/NSIS, `.AppImage`/`.deb` installers.
  - Sign macOS Mach-O binaries and `.dmg` with `entitlements.plist` (JSC JIT) + `codesign` + `xcrun notarytool` + `stapler`; sign Windows `.exe`/`.msi` with Authenticode + RFC-3161 SHA-256 timestamping.
  - Publish assets to GitHub Releases alongside `SHA256SUMS.txt`, SLSA build provenance (`actions/attest-build-provenance`), and signed `latest.json`, auto-updating Homebrew Tap (`Formula` + `Cask`), WinGet (`wingetcreate`), `install.sh`, `install.ps1`, and `harness upgrade`.

- **E10-S4 — Launch Website & Marketplace Portal**
  - Deploy Next.js + Fumadocs site to Firebase Hosting (`$0/mo` tier) with Orama docs search, Zod-generated CLI/RPC docs, and `/llms.txt` / `/llms-full.txt`.
  - Ship the 3-tier OS/CPU auto-detect Download Hero (UA Client Hints → WebGL `UNMASKED_RENDERER_WEBGL` Apple GPU regex → Universal `.dmg` / switcher + CLI tabs), live `@pierre/diffs` + SEP-1865 MCP Canvas trace showcase, and `/marketplace` catalog with `harness://install` Desktop deep links.
