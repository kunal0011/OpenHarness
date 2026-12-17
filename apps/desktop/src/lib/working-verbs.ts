import type { TurnItem } from "./types";

export type WorkingActionKind =
  | "thinking"
  | "read"
  | "edit"
  | "exec"
  | "subagent"
  | "general";

export const WORKING_VERBS_BY_ACTION: Record<
  WorkingActionKind,
  readonly string[]
> = {
  thinking: [
    "Pondering",
    "Cogitating",
    "Ruminating",
    "Contemplating",
    "Deliberating",
    "Synthesizing",
    "Reasoning",
    "Musing",
    "Hypothesizing",
    "Deducing",
    "Untangling",
    "Reflecting",
    "Evaluating",
    "Analyzing",
    "Plotting",
    "Calculating",
    "Brainstorming",
    "Formulating",
    "Theorizing",
    "Connecting",
    "Abstracting",
    "Discerning",
    "Weighing",
    "Envisioning",
    "Mapping",
    "Deconstructing",
    "Inferring",
    "Structuring",
  ],
  read: [
    "Foraging",
    "Spelunking",
    "Sleuthing",
    "Scouting",
    "Scanning",
    "Skimming",
    "Perusing",
    "Inspecting",
    "Indexing",
    "Tracing",
    "Sifting",
    "Combing",
    "Digging",
    "Unpacking",
    "Exploring",
    "Probing",
    "Reading",
    "Searching",
    "Auditing",
    "Cataloging",
    "Examining",
    "Investigating",
    "Observing",
    "Surveying",
    "Prying",
    "Retrieving",
    "Gathering",
    "Harvesting",
  ],
  edit: [
    "Crafting",
    "Sculpting",
    "Forging",
    "Weaving",
    "Polishing",
    "Refining",
    "Refactoring",
    "Stitching",
    "Molding",
    "Sketching",
    "Drafting",
    "Wiring",
    "Tailoring",
    "Carving",
    "Assembling",
    "Composing",
    "Tinkering",
    "Tuning",
    "Polishing",
    "Honing",
    "Shaping",
    "Patching",
    "Rewriting",
    "Constructing",
    "Architecting",
    "Polishing",
    "Formatting",
    "Beautifying",
  ],
  exec: [
    "Cooking",
    "Simmering",
    "Brewing",
    "Stewing",
    "Roasting",
    "Sizzling",
    "Baking",
    "Fermenting",
    "Percolating",
    "Distilling",
    "Crunching",
    "Compiling",
    "Testing",
    "Firing",
    "Igniting",
    "Running",
    "Benchmarking",
    "Verifying",
    "Validating",
    "Booting",
    "Churning",
    "Executing",
    "Crystallizing",
    "Transforming",
    "Processing",
    "Spinning",
    "Catering",
    "Plating",
  ],
  subagent: [
    "Orchestrating",
    "Delegating",
    "Marshaling",
    "Coordinating",
    "Dispatching",
    "Rallying",
    "Mobilizing",
    "Choreographing",
    "Conducting",
    "Syncing",
    "Fanning out",
    "Directing",
    "Assigning",
    "Harmonizing",
    "Supervising",
    "Shepherding",
    "Networking",
    "Converging",
    "Consolidating",
    "Aggregating",
    "Routing",
    "Scheduling",
  ],
  general: [
    "Cooking",
    "Brewing",
    "Vibing",
    "Conjuring",
    "Transmuting",
    "Alchemizing",
    "Marinating",
    "Simmering",
    "Steeping",
    "Whisking",
    "Kneading",
    "Sauteing",
    "Caramelizing",
    "Flambéing",
    "Toasting",
    "Grinding",
    "Tempering",
    "Infusing",
    "Blending",
    "Fold-mixing",
    "Illuminating",
    "Calibrating",
    "Focusing",
    "Manifesting",
    "Generating",
    "Streaming",
    "Working",
    "Finishing",
  ],
};

export const ALL_WORKING_VERBS: readonly string[] = Array.from(
  new Set(Object.values(WORKING_VERBS_BY_ACTION).flat()),
);

/**
 * Infers the current agent action category from the latest in-progress turn items.
 */
export function inferWorkingActionKind(
  items: readonly TurnItem[],
): WorkingActionKind {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (
      item.kind === "subagent" &&
      (item.status === "in_progress" || item.status === "pending")
    ) {
      return "subagent";
    }
    if (
      item.kind === "tool_call" &&
      (item.status === "in_progress" ||
        item.status === "pending" ||
        item.status === "awaiting_approval")
    ) {
      if (item.toolName === "spawn_subagent") return "subagent";
      if (item.toolKind === "read" || item.toolKind === "search") return "read";
      if (item.toolKind === "edit") return "edit";
      if (item.toolKind === "exec") return "exec";
      return "general";
    }
    if (item.kind === "reasoning" && item.status === "in_progress") {
      return "thinking";
    }
  }
  return "general";
}

/**
 * Picks an action-appropriate working verb that rotates smoothly over time while
 * remaining deterministic per (turnId, stepIndex, tickBucket).
 */
export function pickWorkingVerb(
  items: readonly TurnItem[],
  turnId: string,
  elapsedMs: number,
): string {
  const kind = inferWorkingActionKind(items);
  const pool = WORKING_VERBS_BY_ACTION[kind];
  let hash = 0;
  for (let i = 0; i < turnId.length; i += 1) {
    hash = (hash * 31 + turnId.charCodeAt(i)) >>> 0;
  }
  const tick = Math.floor(Math.max(0, elapsedMs) / 4000);
  const idx = (hash + items.length * 7 + tick) % pool.length;
  return pool[idx] ?? "Cooking";
}
