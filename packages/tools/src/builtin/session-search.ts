import type { MaybePromise, ToolContext } from "@harness/core";
import { z } from "zod";
import { defineTool } from "../tool";

export const sessionSearchInputSchema = z.object({
  query: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export interface SessionSearchHitLike {
  sessionId: string;
  entryId: string;
  role: string;
  snippet: string;
  createdAt: number;
  rank?: number;
}

/** Structural interface matching `SqliteStore.searchMessages` and `StorageAdapter.sessionSearch`. */
export interface SessionSearchStoreLike {
  searchMessages(
    query: string,
    options?: { sessionId?: string; limit?: number },
  ): MaybePromise<SessionSearchHitLike[]>;
}

export interface CreateSessionSearchToolOptions {
  store?: SessionSearchStoreLike;
  /** Optional authorization predicate for cross-session search within the same space. */
  canAccessSession?: (
    targetSessionId: string,
    context: ToolContext,
  ) => MaybePromise<boolean>;
}

export interface SessionSearchToolOutput {
  query: string;
  hits: SessionSearchHitLike[];
  total: number;
  note?: string;
}

/**
 * Read-only full-text search tool across past session transcripts backed by
 * SQLite FTS5 (`messages_fts`) or `StorageAdapter.sessionSearch`, strictly scoped
 * to `context.sessionId` (or explicitly authorized same-space sessions).
 */
export function createSessionSearchTool(
  storeOrOptions?: SessionSearchStoreLike | CreateSessionSearchToolOptions,
) {
  const store =
    storeOrOptions && "searchMessages" in storeOrOptions
      ? storeOrOptions
      : storeOrOptions?.store;
  const canAccessSession =
    storeOrOptions && !("searchMessages" in storeOrOptions)
      ? storeOrOptions.canAccessSession
      : undefined;

  return defineTool({
    name: "session_search",
    description:
      "Search across past session transcripts and conversation history using full-text search (FTS5).",
    inputSchema: sessionSearchInputSchema,
    toolKind: "search",
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "allow",
    async execute(input, context): Promise<SessionSearchToolOutput> {
      const requestedSessionId = input.sessionId?.trim();
      const authorizedSet = (
        context as ToolContext & { authorizedSessionIds?: ReadonlySet<string> }
      ).authorizedSessionIds;

      const isAuthorizedSession = async (targetSessionId: string): Promise<boolean> => {
        if (targetSessionId === context.sessionId) {
          return true;
        }
        if (authorizedSet?.has(targetSessionId)) {
          return true;
        }
        if (canAccessSession) {
          return Boolean(await canAccessSession(targetSessionId, context));
        }
        return false;
      };

      const targetSessionId = requestedSessionId || context.sessionId;
      if (!(await isAuthorizedSession(targetSessionId))) {
        throw new Error(
          `Access denied: session "${context.sessionId}" cannot search session "${targetSessionId}"`,
        );
      }

      if (!store) {
        return {
          query: input.query,
          hits: [],
          total: 0,
          note: "Session search index is not configured in this runtime.",
        };
      }

      const rawHits = await store.searchMessages(input.query, {
        sessionId: targetSessionId,
        limit: input.limit ?? 10,
      });

      const hits: SessionSearchHitLike[] = [];
      for (const hit of rawHits) {
        if (
          hit.sessionId === targetSessionId ||
          (await isAuthorizedSession(hit.sessionId))
        ) {
          hits.push(hit);
        }
      }

      return {
        query: input.query,
        hits,
        total: hits.length,
      };
    },
  });
}
