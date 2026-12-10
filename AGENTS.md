# Harness Agent Instructions

Multi-channel autonomous agent harness (`packages/*`, `apps/desktop`, `apps/web`, `apps/envd`, `deploy/budget-guard`).

## Runtime & Environment
- Always use `bun` and `bunx --bun` (never bare `node`, `npm`, or `npx`).
- Pass `NO_PROXY=localhost,127.0.0.1` when running full monorepo tests (`NO_PROXY=localhost,127.0.0.1 bun test`).
- Local Ollama runs on `http://127.0.0.1:11434/v1`; Electron Desktop Daemon binds `http://127.0.0.1:18789` (or `18790` fallback).

## Architecture Invariants
- Keep frozen session memory (`MEMORY.md`, `USER.md`, `AGENTS.md`) and workspace snapshots byte-stable per session for KV-cache efficiency.
- Fail closed on permissions (`ToolRegistry`, `StreamingToolExecutor`), avoid duplicating assistant turn bubbles across transcript steps, and keep one persistent WebSocket + SSE connection across thread switches in Desktop.
- Use relative asset paths (`./harness-logo.png`) in `apps/desktop` so Electron `file://` builds and Vite dev mode both resolve assets.

## Standard Verification
- `NO_PROXY=localhost,127.0.0.1 bun test`
- `bun test deploy/budget-guard`
- `bun run typecheck`
- `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build`
- `bun run --cwd apps/web typecheck && bun run --cwd apps/web build`

## Git Safety
- Work on the active feature branch (`feat/universal-harness`); never commit or push directly to `main`, and never commit API keys or secrets.
