import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/jetbrains-mono";
import "allotment/dist/style.css";
import "@xterm/xterm/css/xterm.css";
import "./styles/tokens.css";
import "./styles.css";
import { App } from "./App";
import {
  applyAppearanceSettings,
  loadWorkbenchSettings,
  resolveEffectiveThemeInput,
} from "./lib/settings-store";
import { watchSystemThemeChanges } from "./lib/theme-generator";

// Apply OKLCH theme tokens synchronously before first render to prevent FOUC
const initialSettings = loadWorkbenchSettings();
applyAppearanceSettings(initialSettings);
watchSystemThemeChanges(() => resolveEffectiveThemeInput(loadWorkbenchSettings()));

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
