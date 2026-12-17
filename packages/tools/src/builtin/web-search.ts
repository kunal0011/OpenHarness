import { lookup as dnsLookup } from "node:dns/promises";
import { isBlockedIpOrHost } from "@harness/sandbox";
import { z } from "zod";
import { defineTool } from "../tool";

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_SEARCH_REDIRECTS = 5;

export interface SafeWebFetchOptions {
  fetchFn?: typeof fetch;
  lookupFn?: DnsLookupFn;
}

/**
 * Validates an outbound web-search endpoint URL against SSRF / private IP /
 * cloud metadata targets (including DNS pre-resolution checks when `lookupFn`
 * or live fetch is used).
 */
export async function assertSafeSearchUrl(
  rawUrl: string,
  options?: { lookupFn?: DnsLookupFn; enforceDnsLookup?: boolean },
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid search URL "${rawUrl}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported search URL protocol "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Search URL must not contain embedded credentials");
  }

  const hostCheck = isBlockedIpOrHost(parsed.hostname);
  if (hostCheck.blocked) {
    throw new Error(
      `SSRF blocked search endpoint "${parsed.hostname}": ${hostCheck.reason ?? "private/blocked host"}`,
    );
  }

  if (options?.lookupFn || options?.enforceDnsLookup) {
    const lookup =
      options.lookupFn ?? ((host, opts) => dnsLookup(host, opts));
    const records = await lookup(parsed.hostname, { all: true });
    if (!records || records.length === 0) {
      throw new Error(`DNS resolution failed for "${parsed.hostname}"`);
    }
    for (const rec of records) {
      const ipCheck = isBlockedIpOrHost(rec.address);
      if (ipCheck.blocked) {
        throw new Error(
          `SSRF blocked resolved IP "${rec.address}" for "${parsed.hostname}": ${ipCheck.reason ?? "private/blocked IP"}`,
        );
      }
    }
  }

  return parsed;
}

function isSafeResultUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    return !isBlockedIpOrHost(parsed.hostname).blocked;
  } catch {
    return false;
  }
}

async function safeSearchFetch(
  rawUrl: string,
  init: RequestInit,
  options?: SafeWebFetchOptions,
): Promise<Response> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const enforceDnsLookup = options?.fetchFn === undefined;
  let currentUrl = (
    await assertSafeSearchUrl(rawUrl, {
      lookupFn: options?.lookupFn,
      enforceDnsLookup,
    })
  ).toString();

  for (let hop = 0; hop <= MAX_SEARCH_REDIRECTS; hop += 1) {
    const response = await fetchFn(currentUrl, {
      ...init,
      redirect: "manual",
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    const location = response.headers.get("location");
    if (!location) {
      return response;
    }
    if (hop === MAX_SEARCH_REDIRECTS) {
      throw new Error(`Exceeded maximum search redirects (${MAX_SEARCH_REDIRECTS})`);
    }
    const nextUrl = new URL(location, currentUrl).toString();
    currentUrl = (
      await assertSafeSearchUrl(nextUrl, {
        lookupFn: options?.lookupFn,
        enforceDnsLookup,
      })
    ).toString();
  }

  throw new Error("Exceeded maximum search redirects");
}

export const webSearchInputSchema = z.object({
  query: z.string().min(1),
  maxResults: z.number().int().min(1).max(20).optional(),
});

export type WebSearchProviderName =
  | "tavily"
  | "brave"
  | "exa"
  | "searxng"
  | "duckduckgo_html"
  | "custom";

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchProvider {
  readonly name?: WebSearchProviderName;
  search(
    query: string,
    options: { maxResults: number; abortSignal: AbortSignal },
  ): Promise<WebSearchResultItem[]>;
}

export interface WebSearchToolOutput {
  query: string;
  provider: WebSearchProviderName;
  results: WebSearchResultItem[];
  count: number;
  /** Formatted search output wrapped in `<untrusted_external_content source="web_search">...</untrusted_external_content>`. */
  content: string;
}

/**
 * Wrap external/untrusted content in explicit isolation delimiters, neutralizing
 * any embedded closing delimiter tags inside attacker-controlled text.
 */
export function wrapUntrustedExternalContent(
  text: string,
  source = "web_search",
): string {
  const safeSource = source.replace(/[^a-zA-Z0-9._:-]/g, "_");
  const escaped = text.replace(
    /<\/untrusted_external_content>/gi,
    "&lt;/untrusted_external_content&gt;",
  );
  return `<untrusted_external_content source="${safeSource}">\n${escaped}\n</untrusted_external_content>`;
}

function formatResultsAsUntrustedContent(
  query: string,
  results: readonly WebSearchResultItem[],
): string {
  if (results.length === 0) {
    return wrapUntrustedExternalContent(
      `No search results found for query: ${query}`,
      "web_search",
    );
  }
  const lines = results.map(
    (item, idx) =>
      `${idx + 1}. ${item.title}\n   URL: ${item.url}\n   Snippet: ${item.snippet}`,
  );
  return wrapUntrustedExternalContent(lines.join("\n\n"), "web_search");
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_m, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10)),
    );
}

function stripHtmlTags(input: string): string {
  return decodeHtmlEntities(input.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (decoded.startsWith("//")) {
    return unwrapDuckDuckGoHref(`https:${decoded}`);
  }
  try {
    const parsed = new URL(decoded, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) {
      return uddg;
    }
    return parsed.toString();
  } catch {
    return decoded;
  }
}

export function createTavilyWebSearchProvider(
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): WebSearchProvider {
  return {
    name: "tavily",
    async search(query, { maxResults, abortSignal }) {
      const response = await safeSearchFetch(
        "https://api.tavily.com/search",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_key: apiKey,
            query,
            max_results: maxResults,
            search_depth: "basic",
            include_answer: false,
          }),
          signal: abortSignal,
        },
        { fetchFn, lookupFn },
      );
      if (!response.ok) {
        throw new Error(
          `web_search (tavily) request failed with status ${response.status}`,
        );
      }
      const data = (await response.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          content?: string;
          snippet?: string;
        }>;
      };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url ?? query).trim(),
          url: r.url!.trim(),
          snippet: (r.content ?? r.snippet ?? "").trim(),
        }));
    },
  };
}

export function createBraveWebSearchProvider(
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): WebSearchProvider {
  return {
    name: "brave",
    async search(query, { maxResults, abortSignal }) {
      const endpoint = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
      const response = await safeSearchFetch(
        endpoint,
        {
          headers: {
            Accept: "application/json",
            "X-Subscription-Token": apiKey,
          },
          signal: abortSignal,
        },
        { fetchFn, lookupFn },
      );
      if (!response.ok) {
        throw new Error(
          `web_search (brave) request failed with status ${response.status}`,
        );
      }
      const data = (await response.json()) as {
        web?: {
          results?: Array<{
            title?: string;
            url?: string;
            description?: string;
          }>;
        };
      };
      return (data.web?.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url ?? query).trim(),
          url: r.url!.trim(),
          snippet: (r.description ?? "").trim(),
        }));
    },
  };
}

export function createExaWebSearchProvider(
  apiKey: string,
  fetchFn: typeof fetch = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): WebSearchProvider {
  return {
    name: "exa",
    async search(query, { maxResults, abortSignal }) {
      const response = await safeSearchFetch(
        "https://api.exa.ai/search",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
          },
          body: JSON.stringify({
            query,
            numResults: maxResults,
            contents: { text: { maxCharacters: 400 } },
          }),
          signal: abortSignal,
        },
        { fetchFn, lookupFn },
      );
      if (!response.ok) {
        throw new Error(
          `web_search (exa) request failed with status ${response.status}`,
        );
      }
      const data = (await response.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          text?: string;
          highlights?: string[];
        }>;
      };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url ?? query).trim(),
          url: r.url!.trim(),
          snippet: (r.text ?? r.highlights?.join(" ") ?? "").trim(),
        }));
    },
  };
}

export function createSearxngWebSearchProvider(
  baseUrl: string,
  fetchFn: typeof fetch = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): WebSearchProvider {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  return {
    name: "searxng",
    async search(query, { maxResults, abortSignal }) {
      const endpoint = `${normalizedBase}/search?q=${encodeURIComponent(query)}&format=json`;
      const response = await safeSearchFetch(
        endpoint,
        {
          headers: { Accept: "application/json" },
          signal: abortSignal,
        },
        { fetchFn, lookupFn },
      );
      if (!response.ok) {
        throw new Error(
          `web_search (searxng) request failed with status ${response.status}`,
        );
      }
      const data = (await response.json()) as {
        results?: Array<{
          title?: string;
          url?: string;
          content?: string;
          snippet?: string;
        }>;
      };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string" && r.url.length > 0)
        .slice(0, maxResults)
        .map((r) => ({
          title: (r.title ?? r.url ?? query).trim(),
          url: r.url!.trim(),
          snippet: (r.content ?? r.snippet ?? "").trim(),
        }));
    },
  };
}

export function createDuckDuckGoHtmlWebSearchProvider(
  fetchFn: typeof fetch = globalThis.fetch,
  lookupFn?: DnsLookupFn,
): WebSearchProvider {
  return {
    name: "duckduckgo_html",
    async search(query, { maxResults, abortSignal }) {
      const endpoint = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const response = await safeSearchFetch(
        endpoint,
        {
          headers: {
            Accept: "text/html",
            "User-Agent": "Mozilla/5.0 (compatible; HarnessSearch/1.0)",
          },
          signal: abortSignal,
        },
        { fetchFn, lookupFn },
      );
      if (!response.ok) {
        throw new Error(
          `web_search (duckduckgo_html) request failed with status ${response.status}`,
        );
      }
      const html = await response.text();
      const results: WebSearchResultItem[] = [];

      const linkRe =
        /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      const snippetRe =
        /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

      const links: Array<{ href: string; title: string }> = [];
      let m: RegExpExecArray | null;
      while ((m = linkRe.exec(html)) !== null) {
        if (m[1] && m[2]) {
          links.push({
            href: unwrapDuckDuckGoHref(m[1]),
            title: stripHtmlTags(m[2]),
          });
        }
      }

      const snippets: string[] = [];
      while ((m = snippetRe.exec(html)) !== null) {
        if (m[1]) {
          snippets.push(stripHtmlTags(m[1]));
        }
      }

      for (let i = 0; i < links.length && results.length < maxResults; i += 1) {
        const entry = links[i]!;
        if (!entry.href || !entry.title) {
          continue;
        }
        results.push({
          title: entry.title,
          url: entry.href,
          snippet: snippets[i] ?? "",
        });
      }

      return results;
    },
  };
}

/** Determine which built-in search provider will be auto-selected from environment variables. */
export function selectWebSearchProviderName(
  env: Record<string, string | undefined> = process.env,
): Exclude<WebSearchProviderName, "custom"> {
  if (env.TAVILY_API_KEY?.trim()) return "tavily";
  if (env.BRAVE_API_KEY?.trim()) return "brave";
  if (env.EXA_API_KEY?.trim()) return "exa";
  if (env.HARNESS_SEARXNG_URL?.trim()) return "searxng";
  return "duckduckgo_html";
}

export function createDefaultWebSearchProvider(
  fetchFn: typeof fetch = globalThis.fetch,
  env: Record<string, string | undefined> = process.env,
  lookupFn?: DnsLookupFn,
): WebSearchProvider {
  if (env.TAVILY_API_KEY?.trim()) {
    return createTavilyWebSearchProvider(
      env.TAVILY_API_KEY.trim(),
      fetchFn,
      lookupFn,
    );
  }
  if (env.BRAVE_API_KEY?.trim()) {
    return createBraveWebSearchProvider(
      env.BRAVE_API_KEY.trim(),
      fetchFn,
      lookupFn,
    );
  }
  if (env.EXA_API_KEY?.trim()) {
    return createExaWebSearchProvider(
      env.EXA_API_KEY.trim(),
      fetchFn,
      lookupFn,
    );
  }
  if (env.HARNESS_SEARXNG_URL?.trim()) {
    return createSearxngWebSearchProvider(
      env.HARNESS_SEARXNG_URL.trim(),
      fetchFn,
      lookupFn,
    );
  }
  return createDuckDuckGoHtmlWebSearchProvider(fetchFn, lookupFn);
}

export interface CreateWebSearchToolOptions {
  provider?: WebSearchProvider;
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
  lookupFn?: DnsLookupFn;
}

export function createWebSearchTool(options?: CreateWebSearchToolOptions) {
  const provider =
    options?.provider ??
    createDefaultWebSearchProvider(
      options?.fetchFn,
      options?.env,
      options?.lookupFn,
    );

  return defineTool({
    name: "web_search",
    description:
      "Search the web for documentation, references, or current information using the configured search provider (Tavily, Brave, Exa, SearXNG, or HTML fallback).",
    inputSchema: webSearchInputSchema,
    isReadOnly: true,
    isConcurrencySafe: true,
    permission: "ask",
    async execute(input, context): Promise<WebSearchToolOutput> {
      if (context.abortSignal.aborted) {
        throw new Error("web_search aborted");
      }
      const maxResults = input.maxResults ?? 5;
      const rawResults = await provider.search(input.query, {
        maxResults,
        abortSignal: context.abortSignal,
      });
      const results = rawResults
        .filter((item) => isSafeResultUrl(item.url))
        .slice(0, maxResults);
      const content = formatResultsAsUntrustedContent(input.query, results);

      return {
        query: input.query,
        provider: provider.name ?? "custom",
        results,
        count: results.length,
        content,
      };
    },
  });
}
