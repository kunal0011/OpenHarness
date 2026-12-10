# Harness Documentation Hub

> **Universal Multi-Channel AI Agent Harness** — Research synthesis across 11 production harnesses, v1 codebase audit, v2 target architecture specifications, and the engineering delivery roadmap (`Epics 6–10` / `Phases 5–9`).

---

## 1. Quick Reading Guide

| Role / Goal | Recommended Reading Order |
| :--- | :--- |
| **Engineering Onboarding (v1 → v2)** | 1. [v1 Codebase Gap Analysis](./architecture/v1-codebase-gap-analysis.md) → 2. [v2 Epics & Stories](./roadmap/v2-epics-and-stories.md) |
| **Runtime, Safety & Checkpoints** | 1. [Approval Modes, Model Selector & `/rewind`](./architecture/approval-modes-model-selector-and-rewind.md) → 2. [Marketplace & Registries](./architecture/marketplace-and-registries.md) |
| **Desktop, Diffs, Canvases & Cloud** | 1. [Desktop, Canvases, Diffs & ACP/LSP](./architecture/desktop-canvas-diff-and-acp.md) → 2. [Remote Containers & Multiplayer](./architecture/remote-containers-and-multiplayer.md) → 3. [GCP `<$40/mo` & Launch Website](./architecture/gcp-production-and-launch-website.md) |
| **Cross-Harness Research & Blueprint** | 1. [Master Comparison & Blueprint](./research/master-comparison-and-blueprint.md) → Category & Harness Deep Dives below |

---

## 2. v1 Baseline Status vs. v2 Roadmap Summary

- **v1 Status (`Epics 1–5`, implemented in `packages/`):** The Bun + TypeScript monorepo provides **9 tested workspace packages** (`core`, `storage`, `tools`, `sandbox`, `extensibility`, `orchestration`, `gateway`, `channels`, `cli`). However, the live CLI entrypoint (`packages/cli/src/index.ts`) leaves `@harness/sandbox`, `@harness/extensibility`, `@harness/orchestration`, `CronScheduler`, and `LspClient` unwired, stubs `resolveModel()` with a string cast, bypasses permissions/hooks/sandboxes inside `StreamingToolExecutor`, and maintains split-brain timelines between `JsonlTree` (branching DAG) and `ShadowGit` (linear cursor).
- **v2 Roadmap (`Epics 6–10`, `Phases 5–9`, `175` Story Points):**
  - **EPIC-6 (Phase 5):** Wire v1 packages end-to-end, add live `@ai-sdk/*` multi-provider routing & `/model` selector, implement 4 `ApprovalMode` policies (`manual`, `agent_auto`, `classifier_auto`, `full_auto`), and unify `JsonlTree` + `ShadowGit` into atomic `/rewind` checkpoints.
  - **EPIC-7 (Phase 6):** Ship multi-source custom Marketplaces and unified Agent (`.agent.md`), Skill (`SKILL.md`), Plugin, and MCP (`.mcpb`/OAuth) registries with intent-vs-state reconciliation and security boundary stripping.
  - **EPIC-8 (Phase 7):** Build the Tauri v2 Desktop App (decoupled over the local Bun daemon), SEP-1865 MCP App iframe canvases, `@pierre/diffs` + Monaco interactive code review, and full bidirectional ACP + post-edit LSP diagnostics.
  - **EPIC-9 (Phase 8):** Launch Perplexity-Space-style Remote Container Spaces (`GceSpotGvisorProvider`, eBPF + MITM TLS secret-injecting egress proxy, 15-min idle sleep) and the Authoritative Room Actor + Yjs CRDT Multiplayer Orchestrator with RBAC/ReBAC Shared Memory Artifacts and `AutoDream`.
  - **EPIC-10 (Phase 9):** Deploy production GCP infrastructure strictly under **`$40/mo`** (`$5.69/mo` solo, `$29.62/mo` active team) with `$25/$35/$40` automated Pub/Sub budget circuit breakers, 8-target `bun build --compile` binaries + signed Tauri Desktop installers, and the Next.js + Fumadocs Launch Website.

---

## 3. Complete Documentation Index (23 Documents)

### A. v2 Architecture Specifications (6 Docs)

| Document | Focus |
| :--- | :--- |
| [v1-codebase-gap-analysis.md](./architecture/v1-codebase-gap-analysis.md) | File-level audit of all 9 v1 packages, 4 structural cross-cutting gaps, and the 10-area v1 → v2 gap matrix |
| [approval-modes-model-selector-and-rewind.md](./architecture/approval-modes-model-selector-and-rewind.md) | 4-mode `ApprovalMode` state machine & 2-stage classifier, live `ModelRegistry` & 529 fallback, and atomic `CheckpointManager` (`/rewind`) |
| [marketplace-and-registries.md](./architecture/marketplace-and-registries.md) | Zod catalog/manifest schemas, `MarketplaceReconciler` (9 marketplace / 6 plugin sources), `.agent.md` & `.mcpb` lifecycles, and security policies |
| [desktop-canvas-diff-and-acp.md](./architecture/desktop-canvas-diff-and-acp.md) | Tauri v2 shell + Bun sidecar, SEP-1865 MCP Apps iframe host, `@pierre/diffs` + Monaco review, and bidirectional ACP + LSP |
| [remote-containers-and-multiplayer.md](./architecture/remote-containers-and-multiplayer.md) | Agentic Spaces, gVisor/Firecracker runtime + zero-trust MITM egress, Room Actor + Yjs CRDTs, fenced leases, and RBAC/ReBAC Shared Memory |
| [gcp-production-and-launch-website.md](./architecture/gcp-production-and-launch-website.md) | `<$40/mo` GCP topology & itemized budgets, `$25/$35/$40` circuit breakers, 8-target `bun build --compile` signing/releases, and Launch Website |

### B. Engineering Roadmap (1 Doc)

| Document | Focus |
| :--- | :--- |
| [v2-epics-and-stories.md](./roadmap/v2-epics-and-stories.md) | v1 baseline summary (`Epics 1–5`) and complete v2 backlog (`Epics 6–10`, Phases 5–9) with story points, file paths, dependencies, and acceptance criteria |

### C. Master Synthesis & Blueprint (1 Doc)

| Document | Focus |
| :--- | :--- |
| [master-comparison-and-blueprint.md](./research/master-comparison-and-blueprint.md) | Cross-harness synthesis across 11 production harnesses + academic literature, prioritized requirements, and universal target architecture |

### D. Harness Deep Dives (9 Docs · 11 Harnesses)

| Document | Harness(es) | Highlights |
| :--- | :--- | :--- |
| [claude-code.md](./research/harnesses/claude-code.md) | **Claude Code** | Source-verified analysis of plugins/marketplaces, auto-classifier, model routing, `/rewind`, diffs/remote control, swarms, and `AutoDream` |
| [codex-agy-copilot.md](./research/harnesses/codex-agy-copilot.md) | **OpenAI Codex, Google Antigravity (AGY), GitHub Copilot Agent** | `codex app-server` & OS sandboxes; AGY `/swarm`, MCP Apps & Generative UI; Copilot Agent HQ, checkpoints & `.agent.md` handoffs |
| [opencode.md](./research/harnesses/opencode.md) | **OpenCode** (`anomalyco/opencode`) | Decoupled Hono HTTP/SSE runtime, SQLite WAL, ShadowGit `/undo`, `FileTime` locks, `opencode acp`, and `@opencode-ai/plugin` |
| [openclaw.md](./research/harnesses/openclaw.md) | **OpenClaw** (`openclaw/openclaw`) | Always-on Gateway (`:18789`), 20+ messaging channels, lane-aware FIFO queues, embedded Pi runtime, Canvas (`A2UI`), and `dmPolicy` pairing |
| [pi.md](./research/harnesses/pi.md) | **Pi** (`pi-mono` / `pi-coding-agent`) | Minimalist 4-tool core, JSONL tree sessions (`/tree`), dual `steer`/`followUp` queues, and hot-reloadable TypeScript extensions |
| [omp.md](./research/harnesses/omp.md) | **Oh My Pi** (`can1357/oh-my-pi`) | Bun + Rust N-API hybrid, `hashline` / Tree-sitter `ast-edit`, 14+ LSP & 28+ DAP ops, persistent kernels, and worktree subagent colony |
| [hermes.md](./research/harnesses/hermes.md) | **Hermes Agent** (`NousResearch/hermes-agent`) | Python `AIAgent` + `hermes gateway`, `execute_code` UDS RPC programmatic tool calling, `async_delegation`, FTS5, and `skill_manage` |
| [amp.md](./research/harnesses/amp.md) | **Amp** (`ampcode.com`) | Proprietary SaaS thread sync, `@ampcode/sdk`, `AGENTS.md`, `SKILL.md`, MCP integration, and model-routing architecture |
| [fx.md](./research/harnesses/fx.md) | **`fx`** (`vercel-labs/fx`) | Apache-2.0 Zig native coding agent harness, `libfx` embeddable runtime, and `@ai-sdk/harness-fx` adapter |

### E. Category & Literature Deep Dives (6 Docs)

| Document | Focus |
| :--- | :--- |
| [architecture-and-runtime.md](./research/categories/architecture-and-runtime.md) | Core runtime loops, persistence engines, context compaction, and memory management across surveyed harnesses |
| [tool-calling-and-race-conditions.md](./research/categories/tool-calling-and-race-conditions.md) | Tool schemas, parallel vs. serial scheduling, file/session/abort race prevention, and sandboxing boundaries |
| [extensibility-mcp-skills-plugins.md](./research/categories/extensibility-mcp-skills-plugins.md) | MCP transports/OAuth, `SKILL.md` progressive disclosure, plugin lifecycle hooks, and SaaS credential vaults |
| [subagents-and-orchestration.md](./research/categories/subagents-and-orchestration.md) | Subagent spawning, context forking, worktree isolation, step budgets, and multi-agent coordination |
| [multi-channel-and-user-flows.md](./research/categories/multi-channel-and-user-flows.md) | TUI, Desktop, Web, IDE (ACP/LSP), and messaging gateway distribution patterns and stream coalescing |
| [research-papers-and-literature.md](./research/categories/research-papers-and-literature.md) | Foundational academic papers, open protocols (MCP, ACP, A2A, SEP-1865), and production harness engineering survey |
