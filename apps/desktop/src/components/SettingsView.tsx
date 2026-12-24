import React, { useState } from "react";
import {
  ArrowLeft,
  Bot,
  Clock,
  Cpu,
  Globe,
  KeyRound,
  Palette,
  RefreshCw,
  RotateCcw,
  Server,
  Shield,
  Sliders,
  Store,
  Trash2,
} from "lucide-react";
import {
  ACCENT_PALETTES,
  WORKBENCH_THEMES,
  type AccentColorId,
  type SettingsCategoryId,
  type ThemeAppearance,
  type ThemeContrast,
  type UiDensity,
  type WorkbenchSettings,
  type WorkbenchThemeId,
} from "../lib/settings-store";
import {
  DEFAULT_KEYBINDINGS,
  formatShortcutHint,
  type KeybindingCommandId,
  type KeybindingConflict,
} from "../lib/keybindings";
import type { RoomApprovalRecord, RoomAwarenessEntry } from "../lib/daemon-client";
import type {
  ApprovalMode,
  CronJobRecord,
  DaemonLogRecord,
  MarketplaceCatalogItem,
  MarketplaceRegistryRecord,
  McpServerSummary,
  ProviderSecretStatus,
  RegisteredAgentSummary,
  RewindScope,
  SkillSummary,
  SpaceSummary,
} from "../lib/types";
import { Icon } from "./Icon";
import { MarketplaceView } from "./MarketplaceView";
import { SpacesView } from "./SpacesView";
import { AutomationsView } from "./AutomationsView";

export interface SettingsViewProps {
  settings: WorkbenchSettings;
  activeCategory: SettingsCategoryId;
  workspaceDir: string | null;
  daemonUrl: string;
  daemonManaged: boolean;
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  modelId: string;
  availableModels: readonly string[];
  mcpServers: readonly McpServerSummary[];
  globalShortcut?: string;
  keychainAvailable?: boolean;
  providerSecrets?: readonly ProviderSecretStatus[];
  daemonLogs?: readonly DaemonLogRecord[];
  keybindings?: Record<KeybindingCommandId, string>;
  keybindingConflicts?: readonly KeybindingConflict[];
  invalidKeybindings?: ReadonlyArray<{ command: string; chord: string; reason: string }>;
  activeRoomSpaceId?: string | null;
  roomAwareness?: readonly RoomAwarenessEntry[];
  roomApprovals?: readonly RoomApprovalRecord[];
  // Optional embedded section data (Extensions / Environments / Automations)
  marketplaceCatalog?: readonly MarketplaceCatalogItem[];
  marketplaceRegistries?: readonly MarketplaceRegistryRecord[];
  registeredAgents?: readonly RegisteredAgentSummary[];
  skills?: readonly SkillSummary[];
  spaces?: readonly SpaceSummary[];
  cloudSpacesAvailable?: boolean;
  cronJobs?: readonly CronJobRecord[];
  onSelectCategory?: (category: SettingsCategoryId) => void;
  onClose?: () => void;
  onUpdateSettings: (patch: Partial<WorkbenchSettings>) => void;
  onResetSettings: () => void;
  onPickWorkspace?: () => void;
  onSwitchDaemonTarget: (url: string, token?: string) => void;
  onRestartDaemon?: () => void;
  onUpdateOllamaHost?: (host: string) => void;
  onUpdateOpenAiCompatible?: (baseUrl: string, apiKey?: string) => void;
  onModeChange: (mode: ApprovalMode) => void;
  onModelChange: (modelId: string) => void;
  onChangeGlobalShortcut?: (shortcut: string) => void;
  onSaveProviderSecret?: (envVar: string, value: string) => void;
  onDeleteProviderSecret?: (envVar: string) => void;
  onTestConnection?: (payload: {
    provider: string;
    apiKey?: string;
    baseUrl?: string;
  }) => Promise<{ ok: boolean; message?: string }>;
  onRefreshMarketplace?: () => void;
  onInstallPlugin?: (id: string, scope: "user" | "project" | "local") => void;
  onRemovePlugin?: (id: string, scope: "user" | "project" | "local") => void;
  onAddRegistry?: (
    name: string,
    source: Record<string, unknown>,
    scope: "user" | "project" | "local",
  ) => void;
  onRefreshSpaces?: () => void;
  onCreateSpace?: (input: { name: string; description?: string; repoUrl?: string }) => void;
  onDeleteSpace?: (spaceId: string) => void;
  onSelectSpaceSession?: (space: SpaceSummary) => void;
  onResolveRoomApproval?: (
    spaceId: string,
    approvalId: string,
    decision: "allow" | "deny",
  ) => void;
  onAddMcpServer?: (config: {
    name: string;
    transport: "stdio" | "sse" | "http" | "ws";
    command?: string;
    args?: string[];
    url?: string;
  }) => Promise<boolean | void> | boolean | void;
  onRemoveMcpServer?: (name: string) => Promise<void> | void;
  onRefreshCron?: () => void;
  onCreateCronJob?: (job: CronJobRecord) => void;
  onRunCronJob?: (id: string) => void;
  onDeleteCronJob?: (id: string) => void;
}

const NINE_SECTIONS: ReadonlyArray<{
  id: SettingsCategoryId;
  label: string;
  icon: typeof Sliders;
}> = [
  { id: "general", label: "General", icon: Sliders },
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "models", label: "Models & Providers", icon: Bot },
  { id: "security", label: "Access & Approvals", icon: Shield },
  { id: "environments", label: "Environments", icon: Globe },
  { id: "extensions", label: "Extensions", icon: Store },
  { id: "automations", label: "Automations", icon: Clock },
  { id: "daemon", label: "Connection", icon: Server },
  { id: "advanced", label: "Advanced", icon: Cpu },
];

function normalizeSection(cat: SettingsCategoryId): SettingsCategoryId {
  if (cat === "mcp") return "extensions";
  if (cat === "editor" || cat === "shortcuts") return "advanced";
  return cat;
}

function ToggleRow({
  label,
  description,
  checked,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}): React.JSX.Element {
  return (
    <div className="setting-row">
      <div className="setting-copy">
        <div className="setting-label">{label}</div>
        <div className="setting-desc">{description}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={`toggle-switch ${checked ? "is-on" : ""}`}
        onClick={() => onChange(!checked)}
      >
        <span className="toggle-thumb" />
      </button>
    </div>
  );
}

/**
 * Modular 9-section Settings Center (E09-S04 + E08-S01 + E03-S03).
 */
export function SettingsView({
  settings,
  activeCategory,
  workspaceDir,
  daemonUrl,
  daemonManaged,
  mode,
  approvalModes,
  modelId,
  availableModels,
  mcpServers,
  globalShortcut = "CommandOrControl+Shift+H",
  keychainAvailable = false,
  providerSecrets = [],
  daemonLogs = [],
  keybindings,
  keybindingConflicts = [],
  invalidKeybindings = [],
  activeRoomSpaceId,
  roomAwareness = [],
  roomApprovals = [],
  marketplaceCatalog = [],
  marketplaceRegistries = [],
  registeredAgents = [],
  skills = [],
  spaces = [],
  cloudSpacesAvailable = false,
  cronJobs = [],
  onSelectCategory,
  onClose,
  onUpdateSettings,
  onResetSettings,
  onPickWorkspace,
  onSwitchDaemonTarget,
  onRestartDaemon,
  onUpdateOllamaHost,
  onUpdateOpenAiCompatible,
  onModeChange,
  onModelChange,
  onChangeGlobalShortcut,
  onSaveProviderSecret,
  onDeleteProviderSecret,
  onTestConnection,
  onRefreshMarketplace,
  onInstallPlugin,
  onRemovePlugin,
  onAddRegistry,
  onRefreshSpaces,
  onCreateSpace,
  onDeleteSpace,
  onSelectSpaceSession,
  onResolveRoomApproval,
  onAddMcpServer,
  onRemoveMcpServer,
  onRefreshCron,
  onCreateCronJob,
  onRunCronJob,
  onDeleteCronJob,
}: SettingsViewProps): React.JSX.Element {
  const [internalCat, setInternalCat] = useState<SettingsCategoryId>(
    normalizeSection(activeCategory),
  );
  const currentCat = normalizeSection(onSelectCategory ? activeCategory : internalCat);
  const setCategory = (cat: SettingsCategoryId) => {
    if (onSelectCategory) onSelectCategory(cat);
    else setInternalCat(cat);
  };

  const [daemonDraft, setDaemonDraft] = useState(daemonUrl);
  const [daemonTokenDraft, setDaemonTokenDraft] = useState("");
  const [ollamaDraft, setOllamaDraft] = useState(settings.ollamaHost);
  const [openaiCompatBaseDraft, setOpenaiCompatBaseDraft] = useState(
    settings.openaiCompatibleBaseUrl ?? "",
  );
  const [openaiCompatKeyDraft, setOpenaiCompatKeyDraft] = useState("");
  const [shortcutDraft, setShortcutDraft] = useState(globalShortcut);
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [providerTestStatuses, setProviderTestStatuses] = useState<
    Record<string, { state: "idle" | "testing" | "ok" | "error"; text?: string }>
  >({});

  const runProviderTest = async (
    key: string,
    payload: { provider: string; apiKey?: string; baseUrl?: string },
  ) => {
    if (!onTestConnection) return;
    setProviderTestStatuses((prev) => ({
      ...prev,
      [key]: { state: "testing", text: "Testing…" },
    }));
    try {
      const res = await onTestConnection(payload);
      setProviderTestStatuses((prev) => ({
        ...prev,
        [key]: {
          state: res.ok ? "ok" : "error",
          text: res.message || (res.ok ? "Connected" : "Connection failed"),
        },
      }));
    } catch (err) {
      setProviderTestStatuses((prev) => ({
        ...prev,
        [key]: {
          state: "error",
          text: err instanceof Error ? err.message : "Connection failed",
        },
      }));
    }
  };
  const [customAccentDraft, setCustomAccentDraft] = useState(
    settings.customAccentHex ?? "",
  );
  const [mcpNameDraft, setMcpNameDraft] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http" | "sse" | "ws">("stdio");
  const [mcpTargetDraft, setMcpTargetDraft] = useState("");

  return (
    <section className="settings-shell" aria-label="Workbench Settings Center">
      <aside className="settings-nav" aria-label="Settings sections">
        <div className="settings-nav-head">
          {onClose && (
            <button
              type="button"
              className="btn btn-sm btn-subtle"
              onClick={onClose}
            >
              <Icon icon={ArrowLeft} size="meta" />
              <span>Back</span>
            </button>
          )}
          <span className="settings-nav-title">Settings</span>
        </div>

        <nav className="settings-nav-list">
          {NINE_SECTIONS.map((sec) => (
            <button
              key={sec.id}
              type="button"
              className={`settings-nav-item ${currentCat === sec.id ? "is-active" : ""}`}
              aria-current={currentCat === sec.id ? "page" : undefined}
              onClick={() => setCategory(sec.id)}
            >
              <Icon icon={sec.icon} size="meta" />
              <span>{sec.label}</span>
            </button>
          ))}
        </nav>
      </aside>

      <main className="settings-content">
        <div className="settings-content-inner">
          {currentCat === "general" && (
            <div className="settings-page">
              <h1 className="type-display">General</h1>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Active Workspace Folder</div>
                  <div className="setting-desc">
                    {workspaceDir || "No workspace folder selected"}
                  </div>
                </div>
                {onPickWorkspace && (
                  <button
                    type="button"
                    className="btn btn-sm btn-subtle"
                    onClick={onPickWorkspace}
                  >
                    Change Folder
                  </button>
                )}
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Default Workbench Layout</div>
                  <div className="setting-desc">
                    Default workspace view when opening new windows.
                  </div>
                </div>
                <div className="segmented-control">
                  {(["agent", "review"] as const).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`segmented-btn ${settings.defaultLayout === preset ? "is-active" : ""}`}
                      onClick={() => onUpdateSettings({ defaultLayout: preset })}
                    >
                      {preset === "agent" ? "Agent" : "Review"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Global Quick-Summon Hotkey</div>
                  <div className="setting-desc">
                    System-wide shortcut to summon or focus OpenHarness Desktop.
                  </div>
                </div>
                <div className="setting-inline-input">
                  <input
                    type="text"
                    className="text-input"
                    value={shortcutDraft}
                    onChange={(e) => setShortcutDraft(e.target.value)}
                    aria-label="Global Quick-Summon Hotkey"
                  />
                  {onChangeGlobalShortcut && (
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      onClick={() => onChangeGlobalShortcut(shortcutDraft)}
                    >
                      Save
                    </button>
                  )}
                </div>
              </div>

              <ToggleRow
                label="Native OS Notifications"
                description="Notify when background turns complete or request approval."
                checked={settings.enableNotifications}
                onChange={(v) => onUpdateSettings({ enableNotifications: v })}
              />

              <ToggleRow
                label="Auto-Save Edited Files"
                description="Automatically persist Code Editor changes to disk after 800ms."
                checked={settings.autoSaveFiles}
                onChange={(v) => onUpdateSettings({ autoSaveFiles: v })}
              />

              <ToggleRow
                label="Confirm Before Closing Active Turn"
                description="Prompt before closing a window while an agent turn is still running."
                checked={settings.confirmBeforeExit}
                onChange={(v) => onUpdateSettings({ confirmBeforeExit: v })}
              />

              <ToggleRow
                label="Automatic Turn Checkpoints"
                description="Snapshot workspace files before mutating turns for instant rewind."
                checked={settings.autoCheckpoints}
                onChange={(v) => onUpdateSettings({ autoCheckpoints: v })}
              />

              <ToggleRow
                label="Welcome Starter Suggestions"
                description="Show 3 repo-aware prompt suggestions on new empty threads."
                checked={settings.showWelcomePrompts}
                onChange={(v) => onUpdateSettings({ showWelcomePrompts: v })}
              />
            </div>
          )}

          {currentCat === "appearance" && (
            <div className="settings-page">
              <h1 className="type-display">Appearance</h1>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Appearance</div>
                  <div className="setting-desc">
                    OKLCH theme palette mode (System follows OS appearance automatically).
                  </div>
                </div>
                <div className="segmented-control">
                  {(["system", "dark", "light"] as ThemeAppearance[]).map((a) => (
                    <button
                      key={a}
                      type="button"
                      className={`segmented-btn ${settings.appearance === a ? "is-active" : ""}`}
                      onClick={() =>
                        onUpdateSettings({
                          appearance: a,
                          theme: a === "light" ? "daylight" : "midnight",
                        })
                      }
                    >
                      {a.charAt(0).toUpperCase() + a.slice(1)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Contrast</div>
                  <div className="setting-desc">
                    High contrast enforces ≥ 7:1 text contrast and sharper borders.
                  </div>
                </div>
                <div className="segmented-control">
                  {(["standard", "high"] as ThemeContrast[]).map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`segmented-btn ${settings.contrast === c ? "is-active" : ""}`}
                      onClick={() => onUpdateSettings({ contrast: c })}
                    >
                      {c.charAt(0).toUpperCase() + c.slice(1)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Accent Color</div>
                  <div className="setting-desc">
                    Used sparingly for focus rings, links, running state, and active indicators.
                  </div>
                </div>
                <div className="accent-swatch-row">
                  {(Object.keys(ACCENT_PALETTES) as AccentColorId[]).map((key) => {
                    const pal = ACCENT_PALETTES[key];
                    const selected = !settings.customAccentHex && settings.accent === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`accent-swatch-btn ${selected ? "is-active" : ""}`}
                        style={{ backgroundColor: pal.hex }}
                        title={pal.label}
                        aria-label={pal.label}
                        aria-pressed={selected}
                        onClick={() =>
                          onUpdateSettings({
                            accent: key,
                            customAccentHex: undefined,
                          })
                        }
                      />
                    );
                  })}
                  <input
                    type="text"
                    className="text-input accent-hex-input"
                    value={customAccentDraft}
                    placeholder="#2dd4bf"
                    aria-label="Custom accent hex"
                    onChange={(e) => {
                      setCustomAccentDraft(e.target.value);
                      if (/^#[0-9a-f]{6}$/i.test(e.target.value.trim())) {
                        onUpdateSettings({ customAccentHex: e.target.value.trim() });
                      }
                    }}
                  />
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Interface Density</div>
                  <div className="setting-desc">
                    Comfortable (32px rows) or Compact (28px rows, 13px body floor).
                  </div>
                </div>
                <div className="segmented-control">
                  {(["comfortable", "compact"] as UiDensity[]).map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={`segmented-btn ${settings.density === d ? "is-active" : ""}`}
                      onClick={() => onUpdateSettings({ density: d })}
                    >
                      {d.charAt(0).toUpperCase() + d.slice(1)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Text Size</div>
                  <div className="setting-desc">
                    Scales all 6 typography steps proportionally ({settings.uiFontSize}px base).
                  </div>
                </div>
                <div className="segmented-control">
                  {[
                    { label: "90%", px: 12 },
                    { label: "100%", px: 13 },
                    { label: "110%", px: 14 },
                    { label: "125%", px: 15 },
                  ].map((opt) => (
                    <button
                      key={opt.px}
                      type="button"
                      className={`segmented-btn ${settings.uiFontSize === opt.px ? "is-active" : ""}`}
                      onClick={() => onUpdateSettings({ uiFontSize: opt.px })}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <ToggleRow
                label="Reduce Motion"
                description="Disable transitions and shimmer animations across the workbench."
                checked={settings.reducedMotion}
                onChange={(v) => onUpdateSettings({ reducedMotion: v })}
              />

              {/* Quick surface presets (preserves Midnight / Daylight compatibility) */}
              <div className="setting-group-block">
                <div className="setting-label">Surface Presets</div>
                <div className="theme-grid">
                  {WORKBENCH_THEMES.map((t) => {
                    const selected = settings.theme === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`theme-card ${selected ? "is-active" : ""}`}
                        onClick={() =>
                          onUpdateSettings({
                            theme: t.id as WorkbenchThemeId,
                            appearance: t.isLight ? "light" : "dark",
                            contrast: t.id === "obsidian" ? "high" : "standard",
                            baseTint: t.id === "slate" ? "cool" : "neutral",
                          })
                        }
                      >
                        <div className="setting-label">{t.label}</div>
                        <div className="setting-desc">{t.description}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {currentCat === "models" && (
            <div className="settings-page">
              <h1 className="type-display">Models &amp; Providers</h1>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Active Model</div>
                  <div className="setting-desc">Default model for new agent turns.</div>
                </div>
                <select
                  className="select-input"
                  value={modelId}
                  onChange={(e) => onModelChange(e.target.value)}
                  aria-label="Active Model"
                >
                  {availableModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Ollama Host URL</div>
                  <div className="setting-desc">
                    Local or LAN Ollama server URL (updates live without restarting daemon).
                  </div>
                </div>
                <div className="setting-inline-input">
                  <input
                    type="url"
                    className="text-input"
                    value={ollamaDraft}
                    onChange={(e) => setOllamaDraft(e.target.value)}
                    aria-label="Ollama Host URL"
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-subtle"
                    onClick={() => {
                      onUpdateSettings({ ollamaHost: ollamaDraft.trim() });
                      onUpdateOllamaHost?.(ollamaDraft.trim());
                    }}
                  >
                    Apply
                  </button>
                  {onTestConnection && (
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      disabled={providerTestStatuses.ollama?.state === "testing"}
                      onClick={() =>
                        void runProviderTest("ollama", {
                          provider: "ollama",
                          baseUrl: ollamaDraft.trim(),
                        })
                      }
                    >
                      {providerTestStatuses.ollama?.state === "testing"
                        ? "Testing…"
                        : "Test"}
                    </button>
                  )}
                </div>
              </div>
              {providerTestStatuses.ollama?.text && (
                <div
                  className={`setting-desc ${
                    providerTestStatuses.ollama.state === "error"
                      ? "text-danger"
                      : "text-success"
                  }`}
                >
                  {providerTestStatuses.ollama.text}
                </div>
              )}

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">OpenAI-Compatible Endpoint</div>
                  <div className="setting-desc">
                    Custom OpenAI-compatible API server (vLLM, LiteLLM, LM Studio, Colab tunnel).
                  </div>
                </div>
                <div className="setting-inline-input">
                  <input
                    type="url"
                    className="text-input"
                    value={openaiCompatBaseDraft}
                    onChange={(e) => setOpenaiCompatBaseDraft(e.target.value)}
                    placeholder="https://.../v1"
                    aria-label="OpenAI-Compatible Base URL"
                  />
                  <input
                    type="password"
                    className="text-input"
                    value={openaiCompatKeyDraft}
                    onChange={(e) => setOpenaiCompatKeyDraft(e.target.value)}
                    placeholder="API key (optional)"
                    aria-label="OpenAI-Compatible API Key"
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-subtle"
                    onClick={() => {
                      const cleanBase = openaiCompatBaseDraft.trim();
                      const cleanKey = openaiCompatKeyDraft.trim() || undefined;
                      onUpdateSettings({ openaiCompatibleBaseUrl: cleanBase });
                      onUpdateOpenAiCompatible?.(cleanBase, cleanKey);
                      if (cleanKey) setOpenaiCompatKeyDraft("");
                    }}
                  >
                    Apply
                  </button>
                  {onTestConnection && (
                    <button
                      type="button"
                      className="btn btn-sm btn-subtle"
                      disabled={
                        providerTestStatuses["openai-compatible"]?.state === "testing"
                      }
                      onClick={() =>
                        void runProviderTest("openai-compatible", {
                          provider: "openai-compatible",
                          ...(openaiCompatBaseDraft.trim()
                            ? { baseUrl: openaiCompatBaseDraft.trim() }
                            : {}),
                          ...(openaiCompatKeyDraft.trim()
                            ? { apiKey: openaiCompatKeyDraft.trim() }
                            : {}),
                        })
                      }
                    >
                      {providerTestStatuses["openai-compatible"]?.state === "testing"
                        ? "Testing…"
                        : "Test"}
                    </button>
                  )}
                </div>
              </div>
              {providerTestStatuses["openai-compatible"]?.text && (
                <div
                  className={`setting-desc ${
                    providerTestStatuses["openai-compatible"].state === "error"
                      ? "text-danger"
                      : "text-success"
                  }`}
                >
                  {providerTestStatuses["openai-compatible"].text}
                </div>
              )}

              <ToggleRow
                label="Expand Thinking Traces by Default"
                description="Keep model reasoning traces expanded instead of collapsed."
                checked={settings.showThinkingTraces}
                onChange={(v) => onUpdateSettings({ showThinkingTraces: v })}
              />

              <div className="setting-group-block">
                <div className="setting-label">
                  OS Keychain Secret Vault ({keychainAvailable ? "Available" : "Unavailable"})
                </div>
                <div className="setting-desc">
                  Encrypted via host OS Keychain. Saving keys hot-reloads into the running daemon without interrupting turns.
                </div>

                <div className="secret-vault-list">
                  {providerSecrets.map((sec) => {
                    const providerKey =
                      sec.envVar === "ANTHROPIC_API_KEY"
                        ? "anthropic"
                        : sec.envVar === "OPENAI_API_KEY"
                          ? "openai"
                          : sec.envVar === "GOOGLE_GENERATIVE_AI_API_KEY"
                            ? "google"
                            : sec.envVar.toLowerCase();
                    const testSt = providerTestStatuses[providerKey];
                    return (
                      <div key={sec.envVar} className="secret-vault-row">
                        <div className="setting-copy">
                          <div className="setting-label">
                            {sec.label} <code>{sec.envVar}</code>
                          </div>
                          <div className="setting-desc">
                            {testSt?.text
                              ? testSt.text
                              : sec.configured
                                ? `Configured (${sec.maskedHint ?? "stored"})`
                                : "API key connection"}
                          </div>
                        </div>
                        <div className="setting-inline-input">
                          <input
                            type="password"
                            className="text-input"
                            value={secretDrafts[sec.envVar] ?? ""}
                            onChange={(e) =>
                              setSecretDrafts((prev) => ({
                                ...prev,
                                [sec.envVar]: e.target.value,
                              }))
                            }
                            placeholder="Paste API key…"
                            aria-label={sec.envVar}
                          />
                          {onSaveProviderSecret && (
                            <button
                              type="button"
                              className="btn btn-sm btn-subtle"
                              disabled={!(secretDrafts[sec.envVar] ?? "").trim()}
                              onClick={() => {
                                const val = (secretDrafts[sec.envVar] ?? "").trim();
                                if (!val) return;
                                onSaveProviderSecret(sec.envVar, val);
                                setSecretDrafts((prev) => ({ ...prev, [sec.envVar]: "" }));
                              }}
                            >
                              <Icon icon={KeyRound} size="meta" />
                              <span>Save</span>
                            </button>
                          )}
                          {onTestConnection && (
                            <button
                              type="button"
                              className="btn btn-sm btn-subtle"
                              disabled={testSt?.state === "testing"}
                              onClick={() =>
                                void runProviderTest(providerKey, {
                                  provider: providerKey,
                                  ...(secretDrafts[sec.envVar]?.trim()
                                    ? { apiKey: secretDrafts[sec.envVar]!.trim() }
                                    : {}),
                                })
                              }
                            >
                              {testSt?.state === "testing" ? "Testing…" : "Test"}
                            </button>
                          )}
                          {sec.configured && onDeleteProviderSecret && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Remove ${sec.envVar}`}
                              onClick={() => onDeleteProviderSecret(sec.envVar)}
                            >
                              <Icon icon={Trash2} size="meta" />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {currentCat === "security" && (
            <div className="settings-page">
              <h1 className="type-display">Access &amp; Approvals</h1>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Approval Policy</div>
                  <div className="setting-desc">
                    Fail-closed permission posture governing edits and shell commands.
                  </div>
                </div>
                <select
                  className="select-input"
                  value={mode}
                  onChange={(e) => onModeChange(e.target.value as ApprovalMode)}
                  aria-label="Approval Policy"
                >
                  {approvalModes.map((am) => (
                    <option key={am} value={am}>
                      {am}
                    </option>
                  ))}
                </select>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Default Rewind Scope</div>
                  <div className="setting-desc">
                    Choose whether checkpoint rewind restores conversation, workspace files, or both.
                  </div>
                </div>
                <div className="segmented-control">
                  {(["both", "conversation", "workspace"] as RewindScope[]).map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`segmented-btn ${settings.defaultRewindScope === s ? "is-active" : ""}`}
                      onClick={() => onUpdateSettings({ defaultRewindScope: s })}
                    >
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {currentCat === "environments" && (
            <div className="settings-page">
              <h1 className="type-display">Environments</h1>
              <div className="setting-group-block">
                <div className="setting-label">
                  {cloudSpacesAvailable
                    ? "Cloud Run & gVisor Spaces Connected"
                    : "Novalo Cloud & Self-Hosted Cloud Run"}
                </div>
                <div className="setting-desc">
                  {cloudSpacesAvailable
                    ? "Your remote Cloud Run / gVisor sandbox runtime is active. Create or join Spaces below."
                    : "Connect to Managed Novalo Cloud (cloud.novalo.in) or your own self-hosted Cloud Run Gateway to launch isolated gVisor Spaces."}
                </div>
                <div style={{ display: "flex", gap: "8px", marginTop: "10px", flexWrap: "wrap" }}>
                  <a
                    className="btn-secondary"
                    href="https://cloud.novalo.in/auth/desktop?redirect=harness://auth/callback"
                    target="_blank"
                    rel="noreferrer"
                    style={{ textDecoration: "none", display: "inline-flex", alignItems: "center" }}
                  >
                    Sign in to Novalo Cloud
                  </a>
                </div>
              </div>
              <SpacesView
                spaces={spaces}
                activeRoomSpaceId={activeRoomSpaceId}
                roomAwareness={roomAwareness}
                roomApprovals={roomApprovals}
                onRefresh={onRefreshSpaces ?? (() => {})}
                onCreateSpace={onCreateSpace ?? (() => {})}
                onDeleteSpace={onDeleteSpace ?? (() => {})}
                onSelectSpaceSession={onSelectSpaceSession ?? (() => {})}
                onResolveRoomApproval={onResolveRoomApproval}
              />
            </div>
          )}

          {currentCat === "extensions" && (
            <div className="settings-page">
              <h1 className="type-display">Extensions</h1>
              <MarketplaceView
                catalog={marketplaceCatalog}
                registries={marketplaceRegistries}
                agents={registeredAgents}
                skills={skills}
                onRefresh={onRefreshMarketplace ?? (() => {})}
                onInstallPlugin={(pluginId) => onInstallPlugin?.(pluginId, "user")}
                onRemovePlugin={(pluginId) => onRemovePlugin?.(pluginId, "user")}
                onAddRegistry={(name, pathOrUrl) =>
                  onAddRegistry?.(
                    name,
                    pathOrUrl.startsWith("http")
                      ? { source: "url", url: pathOrUrl }
                      : { source: "directory", path: pathOrUrl },
                    "user",
                  )
                }
              />

              <div className="setting-group-block">
                <div className="setting-label">Connected MCP Servers ({mcpServers.length})</div>
                {mcpServers.length === 0 ? (
                  <div className="setting-desc">No MCP servers configured.</div>
                ) : (
                  mcpServers.map((srv) => (
                    <div key={srv.name} className="setting-row">
                      <div className="setting-copy">
                        <div className="setting-label">{srv.name}</div>
                        <div className="setting-desc">
                          {srv.tools.length} tool{srv.tools.length === 1 ? "" : "s"}
                        </div>
                        {srv.tools.length > 0 && (
                          <details className="mcp-tools-details">
                            <summary className="type-meta">Inspect tools</summary>
                            <ul className="mcp-tools-list">
                              {srv.tools.map((t) => (
                                <li key={t.name} className="mcp-tool-item">
                                  <code>{t.name}</code>
                                  {t.description && (
                                    <span className="type-meta"> — {t.description}</span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </div>
                      {onRemoveMcpServer && (
                        <button
                          type="button"
                          className="btn btn-sm btn-subtle"
                          aria-label={`Remove MCP server ${srv.name}`}
                          onClick={() => void onRemoveMcpServer(srv.name)}
                        >
                          <Icon icon={Trash2} size="meta" />
                          <span>Disconnect</span>
                        </button>
                      )}
                    </div>
                  ))
                )}

                {onAddMcpServer && (
                  <form
                    className="mini-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const cleanName = mcpNameDraft.trim();
                      const cleanTarget = mcpTargetDraft.trim();
                      if (!cleanName || !cleanTarget) return;
                      void (async () => {
                        let ok: boolean | void = false;
                        if (mcpTransport === "stdio") {
                          const parts = cleanTarget.split(/\s+/).filter(Boolean);
                          ok = await onAddMcpServer({
                            name: cleanName,
                            transport: "stdio",
                            command: parts[0],
                            args: parts.slice(1),
                          });
                        } else {
                          ok = await onAddMcpServer({
                            name: cleanName,
                            transport: mcpTransport,
                            url: cleanTarget,
                          });
                        }
                        if (ok !== false) {
                          setMcpNameDraft("");
                          setMcpTargetDraft("");
                        }
                      })();
                    }}
                  >
                    <div className="setting-label">Add MCP Server</div>
                    <div className="setting-inline-input">
                      <input
                        type="text"
                        className="text-input text-input-sm"
                        value={mcpNameDraft}
                        onChange={(e) => setMcpNameDraft(e.target.value)}
                        placeholder="Server name (e.g. github)"
                        aria-label="MCP Server Name"
                      />
                      <select
                        className="select-input select-input-sm"
                        value={mcpTransport}
                        onChange={(e) =>
                          setMcpTransport(
                            e.target.value as "stdio" | "http" | "sse" | "ws",
                          )
                        }
                        aria-label="MCP Transport"
                      >
                        <option value="stdio">stdio</option>
                        <option value="http">http</option>
                        <option value="sse">sse</option>
                        <option value="ws">ws</option>
                      </select>
                      <input
                        type="text"
                        className="text-input text-input-sm"
                        value={mcpTargetDraft}
                        onChange={(e) => setMcpTargetDraft(e.target.value)}
                        placeholder={
                          mcpTransport === "stdio"
                            ? "Command & args (e.g. npx -y @mcp/server)"
                            : "Endpoint URL (https://...)"
                        }
                        aria-label="MCP Command or URL"
                      />
                      <button
                        type="submit"
                        className="btn btn-sm btn-primary"
                        disabled={!mcpNameDraft.trim() || !mcpTargetDraft.trim()}
                      >
                        Add Server
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </div>
          )}

          {currentCat === "automations" && (
            <div className="settings-page">
              <h1 className="type-display">Automations</h1>
              <AutomationsView
                jobs={cronJobs}
                onRefresh={onRefreshCron ?? (() => {})}
                onCreateJob={onCreateCronJob ?? (() => {})}
                onRunJob={onRunCronJob ?? (() => {})}
                onDeleteJob={onDeleteCronJob ?? (() => {})}
              />
            </div>
          )}

          {currentCat === "daemon" && (
            <div className="settings-page">
              <h1 className="type-display">Connection</h1>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">
                    {daemonManaged ? "Managed Local Daemon" : "Remote Daemon"}
                  </div>
                  <div className="setting-desc">Active endpoint: {daemonUrl}</div>
                </div>
                {onRestartDaemon && (
                  <button
                    type="button"
                    className="btn btn-sm btn-subtle"
                    onClick={onRestartDaemon}
                  >
                    <Icon icon={RefreshCw} size="meta" />
                    <span>Restart Daemon</span>
                  </button>
                )}
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Daemon URL</div>
                  <div className="setting-desc">
                    Connect to local daemon or remote Cloud Space gateway.
                  </div>
                </div>
                <div className="setting-inline-input">
                  <input
                    type="url"
                    className="text-input"
                    value={daemonDraft}
                    onChange={(e) => setDaemonDraft(e.target.value)}
                    aria-label="Daemon URL"
                  />
                  <input
                    type="password"
                    className="text-input"
                    value={daemonTokenDraft}
                    onChange={(e) => setDaemonTokenDraft(e.target.value)}
                    placeholder="Bearer token (optional)"
                    aria-label="Daemon Bearer Token"
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() =>
                      onSwitchDaemonTarget(
                        daemonDraft.trim(),
                        daemonTokenDraft.trim() || undefined,
                      )
                    }
                  >
                    Connect
                  </button>
                </div>
              </div>
            </div>
          )}

          {currentCat === "advanced" && (
            <div className="settings-page">
              <h1 className="type-display">Advanced</h1>

              <ToggleRow
                label="Developer Status Bar"
                description="Show compact footer bar with connection health, background tasks, and terminal trigger."
                checked={settings.showDeveloperStatusBar}
                onChange={(v) => onUpdateSettings({ showDeveloperStatusBar: v })}
              />

              <ToggleRow
                label="Auto-Open Inspector on Changes"
                description="Automatically reveal the Changes inspector when the agent produces a diff or artifact."
                checked={settings.autoOpenDiffOnProposal}
                onChange={(v) => onUpdateSettings({ autoOpenDiffOnProposal: v })}
              />

              <div className="setting-group-block">
                <div className="setting-label">Keyboard Shortcuts (~/.harness/keybindings.json)</div>
                {keybindingConflicts.length > 0 && (
                  <div className="setting-desc">
                    Conflicts detected:{" "}
                    {keybindingConflicts
                      .map((c) => `${c.chord} (${c.commands.join(", ")})`)
                      .join("; ")}
                  </div>
                )}
                {invalidKeybindings.length > 0 && (
                  <div className="setting-desc">
                    Ignored invalid overrides:{" "}
                    {invalidKeybindings
                      .map((inv) => `${inv.command}: ${inv.reason}`)
                      .join("; ")}
                  </div>
                )}
                <div className="shortcuts-list">
                  {Object.values(DEFAULT_KEYBINDINGS).map((kb) => {
                    const resolvedChord = keybindings?.[kb.id] ?? kb.chord;
                    const isOverridden = resolvedChord !== kb.chord;
                    return (
                      <div key={kb.id} className="shortcut-row">
                        <span className="type-ui">
                          {kb.label}
                          {isOverridden ? " (custom)" : ""}
                        </span>
                        <kbd className="approval-kbd">
                          {formatShortcutHint(resolvedChord)}
                        </kbd>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="setting-group-block">
                <div className="setting-label">Daemon Logs ({daemonLogs.length})</div>
                <div className="daemon-logs-box logs-mono">
                  {daemonLogs.length === 0 ? (
                    <div className="setting-desc">No daemon logs recorded yet.</div>
                  ) : (
                    daemonLogs.slice(-80).map((entry, i) => (
                      <div key={i} className={`log-line is-${entry.stream}`}>
                        <span className="log-stream">[{entry.stream}]</span>{" "}
                        <span className="log-text">{entry.line}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-copy">
                  <div className="setting-label">Reset All Preferences</div>
                  <div className="setting-desc">
                    Restore default appearance, layout, and workbench settings.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-subtle"
                  onClick={onResetSettings}
                >
                  <Icon icon={RotateCcw} size="meta" />
                  <span>Reset Defaults</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </main>
    </section>
  );
}
