---
name: desktop-ui-smoke
description: Capture live Electron Desktop Workbench screenshots and run multi-conversation DOM/daemon verification checks.
allowed-tools:
  - read
  - bash
---
# Desktop UI Smoke Verification

1. Build the desktop renderer and Electron bundles first:
   ```bash
   bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop build
   ```
2. Ensure no conflicting `bun run --cwd apps/desktop start` instance is running before launching a smoke capture.
3. Capture a single-view screenshot (`welcome-dark`, `code-right`, `daylight`, `settings-models`):
   ```bash
   HARNESS_ELECTRON_SMOKE_VIEW=welcome-dark \
   HARNESS_ELECTRON_SMOKE_SCREENSHOT=/tmp/harness_welcome.png \
   bun run --cwd apps/desktop start
   ```
4. Run live 5-conversation multi-thread verification against `ollama/llama3.2:3b`:
   ```bash
   HARNESS_ELECTRON_SMOKE_CONVERSATIONS_DIR=/tmp/harness-smoke \
   bun run --cwd apps/desktop start
   ```
5. Inspect every generated PNG directly to verify layout proportions, active/inactive progress dots, zero console errors, and zero stuck spinners.
