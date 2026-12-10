import { z } from "zod";
import { defineTool, type AnyTool, type ToolRegistry } from "../tool";

const DEFAULT_SEARCH_LIMIT = 10;

export const toolSearchInputSchema = z.object({
  query: z.string().optional(),
  names: z.array(z.string().min(1)).optional(),
  activate: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export interface JsonSchemaSummary {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchemaSummary>;
  required?: string[];
  items?: JsonSchemaSummary;
  enum?: unknown[];
  additionalProperties?: JsonSchemaSummary;
}

export interface ToolSearchMatch {
  name: string;
  description: string;
  deferred: boolean;
  activated: boolean;
  isReadOnly: boolean;
  isConcurrencySafe: boolean;
  parameters: JsonSchemaSummary;
}

export interface ToolSearchOutput {
  sessionId: string;
  matched: ToolSearchMatch[];
  activatedNames: string[];
}

function unwrapOptional(schema: z.ZodTypeAny): {
  inner: z.ZodTypeAny;
  optional: boolean;
} {
  let current: z.ZodTypeAny = schema;
  let optional = false;

  while (true) {
    if (current instanceof z.ZodOptional) {
      optional = true;
      current = current.unwrap();
      continue;
    }
    if (current instanceof z.ZodDefault) {
      optional = true;
      current = current.removeDefault();
      continue;
    }
    if (current instanceof z.ZodNullable) {
      current = current.unwrap();
      continue;
    }
    if (current instanceof z.ZodEffects) {
      current = current.innerType();
      continue;
    }
    break;
  }

  return { inner: current, optional };
}

export function describeZodSchema(schema: z.ZodTypeAny): JsonSchemaSummary {
  const { inner } = unwrapOptional(schema);
  const description = schema.description ?? inner.description;

  if (inner instanceof z.ZodObject) {
    const shape = inner.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, JsonSchemaSummary> = {};
    const required: string[] = [];

    for (const [key, fieldSchema] of Object.entries(shape)) {
      const unwrapped = unwrapOptional(fieldSchema);
      properties[key] = describeZodSchema(fieldSchema);
      if (!unwrapped.optional) {
        required.push(key);
      }
    }

    return {
      type: "object",
      ...(description ? { description } : {}),
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  if (inner instanceof z.ZodArray) {
    return {
      type: "array",
      ...(description ? { description } : {}),
      items: describeZodSchema(inner.element),
    };
  }

  if (inner instanceof z.ZodString) {
    return {
      type: "string",
      ...(description ? { description } : {}),
    };
  }

  if (inner instanceof z.ZodNumber) {
    return {
      type: "number",
      ...(description ? { description } : {}),
    };
  }

  if (inner instanceof z.ZodBoolean) {
    return {
      type: "boolean",
      ...(description ? { description } : {}),
    };
  }

  if (inner instanceof z.ZodEnum) {
    return {
      type: "string",
      enum: [...inner.options],
      ...(description ? { description } : {}),
    };
  }

  if (inner instanceof z.ZodLiteral) {
    return {
      type: typeof inner.value,
      enum: [inner.value],
      ...(description ? { description } : {}),
    };
  }

  if (inner instanceof z.ZodRecord) {
    return {
      type: "object",
      additionalProperties: describeZodSchema(inner.valueSchema),
      ...(description ? { description } : {}),
    };
  }

  return {
    type: "unknown",
    ...(description ? { description } : {}),
  };
}

function scoreTool(tool: AnyTool, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return tool.deferred ? 2 : 1;
  }
  const nameLower = tool.name.toLowerCase();
  const descLower = tool.description.toLowerCase();

  if (nameLower === needle) return 100;
  if (nameLower.includes(needle)) return 50;

  const tokens = needle.split(/\s+/).filter(Boolean);
  let score = 0;
  for (const token of tokens) {
    if (nameLower.includes(token)) score += 20;
    if (descLower.includes(token)) score += 10;
  }
  return score;
}

export function createToolSearchTool(registry: ToolRegistry) {
  return defineTool({
    name: "ToolSearch",
    description:
      "Search registered deferred tools by name or natural-language query and activate their schemas for the current session.",
    inputSchema: toolSearchInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<ToolSearchOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("ToolSearch aborted");
      }

      const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
      const shouldActivate = input.activate ?? true;
      const allTools = registry.list({ includeDeferred: true });

      let selected: AnyTool[];
      if (input.names && input.names.length > 0) {
        const wanted = new Set(input.names);
        selected = allTools.filter((tool) => wanted.has(tool.name));
      } else {
        const query = input.query ?? "";
        selected = allTools
          .map((tool) => ({ tool, score: scoreTool(tool, query) }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            // Prefer deferred tools first when query is empty
            if (a.tool.deferred !== b.tool.deferred) {
              return a.tool.deferred ? -1 : 1;
            }
            return a.tool.name.localeCompare(b.tool.name);
          })
          .map((entry) => entry.tool);
      }

      const capped = selected.slice(0, limit);
      const activatedNames = shouldActivate
        ? registry.activate(
            capped.map((t) => t.name),
            context.sessionId,
          )
        : [];

      const matched: ToolSearchMatch[] = capped.map((tool) => ({
        name: tool.name,
        description: tool.description,
        deferred: tool.deferred,
        activated: registry.isActivated(tool.name, context.sessionId),
        isReadOnly: tool.isReadOnly,
        isConcurrencySafe: tool.isConcurrencySafe,
        parameters: describeZodSchema(tool.inputSchema),
      }));

      return {
        sessionId: context.sessionId,
        matched,
        activatedNames,
      };
    },
  });
}
