/**
 * Customizable Keyboard Shortcut Registry for Braid Desktop (E10-S04).
 *
 * Loads defaults (Cmd/Ctrl+K, Cmd/Ctrl+N, Cmd/Ctrl+B, Cmd/Ctrl+Alt+B,
 * Cmd/Ctrl+J, Cmd/Ctrl+Shift+R, Cmd/Ctrl+Shift+Enter, Cmd/Ctrl+,, Shift+Tab,
 * Escape), merges user overrides from `~/.harness/keybindings.json`, detects
 * chord conflicts cleanly, and formats badges for `CommandPalette` / tooltips.
 */

export type KeybindingCommandId =
  | "command_palette"
  | "new_thread"
  | "toggle_sidebar"
  | "toggle_inspector"
  | "toggle_terminal"
  | "focus_review"
  | "open_review"
  | "open_settings"
  | "cycle_access_mode"
  | "stop_turn"
  | "move_to_background"
  | "prev_turn"
  | "next_turn";

export interface KeybindingDefinition {
  id: KeybindingCommandId;
  label: string;
  chord: string;
  description: string;
}

export interface KeybindingConflict {
  chord: string;
  commands: KeybindingCommandId[];
}

export interface ResolvedKeybindings {
  bindings: Record<KeybindingCommandId, string>;
  conflicts: KeybindingConflict[];
  invalidEntries: Array<{ command: string; chord: string; reason: string }>;
}

export const DEFAULT_KEYBINDINGS: Record<KeybindingCommandId, KeybindingDefinition> = {
  command_palette: {
    id: "command_palette",
    label: "Command Palette",
    chord: "Mod+K",
    description: "Search threads, files, commands, views, and settings",
  },
  new_thread: {
    id: "new_thread",
    label: "New Thread",
    chord: "Mod+N",
    description: "Start a new conversation thread",
  },
  toggle_sidebar: {
    id: "toggle_sidebar",
    label: "Toggle Sidebar",
    chord: "Mod+B",
    description: "Show or hide the left sidebar",
  },
  toggle_inspector: {
    id: "toggle_inspector",
    label: "Toggle Inspector",
    chord: "Mod+Alt+B",
    description: "Show or hide the right inspector panel",
  },
  toggle_terminal: {
    id: "toggle_terminal",
    label: "Toggle Terminal",
    chord: "Mod+J",
    description: "Show or hide the bottom terminal dock",
  },
  open_review: {
    id: "open_review",
    label: "Review Changes",
    chord: "Mod+Shift+R",
    description: "Open the inspector Changes tab",
  },
  focus_review: {
    id: "focus_review",
    label: "Focus Review",
    chord: "Mod+Shift+Enter",
    description: "Collapse sidebar and expand diff review pane",
  },
  open_settings: {
    id: "open_settings",
    label: "Settings",
    chord: "Mod+,",
    description: "Open OpenHarness Settings",
  },
  cycle_access_mode: {
    id: "cycle_access_mode",
    label: "Cycle Access Mode",
    chord: "Shift+Tab",
    description: "Cycle between Ask first, Auto-edit, and Full access",
  },
  stop_turn: {
    id: "stop_turn",
    label: "Stop Turn",
    chord: "Mod+.",
    description: "Interrupt the currently running agent turn",
  },
  move_to_background: {
    id: "move_to_background",
    label: "Move Command to Background",
    chord: "Ctrl+B",
    description: "Background the active shell command",
  },
  prev_turn: {
    id: "prev_turn",
    label: "Previous Turn",
    chord: "Mod+ArrowUp",
    description: "Jump to the previous turn in transcript",
  },
  next_turn: {
    id: "next_turn",
    label: "Next Turn",
    chord: "Mod+ArrowDown",
    description: "Jump to the next turn in transcript",
  },
};

const VALID_MODIFIERS = new Set(["mod", "ctrl", "alt", "shift", "meta"]);
const COMMAND_ID_SET = new Set<string>(Object.keys(DEFAULT_KEYBINDINGS));

export function normalizeChord(raw: string): string | null {
  const parts = raw
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1]!;
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase());
  for (const mod of mods) {
    if (!VALID_MODIFIERS.has(mod)) {
      return null;
    }
  }
  const orderedMods = ["mod", "ctrl", "alt", "shift", "meta"].filter((m) =>
    mods.includes(m),
  );
  const formattedMods = orderedMods.map(
    (m) => m.charAt(0).toUpperCase() + m.slice(1),
  );
  const normalizedKey =
    key.length === 1 ? key.toUpperCase() : key;
  return [...formattedMods, normalizedKey].join("+");
}

export function resolveKeybindings(
  rawOverrides?: Record<string, unknown> | null,
): ResolvedKeybindings {
  const bindings = {} as Record<KeybindingCommandId, string>;
  for (const def of Object.values(DEFAULT_KEYBINDINGS)) {
    bindings[def.id] = def.chord;
  }

  const invalidEntries: Array<{ command: string; chord: string; reason: string }> = [];

  if (rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)) {
    for (const [cmd, rawChord] of Object.entries(rawOverrides)) {
      if (!COMMAND_ID_SET.has(cmd)) {
        invalidEntries.push({
          command: cmd,
          chord: String(rawChord ?? ""),
          reason: "Unknown command id",
        });
        continue;
      }
      if (typeof rawChord !== "string" || !rawChord.trim()) {
        invalidEntries.push({
          command: cmd,
          chord: String(rawChord ?? ""),
          reason: "Chord must be a non-empty string",
        });
        continue;
      }
      const normalized = normalizeChord(rawChord);
      if (!normalized) {
        invalidEntries.push({
          command: cmd,
          chord: rawChord,
          reason: "Invalid modifier or key syntax",
        });
        continue;
      }
      bindings[cmd as KeybindingCommandId] = normalized;
    }
  }

  const byChord = new Map<string, KeybindingCommandId[]>();
  for (const [cmd, chord] of Object.entries(bindings) as Array<
    [KeybindingCommandId, string]
  >) {
    const key = chord.toLowerCase();
    const list = byChord.get(key) ?? [];
    list.push(cmd);
    byChord.set(key, list);
  }

  const conflicts: KeybindingConflict[] = [];
  for (const [, cmds] of byChord.entries()) {
    if (cmds.length > 1) {
      conflicts.push({
        chord: bindings[cmds[0]!]!,
        commands: cmds,
      });
    }
  }

  return { bindings, conflicts, invalidEntries };
}

export function matchesKeybinding(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  chord: string,
  isMac = true,
): boolean {
  const normalized = normalizeChord(chord);
  if (!normalized) return false;
  const parts = normalized.split("+");
  const targetKey = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1).map((m) => m.toLowerCase()));

  const wantMod = mods.has("mod");
  const wantMeta = mods.has("meta") || (wantMod && isMac);
  const wantCtrl = mods.has("ctrl") || (wantMod && !isMac);
  const wantAlt = mods.has("alt");
  const wantShift = mods.has("shift");

  if (Boolean(event.metaKey) !== wantMeta) return false;
  if (Boolean(event.ctrlKey) !== wantCtrl) return false;
  if (Boolean(event.altKey) !== wantAlt) return false;
  if (Boolean(event.shiftKey) !== wantShift) return false;

  const pressed =
    event.key.length === 1 ? event.key.toUpperCase() : event.key;
  return pressed.toLowerCase() === targetKey.toLowerCase();
}

export function formatShortcutHint(chord: string, isMac = true): string {
  const normalized = normalizeChord(chord) ?? chord;
  const parts = normalized.split("+");
  if (!isMac) {
    return parts
      .map((p) => (p === "Mod" ? "Ctrl" : p === "Enter" ? "↵" : p))
      .join("+");
  }
  return parts
    .map((p) => {
      switch (p) {
        case "Mod":
        case "Meta":
          return "⌘";
        case "Ctrl":
          return "⌃";
        case "Alt":
          return "⌥";
        case "Shift":
          return "⇧";
        case "Enter":
          return "↵";
        case "ArrowUp":
          return "↑";
        case "ArrowDown":
          return "↓";
        case "Tab":
          return "⇥";
        default:
          return p;
      }
    })
    .join("");
}
