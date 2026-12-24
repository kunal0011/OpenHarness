# OpenHarness

**OpenHarness** is an open-source, multi-channel autonomous AI coding workbench and standalone CLI built with Bun, TypeScript, and Electron.

Download prebuilt macOS & Windows desktop apps and standalone CLI binaries at **[ai.novalo.in](https://ai.novalo.in)**.

## Highlights

- **Multi-Provider Models**: Works with Gemini, Claude, OpenAI, Ollama, and custom OpenAI-compatible endpoints (vLLM, LiteLLM, LM Studio, self-hosted tunnels).
- **Native Desktop Workbench (`apps/desktop`)**: Multi-thread sidebar, Git Worktrees, inline hunk diff reviewer, integrated xterm.js PTY terminal, Monaco file explorer, slash commands, MCP server manager, Skills, Plugins, and Automations.
- **Standalone CLI (`packages/cli`)**: Interactive Ink TUI, one-shot `ask`, local `gateway` control plane, `mcp-serve`, and cloud auth (`login`/`logout`/`whoami`).
- **Local & Remote Cloud Execution (`apps/envd`)**: Run locally with fail-closed `PathGuard` + OS sandboxing (Seatbelt / Bubblewrap / Docker), or connect to isolated remote `envd` / GCE Spot gVisor Spaces (`HARNESS_ENVD_URL`).
- **Durable Architecture**: Byte-stable frozen session memory (`MEMORY.md`, `USER.md`, `AGENTS.md`) for KV-cache efficiency, JSONL session trees with full-history Fork & Checkpoints, per-session `LaneScheduler`, and fail-closed permission gating.

## Quick Start (Source)

Requires [Bun](https://bun.sh) `>= 1.2`.

```bash
git clone https://github.com/kunal0011/OpenHarness.git
cd OpenHarness
bun install

# Typecheck & test
bun run typecheck
NO_PROXY=localhost,127.0.0.1 bun test

# Start the local Gateway + Desktop renderer
bun packages/cli/src/index.ts gateway --host 127.0.0.1 --port 18789
bun run --cwd apps/desktop dev:renderer -- --host 127.0.0.1 --port 1420
```

## Monorepo Layout

| Path | Description |
|---|---|
| `packages/core` | Agent engine, model registry, compaction pipeline, event bus, lane scheduler |
| `packages/tools` | Built-in file, search, bash, git, and web tools + streaming executor |
| `packages/sandbox` | `PathGuard`, approval policy engine, Seatbelt/Bwrap/Docker/`envd`/GCE Spot sandboxes |
| `packages/gateway` | Hono HTTP/SSE/WS control plane, PTY host, Cron scheduler, Rooms, Billing/Quotas |
| `packages/storage` | SQLite store, JSONL session trees, Cloud Firestore/GCS adapters |
| `packages/orchestration` | Parallel subagents, shared task graph, worktree manager |
| `packages/extensibility` | MCP client/server, Skills loader, Plugin marketplace, TokenVault |
| `packages/cli` | Standalone CLI binary & Ink TUI |
| `apps/desktop` | Electron 35 + React workbench |
| `apps/envd` | Remote cloud sandbox daemon (HTTP/WSS exec, PTY, FS RPC, idle auto-shutdown) |
| `apps/landing` | Public download & release site ([ai.novalo.in](https://ai.novalo.in)) |

## Security & Verification

All prebuilt binaries on [downloads.novalo.in/openharness](https://downloads.novalo.in/openharness/latest.json) ship with verifiable `SHA256SUMS.txt` checksums.
