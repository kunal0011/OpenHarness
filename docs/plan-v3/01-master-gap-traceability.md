# Braid v3 Master Gap Traceability Matrix (`100%` Major, Parity & Minor Coverage)

> **Purpose:** Complete 1-to-1 audit map verifying that **every** `P0` (major/critical), `P1` (flagship parity), and `P2` (minor/polish) gap identified across [`01-current-state-audit.md`](../research/v2/01-current-state-audit.md)–[`05-architecture-scaling-gaps.md`](../research/v2/05-architecture-scaling-gaps.md), including all **15 surface mirages**, **all `02-G1..G19` streaming gaps**, **all `03-G1..G21` terminal gaps**, **all `04-§0..§10` design rules**, and **all `ARCH-P0/P1/P2` gaps**, is mapped to an actionable **`V3-E##-S##`** story.

---

## 1. `01-current-state-audit.md` — Gap Register (`AUD-*`) & 15 Surface Mirages

### 1.1 `AUD-P0`, `AUD-P1`, `AUD-P2` Gaps
| Gap ID | Sev | Summary | Epic & Story ID(s) |
| :--- | :-: | :--- | :--- |
| `AUD-P0-01` | `P0` | Worktree turns mutate main repository (`App.tsx` ↔ `GatewayServer`) | [`V3-E01-S02`](./epics/E01-session-isolation-and-concurrency.md) |
| `AUD-P0-02` | `P0` | Permission UUID race, duplicate inline fallback prompt, FIFO blackout, dropped `allow_session` scope | [`V3-E02-S04`](./epics/E02-security-sandboxing-and-approvals.md) |
| `AUD-P0-03` | `P0` | Mac Seatbelt blocks `/opt/homebrew`/`~/.bun` while leaving `.git/hooks` & `.harness` writable | [`V3-E02-S02`](./epics/E02-security-sandboxing-and-approvals.md) |
| `AUD-P0-04` | `P0` | Unbounded host FS access (`read`/`write`/`hashline_edit`/`glob`/`grep`) & `/ws/pty` secret leaks | [`V3-E02-S01`](./epics/E02-security-sandboxing-and-approvals.md), [`V3-E02-S03`](./epics/E02-security-sandboxing-and-approvals.md) |
| `AUD-P0-05` | `P0` | Multi-session & multi-window mutable singletons (`AgentEngine`, `GatewayServer`, `ShadowGit`, `FileTime`, `Electron`, SSE guards) | [`V3-E01-S01`](./epics/E01-session-isolation-and-concurrency.md), [`V3-E01-S02`](./epics/E01-session-isolation-and-concurrency.md), [`V3-E01-S03`](./epics/E01-session-isolation-and-concurrency.md) |
| `AUD-P0-06` | `P0` | Routine errors trigger `SiblingAbortError`; `permission.requested` & `tool.call_completed` fire before `tool.call_started` | [`V3-E01-S04`](./epics/E01-session-isolation-and-concurrency.md) |
| `AUD-P0-07` | `P0` | Broken Rewind/Redo/Fork, unrefreshed chat on Rewind, `DiffViewer` Save drops disk writes | [`V3-E03-S01`](./epics/E03-desktop-mirages-and-settings-hygiene.md), [`V3-E03-S02`](./epics/E03-desktop-mirages-and-settings-hygiene.md), [`V3-E13-S01`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `AUD-P0-08` | `P0` | Small/local model (`inkling-2-mini` / Ollama) 128K lie, `glob`-only repair, unparsed `<think>`, mutating leak rejection | [`V3-E11-S03`](./epics/E11-kv-cache-compaction-and-small-models.md), [`V3-E11-S04`](./epics/E11-kv-cache-compaction-and-small-models.md) |
| `AUD-P0-09` | `P0` | `JsonlTree.reload()` uncaught `JSON.parse` crash on truncated tail line | [`V3-E01-S05`](./epics/E01-session-isolation-and-concurrency.md) |
| `AUD-P1-01` | `P1` | Typed Turn Items v2, reasoning persistence, SQLite replay & single-transport reconnect | [`V3-E04-S01`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E04-S03`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S01`](./epics/E05-streaming-clients-desktop-tui-acp.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `AUD-P1-02` | `P1` | Background bash tasks, task tools, unified registry, persistent PTYs & live ANSI stream | [`V3-E06-S03`](./epics/E06-process-manager-and-background-tasks.md), [`V3-E07-S02`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `AUD-P1-03` | `P1` | Live wiring of `McpManager`, `PluginHost`, `SkillLoader`, `AgentRegistry` | [`V3-E13-S04`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md), [`V3-E14-S01`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S02`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S03`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `AUD-P1-04` | `P1` | Ripgrep-backed `grep`/`glob` & multi-provider `web_search` | [`V3-E12-S01`](./epics/E12-indexing-mentions-search-and-lsp.md) |
| `AUD-P1-05` | `P1` | Design tokens/contrast, Shiki, virtualization, edit/branch, steer/queue, hot-reload secrets | [`V3-E08-S02`](./epics/E08-oklch-design-system-and-a11y.md), [`V3-E09-S03`](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md), [`V3-E10-S03`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md), [`V3-E13-S02`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `AUD-P1-06` | `P1` | SQLite-persisted `CronScheduler`, worktrees, & wired/cleaned `WorkbenchSettings` | [`V3-E03-S03`](./epics/E03-desktop-mirages-and-settings-hygiene.md), [`V3-E10-S02`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md) |
| `AUD-P2-01` | `P2` | Cloud Run `cloud-entry.ts`, concrete GCP/budget-guard clients & `envd` Spaces | [`V3-E14-S05`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S07`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `AUD-P2-02` | `P2` | Activate `CoordinatorMode`, `ForkAgent`, `SwarmMailbox`, `SharedTaskGraph`, `SharedArtifactManager` | [`V3-E13-S04`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md), [`V3-E13-S05`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `AUD-P2-03` | `P2` | End-to-end Telegram/Slack/Discord/WhatsApp signed webhooks & local Telegram polling | [`V3-E14-S07`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `AUD-P2-04` | `P2` | `AutoDream`, `EgressProxy`, `LspClient`, `McpServer`, `apps/web` `"Tauri v2"` copy drift | [`V3-E03-S04`](./epics/E03-desktop-mirages-and-settings-hygiene.md), [`V3-E12-S03`](./epics/E12-indexing-mentions-search-and-lsp.md), [`V3-E14-S04`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |

### 1.2 All 15 Surface Mirages (`01` §3)
| # | Surface Mirage | Epic & Story |
| :-: | :--- | :--- |
| 1 | `ApprovalModal` "Allow session" drops `scope` | [`V3-E02-S04`](./epics/E02-security-sandboxing-and-approvals.md) |
| 2 | `RewindDrawer` "Fork" creates empty session w/ fake toast | [`V3-E03-S02`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 3 | `RewindDrawer` "Redo" rewinds latest instead of `redoRewind` | [`V3-E03-S02`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 4 | Desktop Rewind leaves stale rewound messages on screen | [`V3-E03-S02`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 5 | `DiffViewer` "Save File" drops disk writes | [`V3-E03-S01`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 6 | Gateway WS `diff.hunk_resolve` doesn't write to disk | [`V3-E03-S01`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 7 | Sidebar `"Cloud"` thread runs locally on host | [`V3-E03-S04`](./epics/E03-desktop-mirages-and-settings-hygiene.md), [`V3-E14-S05`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| 8 | `settings.autoSaveFiles` never read | [`V3-E03-S03`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 9 | `settings.confirmBeforeExit` never rendered or wired | [`V3-E03-S03`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 10 | `settings.ollamaHost` never passed to Daemon/`ModelRegistry` | [`V3-E03-S03`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 11 | `settings.autoCheckpoints` ignored by `dispatchTurn` | [`V3-E03-S03`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 12 | `TerminalPane.tsx` unreferenced dead file | [`V3-E03-S04`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| 13 | `SpacesView` `repoUrl` & gVisor metadata-only mock | [`V3-E14-S05`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S06`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| 14 | `PluginHost`, `McpManager`, `SkillLoader`, `AgentRegistry`, `CoordinatorMode` dormant | [`V3-E13-S04`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md), [`V3-E13-S05`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md), [`V3-E14-S01`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S02`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S03`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| 15 | `cloud-entry.ts` & `POST /webhooks/:source` no-ops | [`V3-E14-S07`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |

---

## 2. `02-turn-streaming-events.md` (`02-G1`–`02-G19`)

| Gap ID | Sev | Epic & Story | Gap ID | Sev | Epic & Story |
| :--- | :-: | :--- | :--- | :-: | :--- |
| `02-G1` | `P0` | [`V3-E04-S01`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) | `02-G11` | `P1` | [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G2` | `P0` | [`V3-E04-S01`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) | `02-G12` | `P1` | [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G3` | `P0` | [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) | `02-G13` | `P1` | [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G4` | `P1` | [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md) | `02-G14` | `P2` | [`V3-E05-S03`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G5` | `P0` | [`V3-E04-S01`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E04-S02`](./epics/E04-turn-items-v2-protocol-and-engine.md) | `02-G15` | `P0` | [`V3-E04-S01`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E04-S03`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S01`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G6` | `P1` | [`V3-E04-S04`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E06-S02`](./epics/E06-process-manager-and-background-tasks.md) | `02-G16` | `P0` | [`V3-E04-S03`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S01`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G7` | `P2` | [`V3-E04-S04`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S03`](./epics/E05-streaming-clients-desktop-tui-acp.md) | `02-G17` | `P2` | [`V3-E05-S03`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G8` | `P1` | [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) | `02-G18` | `P2` | [`V3-E05-S03`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G9` | `P1` | [`V3-E04-S04`](./epics/E04-turn-items-v2-protocol-and-engine.md), [`V3-E05-S02`](./epics/E05-streaming-clients-desktop-tui-acp.md) | `02-G19` | `P2` | [`V3-E05-S03`](./epics/E05-streaming-clients-desktop-tui-acp.md) |
| `02-G10` | `P2` | [`V3-E05-S03`](./epics/E05-streaming-clients-desktop-tui-acp.md) | | | |

---

## 3. `03-terminal-background-tasks.md` (`03-G1`–`03-G21`)

| Gap ID | Sev | Epic & Story | Gap ID | Sev | Epic & Story |
| :--- | :-: | :--- | :--- | :-: | :--- |
| `03-G1` | `P0` | [`V3-E06-S02`](./epics/E06-process-manager-and-background-tasks.md), [`V3-E06-S03`](./epics/E06-process-manager-and-background-tasks.md) | `03-G12` | `P1` | [`V3-E02-S04`](./epics/E02-security-sandboxing-and-approvals.md) |
| `03-G2` | `P0` | [`V3-E06-S01`](./epics/E06-process-manager-and-background-tasks.md) | `03-G13` | `P1` | [`V3-E06-S04`](./epics/E06-process-manager-and-background-tasks.md), [`V3-E07-S01`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `03-G3` | `P0` | [`V3-E02-S03`](./epics/E02-security-sandboxing-and-approvals.md), [`V3-E07-S01`](./epics/E07-persistent-pty-host-and-terminal-ux.md) | `03-G14` | `P2` | [`V3-E07-S01`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `03-G4` | `P1` | [`V3-E06-S02`](./epics/E06-process-manager-and-background-tasks.md) | `03-G15` | `P1` | [`V3-E06-S02`](./epics/E06-process-manager-and-background-tasks.md), [`V3-E07-S02`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `03-G5` | `P1` | [`V3-E06-S01`](./epics/E06-process-manager-and-background-tasks.md) | `03-G16` | `P2` | [`V3-E07-S03`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `03-G6` | `P1` | [`V3-E06-S02`](./epics/E06-process-manager-and-background-tasks.md) | `03-G17` | `P2` | [`V3-E07-S02`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `03-G7` | `P1` | [`V3-E06-S03`](./epics/E06-process-manager-and-background-tasks.md) | `03-G18` | `P2` | [`V3-E06-S05`](./epics/E06-process-manager-and-background-tasks.md) |
| `03-G8` | `P1` | [`V3-E06-S01`](./epics/E06-process-manager-and-background-tasks.md), [`V3-E06-S04`](./epics/E06-process-manager-and-background-tasks.md) | `03-G19` | `P2` | [`V3-E03-S04`](./epics/E03-desktop-mirages-and-settings-hygiene.md) |
| `03-G9` | `P1` | [`V3-E06-S04`](./epics/E06-process-manager-and-background-tasks.md) | `03-G20` | `P2` | [`V3-E06-S05`](./epics/E06-process-manager-and-background-tasks.md) |
| `03-G10` | `P1` | [`V3-E06-S04`](./epics/E06-process-manager-and-background-tasks.md) | `03-G21` | `P1` | [`V3-E06-S03`](./epics/E06-process-manager-and-background-tasks.md), [`V3-E07-S01`](./epics/E07-persistent-pty-host-and-terminal-ux.md) |
| `03-G11` | `P0` | [`V3-E02-S02`](./epics/E02-security-sandboxing-and-approvals.md) | | | |

---

## 4. `04-design-system-ux.md` (`04-§0`–`04-§10`)

| Spec Section | Sev | Focus | Epic & Story ID(s) |
| :--- | :-: | :--- | :--- |
| `04-§2`, `04-§4.2`, `04-§8` (contrast) | `P0` | WCAG AA failures (`Send` `2.49:1`, `--text-muted` `4.05:1`), 55 raw hex, 15 font sizes, 11 radii, `stylelint` | [`V3-E08-S02`](./epics/E08-oklch-design-system-and-a11y.md) |
| `04-§4.1`–`04-§4.7`, `04-§9` Steps 1 & 7 | `P0`/`P1` | OKLCH Theme Generator (Dark/Light/System × Accent × Standard/High), 6-size type scale, 4 radii, 4px grid, `data-density` | [`V3-E08-S01`](./epics/E08-oklch-design-system-and-a11y.md) |
| `04-§4.5`, `04-§4.6`, `04-§8` (A11y/motion) | `P1` | Focus rings, roving tabindex, ARIA landmarks/live region, `1.5px` Lucide `<Icon>`, `reduced-motion`, `forced-colors` | [`V3-E08-S03`](./epics/E08-oklch-design-system-and-a11y.md) |
| `04-§6` (`EmptyState`, `Toast`, assets) | `P1` | Single-primitive `EmptyState`, 4s `Toast`, relative `./` Electron `file://` asset verification | [`V3-E08-S04`](./epics/E08-oklch-design-system-and-a11y.md) |
| `04-§0` (#1), `04-§3.5`, `04-§3.10`, `04-§9` Step 2 | `P1` | Default 3-region reset, closed Inspector/Terminal, hidden `StatusBar`, `<= 15` Welcome controls | [`V3-E09-S01`](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md) |
| `04-§3.1`–`04-§3.4`, `04-§3.8`, `04-§3.11`, `04-§5.1`, `04-§9` Step 5 | `P1` | Remove `ActivityBar`/`ProjectThreadStrip`, 4-control `TitleBar`, single-line `ThreadRow` + Inbox `Sidebar`, `Inspector` + comment-to-steer | [`V3-E09-S02`](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md) |
| `04-§3.6`, `04-§3.7`, `04-§7`, `04-§9` Steps 3–4 | `P1` | Transcript de-emphasis (`760px`), Shiki, virtualization, consolidated `SmartComposer` (`Model·Effort`, `Access`, `Steer`/`Queue`) | [`V3-E09-S03`](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md), [`V3-E13-S02`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `04-§6` (`SettingsView`, `CommandPalette`), `04-§10` | `P1` | Modular 9-section `SettingsView` + 100%-coverage `⌘K` palette test | [`V3-E09-S04`](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md) |
| `04-§5.2`, `04-§9` Step 6, `04-§10` | `P1` | Responsive breakpoints (`1280`/`960`/`720`/`560×480`), Allotment snap, `200%` scale & screenshot diffs | [`V3-E09-S05`](./epics/E09-flagship-chrome-transcript-and-responsive-layout.md) |

---

## 5. `05-architecture-scaling-gaps.md` (`ARCH-P0/P1/P2`)

| Gap ID | Sev | Summary | Epic & Story ID(s) |
| :--- | :-: | :--- | :--- |
| `ARCH-P0-01` | `P0` | Singleton `AgentEngine` & `ApprovalPolicyEngine` clobber concurrent sessions | [`V3-E01-S01`](./epics/E01-session-isolation-and-concurrency.md) |
| `ARCH-P0-02` | `P0` | Durable SQLite `seq` event replay unwired in local Gateway (`LocalSqliteStorageAdapter`) | [`V3-E04-S03`](./epics/E04-turn-items-v2-protocol-and-engine.md) |
| `ARCH-P0-03` | `P0` | Zero Anthropic `cacheControl` breakpoints & non-LLM `deterministicSummary` compaction | [`V3-E11-S01`](./epics/E11-kv-cache-compaction-and-small-models.md), [`V3-E11-S02`](./epics/E11-kv-cache-compaction-and-small-models.md) |
| `ARCH-P0-04` | `P0` | Pure-JS `grep` crashes on regexes & reads whole repo ignoring `.gitignore` (`rg` needed) | [`V3-E12-S01`](./epics/E12-indexing-mentions-search-and-lsp.md) |
| `ARCH-P0-05` | `P0` | Ollama / `inkling-2-mini` hardcoded 128K ctx, static 8K budget, idx-0 leak parser, zero loop detector | [`V3-E11-S03`](./epics/E11-kv-cache-compaction-and-small-models.md), [`V3-E11-S04`](./epics/E11-kv-cache-compaction-and-small-models.md) |
| `ARCH-P0-06` | `P0` | `spawn_subagent` blocks synchronously in parent `workspaceDir` without worktree isolation | [`V3-E13-S03`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `ARCH-P0-07` | `P0` | `ShadowGit` destructive `git reset --hard` + `git clean -fd`; Desktop Rewind/Redo bugs | [`V3-E03-S02`](./epics/E03-desktop-mirages-and-settings-hygiene.md), [`V3-E13-S01`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `ARCH-P0-08` | `P0` | `McpManager` erases `inputSchema` to `z.record(z.unknown())`, zero `.mcp.json` boot, `SkillLoader` unwired | [`V3-E14-S01`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S02`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `ARCH-P0-09` | `P0` | `environment: "cloud"` sessions silently execute locally on host | [`V3-E14-S05`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `ARCH-P0-10` | `P0` | Unwired `TwoStageXmlSafetyClassifier`, missing FS containment/`.env`/`~/.ssh`, voluntary subprocess header | [`V3-E02-S01`](./epics/E02-security-sandboxing-and-approvals.md), [`V3-E02-S03`](./epics/E02-security-sandboxing-and-approvals.md), [`V3-E02-S05`](./epics/E02-security-sandboxing-and-approvals.md) |
| `ARCH-P1-01` | `P1` | No `~/.harness/daemon.json` auto-attach; `DaemonClient` lacks `seq` cursor & auto-reconnect | [`V3-E05-S01`](./epics/E05-streaming-clients-desktop-tui-acp.md), [`V3-E10-S01`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md), [`V3-E10-S02`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md) |
| `ARCH-P1-02` | `P1` | Sync `readFileSync`/`appendFileSync` in `JsonlTree` & no mid-turn crash reconciliation | [`V3-E01-S05`](./epics/E01-session-isolation-and-concurrency.md) |
| `ARCH-P1-03` | `P1` | KV-cache prefix breaks on `planMode`/`ToolSearch`/`micro`; missing `session_search` & hierarchical caps | [`V3-E11-S01`](./epics/E11-kv-cache-compaction-and-small-models.md), [`V3-E11-S02`](./epics/E11-kv-cache-compaction-and-small-models.md) |
| `ARCH-P1-04` | `P1` | Desktop `@` 200-file cap & path-only strings; missing `@symbol`/`@folder`/`@git`/`@diagnostics`/`@url` | [`V3-E12-S02`](./epics/E12-indexing-mentions-search-and-lsp.md) |
| `ARCH-P1-05` | `P1` | `LspClient` unwired in `harness acp` & missing post-edit compiler diagnostics | [`V3-E12-S03`](./epics/E12-indexing-mentions-search-and-lsp.md) |
| `ARCH-P1-06` | `P1` | Small models fail `hashline_edit` & multi-tool arg aliases (`file_path`, `cmd`, `query`) | [`V3-E11-S04`](./epics/E11-kv-cache-compaction-and-small-models.md) |
| `ARCH-P1-07` | `P1` | `SubagentOrchestrator` ignores `.agent.md`; worktrees lost on restart, errors swallowed, no `node_modules` setup | [`V3-E13-S03`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md), [`V3-E13-S04`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `ARCH-P1-08` | `P1` | SQLite redo stack & 1-click Turn-Dot time-travel (`ConversationTurnRail`) missing | [`V3-E13-S01`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md), [`V3-E13-S02`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `ARCH-P1-09` | `P1` | Plugins don't load runtime hooks; `CanvasHost` lacks inline embeds & `render_canvas` tool | [`V3-E14-S03`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `ARCH-P1-10` | `P1` | `EnvdServer` lacks FS RPC/port-forward/idle/Spot flush; `RoomActor` `Y.Doc` RAM-only & unwired in Desktop | [`V3-E14-S06`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `ARCH-P1-11` | `P1` | `classifier_auto` hard-denies interactively; missing untrusted-content tags & SQLite `audit_log` writes | [`V3-E02-S05`](./epics/E02-security-sandboxing-and-approvals.md) |
| `ARCH-P1-12` | `P1` | No first-run onboarding wizard, live Keychain secret hot-reload, or `harness doctor` | [`V3-E10-S03`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md) |
| `ARCH-P2-01` | `P2` | Missing prompt-cache break detector & granular context meter breakdown | [`V3-E10-S04`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md), [`V3-E11-S01`](./epics/E11-kv-cache-compaction-and-small-models.md) |
| `ARCH-P2-02` | `P2` | Two-model Plan/Act routing (`planModelId`/`actModelId`) not wired | [`V3-E13-S04`](./epics/E13-file-history-checkpoints-and-worktree-subagents.md) |
| `ARCH-P2-03` | `P2` | `AutoDream` idle consolidation unwired & `deploy/budget-guard` lacks Cloud Run HTTP server | [`V3-E14-S04`](./epics/E14-extensibility-cloud-spaces-and-channels.md), [`V3-E14-S07`](./epics/E14-extensibility-cloud-spaces-and-channels.md) |
| `ARCH-P2-04` | `P2` | Unified slash commands (`.harness/commands/*.md`) & `~/.harness/keybindings.json` missing | [`V3-E10-S04`](./epics/E10-shared-daemon-onboarding-and-ergonomics.md) |
