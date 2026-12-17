# Harness Documentation Hub

> **Universal Multi-Channel AI Agent Harness** — Research synthesis across 11 production harnesses, v1–v4 architecture specifications, engineering plans (`plan-v2`, `plan-v3`, `plan-v4`), and Electron 35 Desktop + `<$40/mo` GCP cloud infrastructure guides.

---

## 1. Quick Reading Guide

| Role / Goal | Recommended Reading Order |
| :--- | :--- |
| **Current Audit & Production Readiness (v4)** | 1. [v4 Audit & Implementation Plan](./plan-v4/v4-audit-and-implementation-plan.md) → 2. [v3 Implementation Plan](./plan-v3/00-implementation-plan.md) |
| **Engineering Onboarding (v1 → v2)** | 1. [v1 Codebase Gap Analysis](./architecture/v1-codebase-gap-analysis.md) → 2. [v2 Epics & Stories](./roadmap/v2-epics-and-stories.md) |
| **Runtime, Safety & Checkpoints** | 1. [Approval Modes, Model Selector & `/rewind`](./architecture/approval-modes-model-selector-and-rewind.md) → 2. [Marketplace & Registries](./architecture/marketplace-and-registries.md) |
| **Desktop, Diffs, Canvases & Cloud** | 1. [Desktop, Canvases, Diffs & ACP/LSP](./architecture/desktop-canvas-diff-and-acp.md) → 2. [Remote Containers & Multiplayer](./architecture/remote-containers-and-multiplayer.md) → 3. [GCP `<$40/mo` & Launch Website](./architecture/gcp-production-and-launch-website.md) |
| **Cross-Harness Research & Blueprint** | 1. [Master Comparison & Blueprint](./research/master-comparison-and-blueprint.md) → 2. [v2 Research Audit](./research/v2/00-README.md) |

---

## 2. Platform Evolution (`v1` → `v2` → `v3` → `v4`)

- **v1 Baseline (`Epics 1–5`):** 9 workspace packages (`core`, `storage`, `tools`, `sandbox`, `extensibility`, `orchestration`, `gateway`, `channels`, `cli`).
- **v2 Roadmap (`Epics 6–10`, `plan-v2`):** Live `@ai-sdk/*` routing, 4 `ApprovalMode` policies (`manual`, `agent_auto`, `classifier_auto`, `full_auto`), atomic `JsonlTree` + `ShadowGit` `/rewind` checkpoints, Marketplace & `.mcpb`/OAuth registries, Desktop workbench + SEP-1865 canvases + `@pierre/diffs` + ACP/LSP, Remote Container Spaces (GCE Spot + gVisor + MITM egress + Yjs `RoomActor`), and `<$40/mo` GCP production deployment + Launch Website.
- **v3 Remediation (`E01–E14`, `plan-v3` & `research/v2`):** Session isolation, Electron 35 Desktop migration, Turn Items v2 (`seq`) protocol, single persistent WebSocket transport in Desktop, `ProcessManager` + `PtyHost`, OKLCH design system, KV-cache & small-model hardening, `rg` search & rich `@` mentions, and `FileHistory` checkpoints.
- **v4 Production Hardening (`V4-E01`–`V4-E10`, `plan-v4`):** Dual-target security & readiness audit covering Target A (local Electron 35 Desktop daemon) and Target B (multi-tenant Cloud Run + Firestore/GCS + GCE Spot gVisor + `budget-guard`), fail-closed `StreamingToolExecutor`/auth/`TokenVault`, async `StorageAdapter` unification, CI/CD SHA-pinning, and multi-target regression gates.

---

## 3. Complete Documentation Index (48 Documents)

### A. Implementation Plans (`plan-v2`, `plan-v3`, `plan-v4` — 19 Docs)

| Document | Focus |
| :--- | :--- |
| [v4-audit-and-implementation-plan.md](./plan-v4/v4-audit-and-implementation-plan.md) | Comprehensive v4 dual-target audit & 10-epic (`V4-E01`–`V4-E10`, 41 stories) remediation blueprint |
| [plan-v3/00-implementation-plan.md](./plan-v3/00-implementation-plan.md) | Master v3 implementation plan across 14 epics (`E01–E14`, 63 stories) |
| [plan-v3/01-master-gap-traceability.md](./plan-v3/01-master-gap-traceability.md) | Cross-reference mapping `research/v2` findings to `E01–E14` stories |
| [E01-session-isolation-and-concurrency.md](./plan-v3/epics/E01-session-isolation-and-concurrency.md) | `SessionRuntimeRegistry`, worktree authority, Electron watchers, and async `JsonlTree` |
| [E02-security-sandboxing-and-approvals.md](./plan-v3/epics/E02-security-sandboxing-and-approvals.md) | `PathGuard`, Seatbelt/bwrap, PTY env stripping, `X-Harness-UI-Cap`, and `TwoStageXmlSafetyClassifier` |
| [E03-desktop-mirages-and-settings-hygiene.md](./plan-v3/epics/E03-desktop-mirages-and-settings-hygiene.md) | `DiffViewer` disk save, `/redo` & `/fork`, Electron 35 settings wiring, and launch copy sync |
| [E04-turn-items-v2-protocol-and-engine.md](./plan-v3/epics/E04-turn-items-v2-protocol-and-engine.md) | Turn Items v2 (`seq`, 10 `TurnItem` types), `LocalSqliteStorageAdapter`, `/turns`, `/events?sinceSeq=` |
| [E05-streaming-clients-desktop-tui-acp.md](./plan-v3/epics/E05-streaming-clients-desktop-tui-acp.md) | Single persistent WebSocket `DaemonClient`, `turnItemsReducer`, TUI/RPC/ACP/Web/Coalescer |
| [E06-process-manager-and-background-tasks.md](./plan-v3/epics/E06-process-manager-and-background-tasks.md) | `ProcessManager` (`-pgid`), `OutputStore`, `yieldMs` + `task_*`, `TaskRegistry`, `NotificationQueue` |
| [E07-persistent-pty-host-and-terminal-ux.md](./plan-v3/epics/E07-persistent-pty-host-and-terminal-ux.md) | `PtyHost` persistent shells, 64 KB scrollback, `CommandCard`, Tasks drawer, `!cmd` bash mode |
| [E08-oklch-design-system-and-a11y.md](./plan-v3/epics/E08-oklch-design-system-and-a11y.md) | OKLCH tokens, WCAG AA contrast suite, `stylelint`, ARIA landmarks, `./` relative assets |
| [E09-flagship-chrome-transcript-and-responsive-layout.md](./plan-v3/epics/E09-flagship-chrome-transcript-and-responsive-layout.md) | Flagship chrome, Shiki + `@tanstack/react-virtual`, 9-section `SettingsView`, `⌘K` palette |
| [E10-shared-daemon-onboarding-and-ergonomics.md](./plan-v3/epics/E10-shared-daemon-onboarding-and-ergonomics.md) | `daemon.json` auto-attach, `CronScheduler`, hot-reload secrets, `OnboardingModal`, `keybindings.json` |
| [E11-kv-cache-compaction-and-small-models.md](./plan-v3/epics/E11-kv-cache-compaction-and-small-models.md) | Anthropic `cacheControl`, prefix stability, 3-tier compaction, Ollama `num_ctx` & `<think>` |
| [E12-indexing-mentions-search-and-lsp.md](./plan-v3/epics/E12-indexing-mentions-search-and-lsp.md) | `rg` `grep`/`glob`, `web_search`, `/api/workspace/search`, rich `@` mentions, lazy `LspClient` |
| [E13-file-history-checkpoints-and-worktree-subagents.md](./plan-v3/epics/E13-file-history-checkpoints-and-worktree-subagents.md) | `FileHistory`, SQLite redo stack, `spawn_subagent` worktrees, `CacheSafeParams`, `CoordinatorMode` |
| [E14-extensibility-cloud-spaces-and-channels.md](./plan-v3/epics/E14-extensibility-cloud-spaces-and-channels.md) | MCP/Skill/Plugin/`.mcpb` wiring, `EnvdServer`, `RoomActor`, `CloudStorageAdapter`, `budget-guard` |
| [plan-v2/implementation-plan.md](./plan-v2/implementation-plan.md) | v2 architecture implementation blueprint |
| [plan-v2/epics-and-stories.md](./plan-v2/epics-and-stories.md) | v2 delivery backlog (`Epics 6–10`) |

### B. v2 Architecture Specifications (6 Docs)

| Document | Focus |
| :--- | :--- |
| [v1-codebase-gap-analysis.md](./architecture/v1-codebase-gap-analysis.md) | File-level audit of all 9 v1 packages, 4 structural cross-cutting gaps, and the 10-area v1 → v2 gap matrix |
| [approval-modes-model-selector-and-rewind.md](./architecture/approval-modes-model-selector-and-rewind.md) | 4-mode `ApprovalMode` state machine & 2-stage classifier, live `ModelRegistry` & 529 fallback, and atomic `CheckpointManager` (`/rewind`) |
| [marketplace-and-registries.md](./architecture/marketplace-and-registries.md) | Zod catalog/manifest schemas, `MarketplaceReconciler` (9 marketplace / 6 plugin sources), `.agent.md` & `.mcpb` lifecycles, and security policies |
| [desktop-canvas-diff-and-acp.md](./architecture/desktop-canvas-diff-and-acp.md) | Electron 35 shell + Bun sidecar, SEP-1865 MCP Apps iframe host, `@pierre/diffs` + Monaco review, and bidirectional ACP + LSP |
| [remote-containers-and-multiplayer.md](./architecture/remote-containers-and-multiplayer.md) | Agentic Spaces, gVisor/Firecracker runtime + zero-trust MITM egress, Room Actor + Yjs CRDTs, fenced leases, and RBAC/ReBAC Shared Memory |
| [gcp-production-and-launch-website.md](./architecture/gcp-production-and-launch-website.md) | `<$40/mo` GCP topology & itemized budgets, `$25/$35/$40` circuit breakers, 8-target `bun build --compile` + Electron 35 signing/releases, and Launch Website |

### C. Engineering Roadmap (1 Doc)

| Document | Focus |
| :--- | :--- |
| [v2-epics-and-stories.md](./roadmap/v2-epics-and-stories.md) | v1 baseline summary (`Epics 1–5`) and complete v2 backlog (`Epics 6–10`, Phases 5–9) with story points, file paths, dependencies, and acceptance criteria |

### D. v2 Research Audit (`research/v2` — 6 Docs)

| Document | Focus |
| :--- | :--- |
| [research/v2/00-README.md](./research/v2/00-README.md) | Index and synthesis of v2 gap audit documents |
| [research/v2/01-current-state-audit.md](./research/v2/01-current-state-audit.md) | Subsystem-by-subsystem audit of v2 implementation gaps |
| [research/v2/02-turn-streaming-events.md](./research/v2/02-turn-streaming-events.md) | Turn Items v2 protocol and streaming transport analysis |
| [research/v2/03-terminal-background-tasks.md](./research/v2/03-terminal-background-tasks.md) | `ProcessManager`, `OutputStore`, and `PtyHost` architecture |
| [research/v2/04-design-system-ux.md](./research/v2/04-design-system-ux.md) | OKLCH token ladder, accessibility, and Desktop workbench UX |
| [research/v2/05-architecture-scaling-gaps.md](./research/v2/05-architecture-scaling-gaps.md) | Context budgets, search/LSP scaling, and multi-replica cloud gaps |

### E. Master Synthesis & Blueprint (1 Doc)

| Document | Focus |
| :--- | :--- |
| [master-comparison-and-blueprint.md](./research/master-comparison-and-blueprint.md) | Cross-harness synthesis across 11 production harnesses + academic literature, prioritized requirements, and universal target architecture |

### F. Harness Deep Dives (9 Docs · 11 Harnesses)

| Document | Harness(es) | Highlights |
| :--- | :--- | :--- |
| [claude-code.md](./research/harnesses/claude-code.md) | **Claude Code** | Source-verified analysis of plugins/marketplaces, auto-classifier, model routing, `/rewind`, diffs/remote control, swarms, and `AutoDream` |
| [codex-agy-copilot.md](./research/harnesses/codex-agy-copilot.md) | **OpenAI Codex, Google Antigravity (AGY), GitHub Copilot Agent** | `codex app-server` & OS sandboxes; AGY `/swarm`, MCP Apps & Generative UI; Copilot Agent HQ, checkpoints & `.agent.md` handoffs |
| [opencode.md](./research/harnesses/opencode.md) | **OpenCode** (`anomalyco/opencode`) | Decoupled Hono HTTP/SSE runtime, SQLite WAL, ShadowGit `/undo`, `FileTime` locks, `opencode acp`, and `@opencode-ai/plugin` |
| [openclaw.md](./research/harnesses/openclaw.md) | **OpenClaw** (`openclaw/openclaw`) | Always-on Gateway (`:18789`), 20+ messaging channels, lane-aware FIFO queues, embedded Pi runtime, Canvas (`A2UI`), and `dmPolicy` pairing |
| [pi.md](./research/harnesses/pi.md) | **Pi** (`pi-mono` / `pi-coding-agent`) | Minimalist 4-tool core, JSONL tree sessions (`/tree`), dual `steer`/`followUp` queues, and hot-reloadable TypeScript extensions |
| [omp.md](./research/harnesses/omp.md) | **Oh My Pi** (`can1357/oh-my-pi`) | Bun + Rust N-API hybrid, `hashline` / Tree-sitter `ast-edit`, 14+ LSP & 28+ DAP ops, persistent kernels, and worktree subagent colony |
| [hermes.md](./research/harnesses/hermes.md) | **Hermes Agent** (`NousResearch/hermes-agent`) | Python `AIAgent` + `hermes gateway`, `execute_code` UDS RPC programmatic tool calling, `async_delegation`, FTS5, and skills |
| [amp.md](./research/harnesses/amp.md) | **Amp** (`ampcode.com`) | Proprietary SaaS thread sync, `@ampcode/sdk`, `AGENTS.md`, `SKILL.md`, MCP integration, and model-routing architecture |
| [fx.md](./research/harnesses/fx.md) | **`fx`** (`vercel-labs/fx`) | Apache-2.0 Zig native coding agent harness, `libfx` embeddable runtime, and `@ai-sdk/harness-fx` adapter |

### G. Category & Literature Deep Dives (6 Docs)

| Document | Focus |
| :--- | :--- |
| [architecture-and-runtime.md](./research/categories/architecture-and-runtime.md) | Core runtime loops, persistence engines, context compaction, and memory management across surveyed harnesses |
| [tool-calling-and-race-conditions.md](./research/categories/tool-calling-and-race-conditions.md) | Tool schemas, parallel vs. serial scheduling, file/session/abort race prevention, and sandboxing boundaries |
| [extensibility-mcp-skills-plugins.md](./research/categories/extensibility-mcp-skills-plugins.md) | MCP transports/OAuth, `SKILL.md` progressive disclosure, plugin lifecycle hooks, and SaaS credential vaults |
| [subagents-and-orchestration.md](./research/categories/subagents-and-orchestration.md) | Subagent spawning, context forking, worktree isolation, step budgets, and multi-agent coordination |
| [multi-channel-and-user-flows.md](./research/categories/multi-channel-and-user-flows.md) | TUI, Desktop, Web, IDE (ACP/LSP), and messaging gateway distribution patterns and stream coalescing |
| [research-papers-and-literature.md](./research/categories/research-papers-and-literature.md) | Foundational academic papers, open protocols (MCP, ACP, A2A, SEP-1865), and production harness engineering survey |
