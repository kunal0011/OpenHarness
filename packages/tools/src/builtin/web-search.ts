import { z } from "zod";
import { defineTool } from "../tool";

export const webSearchInputSchema = z.object({
  query: z.string().min(1),
  maxResults: z.number().int().min(1).max(20).optional(),
});

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchProvider {
  search(
    query: string,
    options: { maxResults: number; abortSignal: AbortSignal },
  ): Promise<WebSearchResultItem[]>;
}

export interface WebSearchToolOutput {
  query: string;
  results: WebSearchResultItem[];
  count: number;
}

interface DuckDuckGoTopic {
  Text?: string;
  FirstURL?: string;
  Topics?: DuckDuckGoTopic[];
}

interface DuckDuckGoResponse {
  AbstractText?: string;
  AbstractURL?: string;
  Heading?: string;
  RelatedTopics?: DuckDuckGoTopic[];
}

function collectTopics(
  topics: DuckDuckGoTopic[] | undefined,
  out: WebSearchResultItem[],
  maxResults: number,
): void {
  if (!topics) {
    return;
  }
  for (const topic of topics) {
    if (out.length >= maxResults) {
      return;
    }
    if (Array.isArray(topic.Topics)) {
      collectTopics(topic.Topics, out, maxResults);
      continue;
    }
    if (topic.FirstURL && topic.Text) {
      out.push({
        title: topic.Text.split(" - ")[0] ?? topic.Text,
        url: topic.FirstURL,
        snippet: topic.Text,
      });
    }
  }
}

export function createDefaultWebSearchProvider(
  fetchFn: typeof fetch = globalThis.fetch,
): WebSearchProvider {
  return {
    async search(query, { maxResults, abortSignal }) {
      const endpoint = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
      const response = await fetchFn(endpoint, { signal: abortSignal });
      if (!response.ok) {
        throw new Error(
          `web_search request failed with status ${response.status}`,
        );
      }
      const data = (await response.json()) as DuckDuckGoResponse;
      const results: WebSearchResultItem[] = [];

      if (data.AbstractURL && data.AbstractText) {
        results.push({
          title: data.Heading || query,
          url: data.AbstractURL,
          snippet: data.AbstractText,
        });
      }
      collectTopics(data.RelatedTopics, results, maxResults);
      return results.slice(0, maxResults);
    },
  };
}

export interface CreateWebSearchToolOptions {
  provider?: WebSearchProvider;
  fetchFn?: typeof fetch;
}

export function createWebSearchTool(options?: CreateWebSearchToolOptions) {
  const provider =
    options?.provider ?? createDefaultWebSearchProvider(options?.fetchFn);

  return defineTool({
    name: "web_search",
    description:
      "Search the web for documentation, references, or current information using the configured search provider.",
    inputSchema: webSearchInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "ask",
    async execute(input, context): Promise<WebSearchToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("web_search aborted");
      }
      const maxResults = input.maxResults ?? 5;
      const results = await provider.search(input.query, {
        maxResults,
        abortSignal: context.abortSignal,
      });
      return {
        query: input.query,
        results: results.slice(0, maxResults),
        count: Math.min(results.length, maxResults),
      };
    },
  });
}
