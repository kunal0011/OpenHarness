import type {
  CanvasEntrypoint,
  CanvasKind,
  CanvasTurnItem,
  ToolContext,
} from "@harness/core";
import { z } from "zod";
import { defineTool } from "../tool";

export const renderCanvasInputSchema = z.object({
  title: z.string().min(1).max(200),
  html: z.string().min(1).max(256 * 1024),
  kind: z.enum(["mcp_app", "sidecar", "generative_ui"]).optional(),
  entrypoint: z.enum(["inline", "aux_pane", "global"]).optional(),
  canvasId: z.string().min(1).max(120).optional(),
  resourceUri: z.string().min(1).max(500).optional(),
  serverName: z.string().min(1).max(120).optional(),
  metadata: z.record(z.unknown()).optional(),
});

export interface RenderCanvasOutput {
  rendered: true;
  canvasId: string;
  title: string;
  kind: CanvasKind;
  entrypoint: CanvasEntrypoint;
  resourceUri: string;
  bytes: number;
  itemId?: string;
  ordinal?: number;
}

export interface CreateRenderCanvasToolOptions {
  allocOrdinal?: (turnId: string) => number;
  onCanvasRendered?: (
    item: CanvasTurnItem,
    context: ToolContext,
  ) => Promise<void> | void;
}

const MAX_TURN_ORDINAL_TRACKED = 500;

/**
 * Renders an interactive CSP-sandboxed HTML/SVG widget inline inside the
 * active turn by emitting both a Turn Items v2 `canvas` item (with allocated
 * monotonic ordinal and persistence hook) and a legacy `canvas.render` event.
 */
export function createRenderCanvasTool(options?: CreateRenderCanvasToolOptions) {
  const fallbackTurnOrdinals = new Map<string, number>();

  const nextFallbackOrdinal = (turnId: string): number => {
    const current = fallbackTurnOrdinals.get(turnId) ?? 0;
    fallbackTurnOrdinals.delete(turnId);
    fallbackTurnOrdinals.set(turnId, current + 1);
    while (fallbackTurnOrdinals.size > MAX_TURN_ORDINAL_TRACKED) {
      const oldest = fallbackTurnOrdinals.keys().next().value;
      if (oldest === undefined) break;
      fallbackTurnOrdinals.delete(oldest);
    }
    return current;
  };

  return defineTool({
    name: "render_canvas",
    description:
      "Render an interactive HTML/SVG diagram, chart, or widget inline inside the conversation turn (sandboxed via strict CSP).",
    inputSchema: renderCanvasInputSchema,
    toolKind: "canvas",
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<RenderCanvasOutput> {
      const now = Date.now();
      const canvasId = input.canvasId ?? `canvas_${crypto.randomUUID().slice(0, 12)}`;
      const canvasKind: CanvasKind = input.kind ?? "generative_ui";
      const entrypoint: CanvasEntrypoint = input.entrypoint ?? "inline";
      const resourceUri = input.resourceUri ?? `harness://canvas/${canvasId}`;

      const ctxExtras = context as ToolContext & {
        allocOrdinal?: () => number;
        stepIndex?: number;
        onItemCompleted?: (item: CanvasTurnItem) => Promise<void> | void;
      };

      const ordinal =
        ctxExtras.allocOrdinal?.() ??
        options?.allocOrdinal?.(context.turnId) ??
        nextFallbackOrdinal(context.turnId);
      const stepIndex = ctxExtras.stepIndex ?? 0;

      const itemId = `item_canvas_${canvasId}`;
      const canvasItem: CanvasTurnItem = {
        id: itemId,
        turnId: context.turnId,
        ordinal,
        stepIndex,
        kind: "canvas",
        canvasId,
        canvasKind,
        entrypoint,
        title: input.title,
        resourceUri,
        ...(input.serverName ? { serverName: input.serverName } : {}),
        html: input.html,
        ...(input.metadata ? { metadata: input.metadata } : {}),
        status: "completed",
        startedAt: now,
        endedAt: now,
        ...(context.parentItemId ? { parentItemId: context.parentItemId } : {}),
      };

      if (options?.onCanvasRendered) {
        await options.onCanvasRendered(canvasItem, context);
      }
      if (ctxExtras.onItemCompleted) {
        await ctxExtras.onItemCompleted(canvasItem);
      }

      context.emit?.({
        type: "item.completed",
        sessionId: context.sessionId,
        turnId: context.turnId,
        itemId,
        ...(context.parentItemId ? { parentItemId: context.parentItemId } : {}),
        item: canvasItem,
        timestamp: now,
      });

      context.emit?.({
        type: "canvas.render",
        sessionId: context.sessionId,
        canvasId,
        kind: canvasKind,
        entrypoint,
        title: input.title,
        resourceUri,
        ...(input.serverName ? { serverName: input.serverName } : {}),
        html: input.html,
        ...(input.metadata ? { metadata: input.metadata } : {}),
        timestamp: now,
      });

      return {
        rendered: true,
        canvasId,
        title: input.title,
        kind: canvasKind,
        entrypoint,
        resourceUri,
        bytes: Buffer.byteLength(input.html, "utf8"),
        itemId,
        ordinal,
      };
    },
  });
}
