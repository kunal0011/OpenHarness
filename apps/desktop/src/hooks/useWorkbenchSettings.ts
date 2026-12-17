import { useCallback, useEffect, useRef, useState } from "react";
import { getElectronDesktopBridge } from "../lib/desktop-bridge";
import {
  resolveKeybindings,
  type KeybindingCommandId,
  type KeybindingConflict,
} from "../lib/keybindings";
import {
  DEFAULT_WORKBENCH_SETTINGS,
  applyAppearanceSettings,
  loadWorkbenchSettings,
  saveWorkbenchSettings,
  type WorkbenchSettings,
} from "../lib/settings-store";
import type {
  DaemonLogRecord,
  ProviderSecretStatus,
  ResponsiveBreakpoint,
} from "../lib/types";

export function classifyBreakpoint(width: number): ResponsiveBreakpoint {
  if (width >= 1280) return "wide";
  if (width >= 960) return "medium";
  if (width >= 720) return "compact";
  return "narrow";
}

export interface UseWorkbenchSettingsOptions {
  onAutoCheckpointsChange?: (enabled: boolean) => void;
  onResetToast?: () => void;
}

export function useWorkbenchSettings(options: UseWorkbenchSettingsOptions = {}) {
  const [settings, setSettings] = useState<WorkbenchSettings>(() => {
    const loaded = loadWorkbenchSettings();
    applyAppearanceSettings(loaded);
    return loaded;
  });
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  const [isMac, setIsMac] = useState(true);
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const breakpoint = classifyBreakpoint(windowWidth);

  const [globalShortcut, setGlobalShortcut] = useState(
    "CommandOrControl+Shift+H",
  );
  const [providerSecrets, setProviderSecrets] = useState<ProviderSecretStatus[]>(
    [
      { envVar: "ANTHROPIC_API_KEY", label: "Anthropic Claude", configured: false },
      { envVar: "OPENAI_API_KEY", label: "OpenAI", configured: false },
      {
        envVar: "GOOGLE_GENERATIVE_AI_API_KEY",
        label: "Google Gemini",
        configured: false,
      },
    ],
  );
  const [keychainAvailable, setKeychainAvailable] = useState(false);
  const [daemonLogs, setDaemonLogs] = useState<DaemonLogRecord[]>([]);
  const [resolvedKb, setResolvedKb] = useState(() => resolveKeybindings());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    let mounted = true;
    const bridge = getElectronDesktopBridge();

    void bridge?.getWindowInfo?.().then((info) => {
      if (mounted && info?.platform) {
        setIsMac(info.platform === "darwin");
      }
    });

    void bridge?.readKeybindings?.().then((raw) => {
      if (mounted && raw) {
        setResolvedKb(resolveKeybindings(raw));
      }
    });

    void bridge?.listProviderSecrets?.().then((res) => {
      if (mounted && res) {
        setKeychainAvailable(res.available);
        setProviderSecrets(res.secrets);
      }
    });

    void bridge?.getGlobalShortcut?.().then((sc) => {
      if (mounted && sc) setGlobalShortcut(sc);
    });

    void bridge?.getDaemonLogs?.().then((logs) => {
      if (mounted && Array.isArray(logs)) setDaemonLogs(logs);
    });

    const unsubLog = bridge?.onDaemonLog?.((entry) => {
      setDaemonLogs((prev) => [...prev.slice(-240), entry]);
    });

    return () => {
      mounted = false;
      unsubLog?.();
    };
  }, []);

  const updateSettings = useCallback(
    (patch: Partial<WorkbenchSettings>) => {
      setSettings((prev) => {
        const next = { ...prev, ...patch };
        saveWorkbenchSettings(next);
        applyAppearanceSettings(next);
        const bridge = getElectronDesktopBridge();
        if (patch.appearance || patch.theme) {
          const themeSource =
            next.appearance === "system"
              ? "system"
              : next.appearance === "light" || next.theme === "daylight"
                ? "light"
                : "dark";
          void bridge?.setNativeTheme?.(themeSource);
        }
        if (patch.autoCheckpoints !== undefined) {
          options.onAutoCheckpointsChange?.(next.autoCheckpoints);
        }
        return next;
      });
    },
    [options.onAutoCheckpointsChange],
  );

  const resetSettings = useCallback(() => {
    saveWorkbenchSettings(DEFAULT_WORKBENCH_SETTINGS);
    applyAppearanceSettings(DEFAULT_WORKBENCH_SETTINGS);
    setSettings(DEFAULT_WORKBENCH_SETTINGS);
    options.onResetToast?.();
  }, [options.onResetToast]);

  return {
    settings,
    settingsRef,
    updateSettings,
    resetSettings,
    isMac,
    setIsMac,
    windowWidth,
    breakpoint,
    globalShortcut,
    setGlobalShortcut,
    providerSecrets,
    setProviderSecrets,
    keychainAvailable,
    daemonLogs,
    keybindings: resolvedKb.bindings as Record<KeybindingCommandId, string>,
    keybindingConflicts: resolvedKb.conflicts as readonly KeybindingConflict[],
    invalidKeybindings: resolvedKb.invalidEntries,
  };
}
