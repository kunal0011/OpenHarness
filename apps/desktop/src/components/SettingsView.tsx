import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  Check,
  Code2,
  FolderOpen,
  KeyRound,
  Keyboard,
  Palette,
  Plug,
  RotateCcw,
  RotateCw,
  Search,
  Server,
  Shield,
  Sliders,
  Sparkles,
  Store,
  Trash2,
} from "lucide-react";
import {
  ACCENT_PALETTES,
  WORKBENCH_THEMES,
  type AccentColorId,
  type SettingsCategoryId,
  type UiDensity,
  type WorkbenchSettings,
  type WorkbenchThemeId,
} from "../lib/settings-store";
import type {
  ApprovalMode,
  LayoutPreset,
  McpServerSummary,
  ProviderSecretStatus,
  RewindScope,
  SkillSummary,
} from "../lib/types";

export interface SettingsViewProps {
  settings: WorkbenchSettings;
  activeCategory?: SettingsCategoryId;
  workspaceDir: string | null;
  daemonUrl: string;
  daemonManaged: boolean;
  mode: ApprovalMode;
  approvalModes: readonly ApprovalMode[];
  modelId: string;
  availableModels: readonly string[];
  mcpServers: readonly McpServerSummary[];
  skills?: readonly SkillSummary[];
  providerSecrets?: readonly ProviderSecretStatus[];
  keychainAvailable?: boolean;
  globalShortcut?: string;
  onCategoryChange?: (category: SettingsCategoryId) => void;
  onUpdateSettings: (patch: Partial<WorkbenchSettings>) => void;
  onResetSettings: () => void;
  onPickWorkspace?: () => void;
  onSaveProviderSecret?: (envVar: string, value: string) => Promise<void>;
  onDeleteProviderSecret?: (envVar: string) => Promise<void>;
  onChangeGlobalShortcut?: (accelerator: string) => Promise<void>;
  onSwitchDaemonTarget: (url: string, token?: string) => void;
  onRestartManagedDaemon?: () => void;
  onModeChange: (mode: ApprovalMode) => void;
  onModelChange: (modelId: string) => void;
  onOpenMarketplace?: () => void;
  onClose?: () => void;
}

const CATEGORIES: ReadonlyArray<{
  id: SettingsCategoryId;
  label: string;
  subtitle: string;
  Icon: React.ComponentType<{ size?: number }>;
}> = [
  {
    id: "general",
    label: "General",
    subtitle: "Workspace startup, defaults, and turn queue behavior",
    Icon: Sliders,
  },
  {
    id: "appearance",
    label: "Appearance",
    subtitle: "Color theme, accent palette, interface density, and typography",
    Icon: Palette,
  },
  {
    id: "models",
    label: "Models & Providers",
    subtitle: "Active LLM selection, Ollama local discovery, and trace display",
    Icon: Sparkles,
  },
  {
    id: "security",
    label: "Agents & Security",
    subtitle: "Tool approval policy modes and ShadowGit checkpointing",
    Icon: Shield,
  },
  {
    id: "editor",
    label: "Editor & Terminal",
    subtitle: "Monaco code editor and integrated PTY terminal preferences",
    Icon: Code2,
  },
  {
    id: "daemon",
    label: "Daemon & Cloud",
    subtitle: "Local Harness sidecar supervision and remote Space attachment",
    Icon: Server,
  },
  {
    id: "mcp",
    label: "MCP & Extensions",
    subtitle: "Connected Model Context Protocol servers, skills, and plugins",
    Icon: Plug,
  },
  {
    id: "shortcuts",
    label: "Shortcuts",
    subtitle: "Native menu accelerators and workbench keybindings",
    Icon: Keyboard,
  },
];

const APPROVAL_DESCRIPTIONS: Record<
  ApprovalMode,
  { title: string; detail: string }
> = {
  manual: {
    title: "Manual Approval",
    detail: "Prompt before running mutating file writes, bash, or sandbox tools.",
  },
  agent_auto: {
    title: "Agent Auto",
    detail: "Allow read-only & scoped workspace tools; ask on sensitive actions.",
  },
  classifier_auto: {
    title: "Classifier Auto",
    detail: "Risk-scored automated evaluation before blocking high-impact operations.",
  },
  full_auto: {
    title: "Full Auto",
    detail: "Autonomous execution inside OS Seatbelt / bwrap / gVisor sandbox.",
  },
};

const KEYBOARD_SHORTCUTS: ReadonlyArray<{
  keys: string;
  action: string;
  scope: string;
}> = [
  { keys: "⌘K", action: "Open Command Palette", scope: "Global" },
  { keys: "⌘,", action: "Open Settings Center", scope: "Global" },
  { keys: "⌘N / ⌘⇧N", action: "New Agent Thread / New Window", scope: "Agent HQ" },
  { keys: "⌘O", action: "Open Workspace Folder…", scope: "Workspace" },
  { keys: "⌘S", action: "Save Active Editor File", scope: "Monaco Editor" },
  { keys: "⌘W", action: "Close Active Editor Tab", scope: "Monaco Editor" },
  { keys: "⌘B", action: "Toggle Left Sidebar", scope: "Layout" },
  { keys: "⌘J / ⌃`", action: "Toggle Integrated PTY Terminal", scope: "Layout" },
  { keys: "⌘⇧I / ⌘⇧P", action: "Toggle Diffs / Live Browser Preview", scope: "Layout" },
  { keys: "⌘⇧Space", action: "Global Quick-Summon Window", scope: "OS Hotkey" },
  { keys: "⌘1 / ⌘2 / ⌘3", action: "Switch Agent / IDE / Review Preset", scope: "Layout" },
];

function SettingToggle({
  id,
  checked,
  onChange,
  label,
}: {
  id: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}): React.JSX.Element {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`toggle-switch ${checked ? "is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="toggle-thumb" />
    </button>
  );
}

export function SettingsView({
  settings,
  activeCategory: controlledCategory,
  workspaceDir,
  daemonUrl,
  daemonManaged,
  mode,
  approvalModes,
  modelId,
  availableModels,
  mcpServers,
  skills = [],
  providerSecrets = [],
  keychainAvailable = false,
  globalShortcut = "CommandOrControl+Shift+Space",
  onCategoryChange,
  onUpdateSettings,
  onResetSettings,
  onPickWorkspace,
  onSaveProviderSecret,
  onDeleteProviderSecret,
  onChangeGlobalShortcut,
  onSwitchDaemonTarget,
  onRestartManagedDaemon,
  onModeChange,
  onModelChange,
  onOpenMarketplace,
  onClose,
}: SettingsViewProps): React.JSX.Element {
  const [internalCategory, setInternalCategory] =
    useState<SettingsCategoryId>("appearance");
  const activeCategory = controlledCategory ?? internalCategory;
  const selectCategory = (cat: SettingsCategoryId) => {
    setInternalCategory(cat);
    onCategoryChange?.(cat);
  };

  const [searchQuery, setSearchQuery] = useState("");
  const [urlInput, setUrlInput] = useState(daemonUrl);
  useEffect(() => {
    setUrlInput(daemonUrl);
  }, [daemonUrl]);
  const [tokenInput, setTokenInput] = useState("");
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [savingSecretKey, setSavingSecretKey] = useState<string | null>(null);

  const q = searchQuery.trim().toLowerCase();
  const matchesSearch = (categoryLabel: string, ...terms: string[]): boolean => {
    if (!q) return true;
    const haystack = `${categoryLabel} ${terms.join(" ")}`.toLowerCase();
    return haystack.includes(q);
  };

  const showCategory = (id: SettingsCategoryId): boolean =>
    q.length > 0 || activeCategory === id;

  const currentMeta =
    CATEGORIES.find((c) => c.id === activeCategory) ?? CATEGORIES[0]!;

  const visibleGeneralRows = {
    workspace: matchesSearch("General", "workspace", "folder", "project", "directory"),
    layout: matchesSearch("General", "default layout", "agent", "ide", "review"),
    queue: matchesSearch("General", "turn queue", "followup", "steer"),
    autoDiff: matchesSearch("General", "auto open diff", "inspector"),
    welcome: matchesSearch("General", "welcome", "starter prompts"),
    autoSave: matchesSearch("General", "auto save", "editor", "files"),
    notifications: matchesSearch("General", "native notifications", "dock", "badge", "alert"),
    globalHotkey: matchesSearch("General", "global shortcut", "hotkey", "quick summon"),
    previewUrl: matchesSearch("General", "browser preview", "localhost", "webview"),
  };
  const anyGeneral = Object.values(visibleGeneralRows).some(Boolean);

  const visibleAppearanceRows = {
    theme: matchesSearch("Appearance", "theme", "dark", "light", "midnight", "obsidian", "slate", "daylight"),
    accent: matchesSearch("Appearance", "accent", "color", "cobalt", "emerald", "violet"),
    density: matchesSearch("Appearance", "density", "compact", "comfortable", "spacious"),
    fontSize: matchesSearch("Appearance", "ui font size", "scale", "typography"),
    motion: matchesSearch("Appearance", "reduced motion", "animation"),
  };
  const anyAppearance = Object.values(visibleAppearanceRows).some(Boolean);

  const visibleModelsRows = {
    activeModel: matchesSearch("Models Providers", "model", "ollama", "claude", "gpt", "gemini"),
    keychain: matchesSearch("Models Providers", "keychain", "api key", "secret", "vault", "anthropic", "openai", "gemini", "ollama"),
    ollamaHost: matchesSearch("Models Providers", "ollama", "endpoint", "local host"),
    thinking: matchesSearch("Models Providers", "thinking", "reasoning trace"),
    usage: matchesSearch("Models Providers", "token", "usage", "cost"),
  };
  const anyModels = Object.values(visibleModelsRows).some(Boolean);

  const visibleSecurityRows = {
    mode: matchesSearch("Agents Security", "approval mode", "manual", "agent_auto", "classifier_auto", "full_auto"),
    rewind: matchesSearch("Agents Security", "rewind", "scope", "conversation", "workspace"),
    checkpoints: matchesSearch("Agents Security", "shadowgit", "checkpoints"),
  };
  const anySecurity = Object.values(visibleSecurityRows).some(Boolean);

  const visibleEditorRows = {
    editorFont: matchesSearch("Editor Terminal", "monaco", "editor font size"),
    tabSize: matchesSearch("Editor Terminal", "tab size", "indent", "spaces"),
    wordWrap: matchesSearch("Editor Terminal", "word wrap"),
    minimap: matchesSearch("Editor Terminal", "minimap"),
    lineNumbers: matchesSearch("Editor Terminal", "line numbers", "relative"),
    termFont: matchesSearch("Editor Terminal", "terminal font", "xterm", "pty"),
    cursorStyle: matchesSearch("Editor Terminal", "cursor style", "blink", "block", "bar"),
    scrollback: matchesSearch("Editor Terminal", "scrollback", "buffer"),
  };
  const anyEditor = Object.values(visibleEditorRows).some(Boolean);

  const visibleDaemonRows = {
    connection: matchesSearch("Daemon Cloud", "daemon", "cloud space", "url", "token", "restart"),
  };
  const anyDaemon = Object.values(visibleDaemonRows).some(Boolean);

  const visibleMcpRows = {
    servers: matchesSearch("MCP Extensions", "mcp", "server", "skills", "plugins", "marketplace"),
  };
  const anyMcp = Object.values(visibleMcpRows).some(Boolean);

  const visibleShortcuts =
    q.length === 0
      ? KEYBOARD_SHORTCUTS
      : KEYBOARD_SHORTCUTS.filter((s) =>
          matchesSearch("Shortcuts", s.keys, s.action, s.scope),
        );

  const nothingMatched =
    q.length > 0 &&
    !anyGeneral &&
    !anyAppearance &&
    !anyModels &&
    !anySecurity &&
    !anyEditor &&
    !anyDaemon &&
    !anyMcp &&
    visibleShortcuts.length === 0;

  return (
    <section className="settings-shell" aria-label="Workbench Settings Center">
      <aside className="settings-nav" aria-label="Settings Categories">
        <div className="settings-nav-header">
          <div>
            <h2 className="settings-title">Settings</h2>
            <div className="settings-subtitle-sm">Harness Desktop v0.2</div>
          </div>
          {onClose && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onClose}
              title="Back to Workbench"
            >
              <ArrowLeft size={13} />
              <span>Back</span>
            </button>
          )}
        </div>

        <div className="settings-search-box">
          <Search size={13} className="muted-icon" />
          <input
            aria-label="Search settings"
            className="settings-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search settings…"
          />
        </div>

        <nav className="settings-cat-list">
          {CATEGORIES.map(({ id, label, Icon }) => {
            const active = q.length === 0 && activeCategory === id;
            return (
              <button
                key={id}
                type="button"
                className={`settings-cat-btn ${active ? "is-active" : ""}`}
                onClick={() => {
                  setSearchQuery("");
                  selectCategory(id);
                }}
              >
                <Icon size={15} />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>

        <div className="settings-nav-footer">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onResetSettings}
          >
            <RotateCcw size={12} />
            <span>Reset Defaults</span>
          </button>
        </div>
      </aside>

      <div className="settings-content">
        <header className="settings-content-header">
          <h1>{q ? `Search results for “${searchQuery}”` : currentMeta.label}</h1>
          <p>
            {q
              ? "Showing matching preferences across all categories"
              : currentMeta.subtitle}
          </p>
        </header>

        {nothingMatched && (
          <div className="empty-state">
            No settings matched “{searchQuery}”. Clear search to browse categories.
          </div>
        )}

        {showCategory("general") && anyGeneral && (
          <section className="settings-section" aria-label="General Settings">
            {q && <h3 className="settings-search-group">General</h3>}

            {visibleGeneralRows.workspace && (
              <div className="setting-row">
                <div className="setting-info">
                  <div className="setting-label">Active Workspace Folder</div>
                  <div className="setting-desc">
                    {workspaceDir ?? "No workspace mounted"}
                  </div>
                </div>
                <div className="setting-control">
                  {onPickWorkspace && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={onPickWorkspace}
                    >
                      <FolderOpen size={13} />
                      <span>Change Folder…</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {visibleGeneralRows.layout && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-default-layout">
                    Default Workbench Layout
                  </label>
                  <div className="setting-desc">
                    Layout preset applied when opening a new workspace window.
                  </div>
                </div>
                <div className="setting-control">
                  <select
                    id="set-default-layout"
                    className="select-input select-input-sm"
                    value={settings.defaultLayout}
                    onChange={(e) =>
                      onUpdateSettings({
                        defaultLayout: e.target.value as LayoutPreset,
                      })
                    }
                  >
                    <option value="agent">Agent HQ</option>
                    <option value="ide">IDE Split</option>
                    <option value="review">Diff &amp; Review</option>
                  </select>
                </div>
              </div>
            )}

            {visibleGeneralRows.queue && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-queue-mode">
                    Default Turn Queue Mode
                  </label>
                  <div className="setting-desc">
                    Choose whether concurrent prompts queue cleanly or steer active execution.
                  </div>
                </div>
                <div className="setting-control">
                  <select
                    id="set-queue-mode"
                    className="select-input select-input-sm"
                    value={settings.defaultQueueMode}
                    onChange={(e) =>
                      onUpdateSettings({
                        defaultQueueMode: e.target.value as "followUp" | "steer",
                      })
                    }
                  >
                    <option value="followUp">followUp</option>
                    <option value="steer">steer</option>
                  </select>
                </div>
              </div>
            )}

            {visibleGeneralRows.autoDiff && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-auto-diff">
                    Auto-Open Inspector on Proposed Diffs
                  </label>
                  <div className="setting-desc">
                    Automatically reveal the right diff review drawer when the agent proposes file changes.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-auto-diff"
                    checked={settings.autoOpenDiffOnProposal}
                    label="Auto-Open Inspector on Proposed Diffs"
                    onChange={(v) =>
                      onUpdateSettings({ autoOpenDiffOnProposal: v })
                    }
                  />
                </div>
              </div>
            )}

            {visibleGeneralRows.welcome && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-welcome-prompts">
                    Show Welcome Starter Prompts
                  </label>
                  <div className="setting-desc">
                    Display quick-action repository starter cards in empty Agent HQ threads.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-welcome-prompts"
                    checked={settings.showWelcomePrompts}
                    label="Show Welcome Starter Prompts"
                    onChange={(v) => onUpdateSettings({ showWelcomePrompts: v })}
                  />
                </div>
              </div>
            )}

            {visibleGeneralRows.autoSave && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-auto-save">
                    Auto-Save Modified Editor Files
                  </label>
                  <div className="setting-desc">
                    Persist Monaco Editor buffers automatically after brief typing pauses.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-auto-save"
                    checked={settings.autoSaveFiles}
                    label="Auto-Save Modified Editor Files"
                    onChange={(v) => onUpdateSettings({ autoSaveFiles: v })}
                  />
                </div>
              </div>
            )}

            {visibleGeneralRows.notifications && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-native-notifs">
                    Native OS Notifications &amp; Dock Badges
                  </label>
                  <div className="setting-desc">
                    Alert via macOS/OS notifications and Dock badges when background turns complete or request approval.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-native-notifs"
                    checked={settings.enableNotifications}
                    label="Native OS Notifications"
                    onChange={(v) => onUpdateSettings({ enableNotifications: v })}
                  />
                </div>
              </div>
            )}

            {visibleGeneralRows.globalHotkey && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-global-hotkey">
                    Global Quick-Summon Hotkey
                  </label>
                  <div className="setting-desc">
                    System-wide OS shortcut to summon Harness Workbench from any app.
                  </div>
                </div>
                <div className="setting-control setting-control-wide">
                  <select
                    id="set-global-hotkey"
                    className="select-input select-input-sm"
                    value={globalShortcut}
                    onChange={(e) =>
                      void onChangeGlobalShortcut?.(e.target.value)
                    }
                  >
                    <option value="CommandOrControl+Shift+Space">⌘⇧Space (Default)</option>
                    <option value="Alt+Space">⌥Space</option>
                    <option value="CommandOrControl+Alt+H">⌘⌥H</option>
                    <option value="">Disabled</option>
                  </select>
                </div>
              </div>
            )}

            {visibleGeneralRows.previewUrl && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-preview-url">
                    Default Live Preview URL
                  </label>
                  <div className="setting-desc">
                    Initial target loaded when opening the built-in Electron Browser Preview pane.
                  </div>
                </div>
                <div className="setting-control setting-control-wide">
                  <input
                    id="set-preview-url"
                    className="text-input text-input-sm"
                    value={settings.defaultPreviewUrl}
                    onChange={(e) =>
                      onUpdateSettings({ defaultPreviewUrl: e.target.value })
                    }
                  />
                </div>
              </div>
            )}
          </section>
        )}

        {showCategory("appearance") && anyAppearance && (
          <section className="settings-section" aria-label="Appearance Settings">
            {q && <h3 className="settings-search-group">Appearance</h3>}

            {visibleAppearanceRows.theme && (
              <div className="setting-block">
                <div className="setting-info">
                  <div className="setting-label">Color Theme</div>
                  <div className="setting-desc">
                    Applies immediately across the native workbench, Monaco Editor, and PTY terminal.
                  </div>
                </div>
                <div className="theme-grid">
                  {WORKBENCH_THEMES.map((t) => {
                    const selected = settings.theme === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={`theme-card ${selected ? "is-active" : ""}`}
                        onClick={() =>
                          onUpdateSettings({ theme: t.id as WorkbenchThemeId })
                        }
                      >
                        <div
                          className="theme-swatch-preview"
                          style={{
                            background: t.bg,
                            borderColor: t.border,
                          }}
                        >
                          <span
                            className="theme-swatch-sidebar"
                            style={{ background: t.panel, borderColor: t.border }}
                          />
                          <span
                            className="theme-swatch-accent"
                            style={{
                              background:
                                ACCENT_PALETTES[settings.accent]?.hex ?? "#3b82f6",
                            }}
                          />
                        </div>
                        <div className="theme-card-meta">
                          <div className="theme-card-title">
                            <span>{t.label}</span>
                            {selected && <Check size={13} className="accent-icon" />}
                          </div>
                          <div className="theme-card-desc">{t.description}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {visibleAppearanceRows.accent && (
              <div className="setting-row">
                <div className="setting-info">
                  <div className="setting-label">Accent Color</div>
                  <div className="setting-desc">
                    Highlight color for active tabs, focus rings, and primary actions.
                  </div>
                </div>
                <div className="accent-swatches">
                  {(Object.keys(ACCENT_PALETTES) as AccentColorId[]).map((key) => {
                    const pal = ACCENT_PALETTES[key];
                    const selected = settings.accent === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`accent-swatch ${selected ? "is-active" : ""}`}
                        style={{ background: pal.hex }}
                        title={pal.label}
                        aria-label={`Accent ${pal.label}`}
                        onClick={() => onUpdateSettings({ accent: key })}
                      >
                        {selected && <Check size={12} color="#fff" />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {visibleAppearanceRows.density && (
              <div className="setting-row">
                <div className="setting-info">
                  <div className="setting-label">Interface Density</div>
                  <div className="setting-desc">
                    Adjust spacing across message cards, sidebars, and explorer rows.
                  </div>
                </div>
                <div className="segmented-control" role="group" aria-label="UI Density">
                  {(["compact", "comfortable", "spacious"] as UiDensity[]).map(
                    (d) => (
                      <button
                        key={d}
                        type="button"
                        className={`segmented-btn ${settings.density === d ? "is-active" : ""}`}
                        onClick={() => onUpdateSettings({ density: d })}
                      >
                        {d}
                      </button>
                    ),
                  )}
                </div>
              </div>
            )}

            {visibleAppearanceRows.fontSize && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-ui-font">
                    Workbench Font Size ({settings.uiFontSize}px)
                  </label>
                  <div className="setting-desc">
                    Base UI font size across navigation, sidebars, and chat prose.
                  </div>
                </div>
                <div className="setting-control-inline">
                  <input
                    id="set-ui-font"
                    type="range"
                    min={12}
                    max={15}
                    step={1}
                    value={settings.uiFontSize}
                    onChange={(e) =>
                      onUpdateSettings({
                        uiFontSize: Number.parseInt(e.target.value, 10),
                      })
                    }
                  />
                  <span className="version-tag">{settings.uiFontSize}px</span>
                </div>
              </div>
            )}

            {visibleAppearanceRows.motion && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-reduced-motion">
                    Reduced Motion
                  </label>
                  <div className="setting-desc">
                    Disable UI animations and spinner transitions.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-reduced-motion"
                    checked={settings.reducedMotion}
                    label="Reduced Motion"
                    onChange={(v) => onUpdateSettings({ reducedMotion: v })}
                  />
                </div>
              </div>
            )}
          </section>
        )}

        {showCategory("models") && anyModels && (
          <section className="settings-section" aria-label="Models and Providers">
            {q && <h3 className="settings-search-group">Models &amp; Providers</h3>}

            {visibleModelsRows.activeModel && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="settings-model-select">
                    Active Session Model
                  </label>
                  <div className="setting-desc">
                    Includes local Ollama auto-discovered models and configured cloud providers.
                  </div>
                </div>
                <div className="setting-control setting-control-wide">
                  <select
                    id="settings-model-select"
                    className="select-input select-input-sm"
                    value={modelId}
                    onChange={(e) => onModelChange(e.target.value)}
                  >
                    {availableModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            )}

            {visibleModelsRows.ollamaHost && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-ollama-host">
                    Preferred Ollama Endpoint
                  </label>
                  <div className="setting-desc">
                    Local Ollama server probed on daemon boot (`OLLAMA_HOST`).
                  </div>
                </div>
                <div className="setting-control setting-control-wide">
                  <input
                    id="set-ollama-host"
                    className="text-input text-input-sm"
                    value={settings.ollamaHost}
                    onChange={(e) =>
                      onUpdateSettings({ ollamaHost: e.target.value })
                    }
                  />
                </div>
              </div>
            )}

            {visibleModelsRows.keychain && (
              <div className="setting-block">
                <div className="setting-row-top">
                  <div className="setting-info">
                    <div className="setting-label">
                      OS Keychain Secret Vault
                    </div>
                    <div className="setting-desc">
                      Encrypted via Electron <code>safeStorage</code> (macOS Keychain / DPAPI / libsecret) and injected automatically into the supervised daemon. Keys never leave encrypted storage to plaintext.
                    </div>
                  </div>
                  <span className="version-tag">
                    {keychainAvailable ? "Keychain Active" : "Unavailable in Browser"}
                  </span>
                </div>

                <div className="vault-list">
                  {(providerSecrets.length > 0
                    ? providerSecrets
                    : [
                        { envVar: "ANTHROPIC_API_KEY", label: "Anthropic", configured: false },
                        { envVar: "OPENAI_API_KEY", label: "OpenAI", configured: false },
                        { envVar: "GOOGLE_GENERATIVE_AI_API_KEY", label: "Google Gemini", configured: false },
                        { envVar: "OLLAMA_API_KEY", label: "Ollama Cloud", configured: false },
                        { envVar: "HARNESS_CLOUD_TOKEN", label: "Harness Cloud Space", configured: false },
                      ]
                  ).map((item) => {
                    const draft = secretDrafts[item.envVar] ?? "";
                    const busy = savingSecretKey === item.envVar;
                    return (
                      <div key={item.envVar} className="vault-row">
                        <div className="vault-meta">
                          <div className="vault-title">
                            <KeyRound size={13} className="accent-icon" />
                            <span>{item.label}</span>
                            <code className="md-inline-code">{item.envVar}</code>
                          </div>
                          <div className="setting-desc">
                            {item.configured
                              ? `Stored in OS Keychain (${"maskedHint" in item && item.maskedHint ? item.maskedHint : "encrypted"})`
                              : "Not stored — falls back to shell environment if present."}
                          </div>
                        </div>

                        <div className="vault-controls">
                          <input
                            type="password"
                            className="text-input text-input-sm vault-input"
                            value={draft}
                            onChange={(e) =>
                              setSecretDrafts((prev) => ({
                                ...prev,
                                [item.envVar]: e.target.value,
                              }))
                            }
                            placeholder={
                              item.configured ? "Enter new key to rotate…" : "Paste API key…"
                            }
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!draft.trim() || busy || !onSaveProviderSecret}
                            onClick={async () => {
                              if (!onSaveProviderSecret || !draft.trim()) return;
                              setSavingSecretKey(item.envVar);
                              try {
                                await onSaveProviderSecret(item.envVar, draft.trim());
                                setSecretDrafts((prev) => ({
                                  ...prev,
                                  [item.envVar]: "",
                                }));
                              } finally {
                                setSavingSecretKey(null);
                              }
                            }}
                          >
                            {item.configured ? "Update" : "Save"}
                          </button>
                          {item.configured && onDeleteProviderSecret && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              title={`Remove ${item.envVar} from Keychain`}
                              onClick={() => void onDeleteProviderSecret(item.envVar)}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {visibleModelsRows.thinking && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-show-thinking">
                    Show Collapsible Reasoning Traces
                  </label>
                  <div className="setting-desc">
                    Render `thinking.delta` chains inside assistant message cards.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-show-thinking"
                    checked={settings.showThinkingTraces}
                    label="Show Collapsible Reasoning Traces"
                    onChange={(v) => onUpdateSettings({ showThinkingTraces: v })}
                  />
                </div>
              </div>
            )}

            {visibleModelsRows.usage && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-show-usage">
                    Show Token Usage Badges
                  </label>
                  <div className="setting-desc">
                    Display input/output token telemetry on completed turns.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-show-usage"
                    checked={settings.showTokenUsage}
                    label="Show Token Usage Badges"
                    onChange={(v) => onUpdateSettings({ showTokenUsage: v })}
                  />
                </div>
              </div>
            )}
          </section>
        )}

        {showCategory("security") && anySecurity && (
          <section className="settings-section" aria-label="Agents and Security">
            {q && <h3 className="settings-search-group">Agents &amp; Security</h3>}

            {visibleSecurityRows.mode && (
              <div className="setting-block">
                <div className="setting-info">
                  <div className="setting-label">Tool Approval Policy Mode</div>
                  <div className="setting-desc">
                    Controls how the Gateway &amp; OS sandbox mediate tool execution.
                  </div>
                </div>
                <div className="mode-cards-grid">
                  {approvalModes.map((m) => {
                    const meta = APPROVAL_DESCRIPTIONS[m];
                    const selected = mode === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        className={`theme-card ${selected ? "is-active" : ""}`}
                        onClick={() => onModeChange(m)}
                      >
                        <div className="theme-card-title">
                          <span>{meta.title}</span>
                          {selected && <Check size={13} className="accent-icon" />}
                        </div>
                        <div className="theme-card-desc">{meta.detail}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {visibleSecurityRows.rewind && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-rewind-scope">
                    Default Rewind Scope
                  </label>
                  <div className="setting-desc">
                    Determines whether checkpoint rewind restores conversation, files, or both.
                  </div>
                </div>
                <div className="setting-control">
                  <select
                    id="set-rewind-scope"
                    className="select-input select-input-sm"
                    value={settings.defaultRewindScope}
                    onChange={(e) =>
                      onUpdateSettings({
                        defaultRewindScope: e.target.value as RewindScope,
                      })
                    }
                  >
                    <option value="both">both</option>
                    <option value="conversation">conversation</option>
                    <option value="workspace">workspace</option>
                  </select>
                </div>
              </div>
            )}

            {visibleSecurityRows.checkpoints && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-auto-cp">
                    Automatic ShadowGit Checkpoints
                  </label>
                  <div className="setting-desc">
                    Capture isolated workspace snapshots after every completed turn.
                  </div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-auto-cp"
                    checked={settings.autoCheckpoints}
                    label="Automatic ShadowGit Checkpoints"
                    onChange={(v) => onUpdateSettings({ autoCheckpoints: v })}
                  />
                </div>
              </div>
            )}
          </section>
        )}

        {showCategory("editor") && anyEditor && (
          <section className="settings-section" aria-label="Editor and Terminal">
            {q && <h3 className="settings-search-group">Editor &amp; Terminal</h3>}

            {visibleEditorRows.editorFont && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-editor-font">
                    Monaco Editor Font Size ({settings.editorFontSize}px)
                  </label>
                  <div className="setting-desc">Monospace font size inside code tabs.</div>
                </div>
                <div className="setting-control-inline">
                  <input
                    id="set-editor-font"
                    type="range"
                    min={11}
                    max={18}
                    step={1}
                    value={settings.editorFontSize}
                    onChange={(e) =>
                      onUpdateSettings({
                        editorFontSize: Number.parseInt(e.target.value, 10),
                      })
                    }
                  />
                  <span className="version-tag">{settings.editorFontSize}px</span>
                </div>
              </div>
            )}

            {visibleEditorRows.tabSize && (
              <div className="setting-row">
                <div className="setting-info">
                  <div className="setting-label">Editor Tab Width</div>
                  <div className="setting-desc">Spaces inserted per indentation level.</div>
                </div>
                <div className="segmented-control">
                  {([2, 4] as const).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`segmented-btn ${settings.editorTabSize === sz ? "is-active" : ""}`}
                      onClick={() => onUpdateSettings({ editorTabSize: sz })}
                    >
                      {sz} spaces
                    </button>
                  ))}
                </div>
              </div>
            )}

            {visibleEditorRows.wordWrap && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-word-wrap">
                    Editor Word Wrap
                  </label>
                  <div className="setting-desc">Wrap long lines in Monaco Editor.</div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-word-wrap"
                    checked={settings.editorWordWrap === "on"}
                    label="Editor Word Wrap"
                    onChange={(v) =>
                      onUpdateSettings({ editorWordWrap: v ? "on" : "off" })
                    }
                  />
                </div>
              </div>
            )}

            {visibleEditorRows.minimap && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-minimap">
                    Editor Minimap
                  </label>
                  <div className="setting-desc">Display overview minimap on right edge of code tabs.</div>
                </div>
                <div className="setting-control">
                  <SettingToggle
                    id="set-minimap"
                    checked={settings.editorMinimap}
                    label="Editor Minimap"
                    onChange={(v) => onUpdateSettings({ editorMinimap: v })}
                  />
                </div>
              </div>
            )}

            {visibleEditorRows.lineNumbers && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-line-numbers">
                    Line Numbers
                  </label>
                  <div className="setting-desc">Gutter numbering mode in Monaco Editor.</div>
                </div>
                <div className="setting-control">
                  <select
                    id="set-line-numbers"
                    className="select-input select-input-sm"
                    value={settings.editorLineNumbers}
                    onChange={(e) =>
                      onUpdateSettings({
                        editorLineNumbers: e.target.value as "on" | "relative" | "off",
                      })
                    }
                  >
                    <option value="on">on</option>
                    <option value="relative">relative</option>
                    <option value="off">off</option>
                  </select>
                </div>
              </div>
            )}

            {visibleEditorRows.termFont && (
              <div className="setting-row">
                <div className="setting-info">
                  <label className="setting-label" htmlFor="set-term-font">
                    PTY Terminal Font Size ({settings.terminalFontSize}px)
                  </label>
                  <div className="setting-desc">Font size for interactive `xterm.js` shells.</div>
                </div>
                <div className="setting-control-inline">
                  <input
                    id="set-term-font"
                    type="range"
                    min={11}
                    max={16}
                    step={1}
                    value={settings.terminalFontSize}
                    onChange={(e) =>
                      onUpdateSettings({
                        terminalFontSize: Number.parseInt(e.target.value, 10),
                      })
                    }
                  />
                  <span className="version-tag">{settings.terminalFontSize}px</span>
                </div>
              </div>
            )}

            {visibleEditorRows.cursorStyle && (
              <div className="setting-row">
                <div className="setting-info">
                  <div className="setting-label">Terminal Cursor Style &amp; Blink</div>
                  <div className="setting-desc">Customize interactive PTY cursor shape.</div>
                </div>
                <div className="setting-control-inline">
                  <div className="segmented-control">
                    {(["block", "bar", "underline"] as const).map((style) => (
                      <button
                        key={style}
                        type="button"
                        className={`segmented-btn ${settings.terminalCursorStyle === style ? "is-active" : ""}`}
                        onClick={() =>
                          onUpdateSettings({ terminalCursorStyle: style })
                        }
                      >
                        {style}
                      </button>
                    ))}
                  </div>
                  <SettingToggle
                    id="set-term-blink"
                    checked={settings.terminalCursorBlink}
                    label="Terminal Cursor Blink"
                    onChange={(v) =>
                      onUpdateSettings({ terminalCursorBlink: v })
                    }
                  />
                </div>
              </div>
            )}
          </section>
        )}

        {showCategory("daemon") && anyDaemon && (
          <section className="settings-section" aria-label="Daemon and Cloud Settings">
            {q && <h3 className="settings-search-group">Daemon &amp; Cloud</h3>}

            {visibleDaemonRows.connection && (
              <div className="setting-block">
                <div className="setting-row-top">
                  <div className="setting-info">
                    <div className="setting-label">Gateway Daemon Connection</div>
                    <div className="setting-desc">
                      Switch between the supervised local Bun sidecar or a remote Cloud Space URL.
                    </div>
                  </div>
                  <span className="version-tag">
                    {daemonManaged ? "Managed Local" : "Remote"}
                  </span>
                </div>

                <form
                  className="mini-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!urlInput.trim()) return;
                    onSwitchDaemonTarget(
                      urlInput.trim(),
                      tokenInput.trim() || undefined,
                    );
                  }}
                >
                  <label className="field-label" htmlFor="set-daemon-url">
                    Daemon / Cloud URL
                  </label>
                  <input
                    id="set-daemon-url"
                    className="text-input text-input-sm"
                    value={urlInput}
                    onChange={(e) => setUrlInput(e.target.value)}
                  />
                  <label className="field-label" htmlFor="set-daemon-token">
                    Bearer Token (optional)
                  </label>
                  <input
                    id="set-daemon-token"
                    type="password"
                    className="text-input text-input-sm"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder="Auto-injected for managed sidecar"
                  />
                  <div className="catalog-actions">
                    <button type="submit" className="btn btn-primary btn-sm">
                      Connect Target
                    </button>
                    {onRestartManagedDaemon && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={onRestartManagedDaemon}
                      >
                        <RotateCw size={12} />
                        <span>Restart Local Daemon</span>
                      </button>
                    )}
                  </div>
                </form>
              </div>
            )}
          </section>
        )}

        {showCategory("mcp") && anyMcp && (
          <section className="settings-section" aria-label="MCP and Extensions">
            {q && <h3 className="settings-search-group">MCP &amp; Extensions</h3>}

            {visibleMcpRows.servers && (
              <div className="setting-block">
                <div className="setting-row-top">
                  <div className="setting-info">
                    <div className="setting-label">
                      MCP Servers ({mcpServers.length}) &amp; Skills ({skills.length})
                    </div>
                    <div className="setting-desc">
                      Manage connected Model Context Protocol tools, plugins, and workspace skills.
                    </div>
                  </div>
                  {onOpenMarketplace && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={onOpenMarketplace}
                    >
                      <Store size={13} />
                      <span>Open Marketplace</span>
                    </button>
                  )}
                </div>

                <div className="catalog-card">
                  {mcpServers.length === 0 ? (
                    <p className="catalog-desc">
                      No external MCP servers attached to this runtime yet.
                    </p>
                  ) : (
                    mcpServers.map((srv) => (
                      <div key={srv.name} className="mcp-server-row">
                        <span>{srv.name}</span>
                        <span className="version-tag">{srv.tools.length} tools</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {showCategory("shortcuts") && visibleShortcuts.length > 0 && (
          <section className="settings-section" aria-label="Keyboard Shortcuts">
            {q && <h3 className="settings-search-group">Shortcuts</h3>}

            <div className="shortcuts-table">
              {visibleShortcuts.map((item) => (
                <div key={item.keys} className="shortcut-row">
                  <div className="shortcut-action">
                    <span>{item.action}</span>
                    <span className="version-tag">{item.scope}</span>
                  </div>
                  <kbd className="kbd-chip">{item.keys}</kbd>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </section>
  );
}
