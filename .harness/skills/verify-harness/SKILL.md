---
name: verify-harness
description: Run full monorepo unit/E2E tests, budget guard tests, typechecks, desktop/web builds, and live Ollama inference checks.
allowed-tools:
  - read
  - glob
  - grep
  - bash
---
# Verify Harness Monorepo

Execute these checks in order and report exact counts and exit codes:

1. Full monorepo tests (with loopback `NO_PROXY` for local HTTP test servers):
   ```bash
   NO_PROXY=localhost,127.0.0.1 bun test
   ```
2. GCP $40 budget guard tests:
   ```bash
   bun test deploy/budget-guard
   ```
3. Workspace TypeScript check & app builds:
   ```bash
   bun run typecheck
   bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build
   bun run --cwd apps/web typecheck && bun run --cwd apps/web build
   ```
4. Live local Ollama check (when `ollama serve` is active on `127.0.0.1:11434`):
   ```bash
   bun run packages/cli/src/index.ts ask --model ollama/llama3.2:3b "What packages exist in this repository"
   ```
