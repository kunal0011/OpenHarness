import type {
  FirestoreClientLike,
  FirestoreQueryOptions,
  FirestoreTransactionLike,
  GcsBucketLike,
  GcsObjectInfo,
} from "./cloud-adapter";

/** Access-token provider for GCP REST API calls (Metadata Server or static bearer token). */
export type GcpAccessTokenProvider = () => Promise<string> | string;

const METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const DEFAULT_METADATA_TIMEOUT_MS = 5_000;
const DEFAULT_TOKEN_REFRESH_BUFFER_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_TRANSACTION_MAX_RETRIES = 4;
const DEFAULT_TRANSACTION_BASE_DELAY_MS = 25;
const DEFAULT_TRANSACTION_MAX_DELAY_MS = 2_000;
const DEFAULT_LIST_MAX_PAGES = 1_000;

export interface FetchGcpMetadataTokenOptions {
  timeoutMs?: number;
  refreshBufferMs?: number;
  now?: () => number;
  forceRefresh?: boolean;
}

interface CachedMetadataToken {
  token: string;
  expiresAtMs: number;
}

let metadataTokenCache = new WeakMap<typeof fetch, CachedMetadataToken>();
let metadataInFlight = new WeakMap<typeof fetch, Promise<string>>();

/** Clears the cached GCP metadata OAuth token map (primarily for tests). */
export function clearGcpMetadataTokenCache(): void {
  metadataTokenCache = new WeakMap<typeof fetch, CachedMetadataToken>();
  metadataInFlight = new WeakMap<typeof fetch, Promise<string>>();
}

/**
 * Resolves a GCP OAuth2 bearer token from `GCP_ACCESS_TOKEN` or the GCE/Cloud Run
 * metadata server, caching tokens with a 60s expiry refresh buffer and bounded timeout.
 */
export async function fetchGcpMetadataAccessToken(
  fetchFn: typeof fetch = fetch,
  options: FetchGcpMetadataTokenOptions = {},
): Promise<string> {
  const envToken = process.env.GCP_ACCESS_TOKEN?.trim();
  if (envToken) {
    return envToken;
  }

  const now = options.now ?? Date.now;
  const refreshBufferMs =
    options.refreshBufferMs ?? DEFAULT_TOKEN_REFRESH_BUFFER_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_METADATA_TIMEOUT_MS;

  if (!options.forceRefresh) {
    const cached = metadataTokenCache.get(fetchFn);
    if (cached && now() < cached.expiresAtMs - refreshBufferMs) {
      return cached.token;
    }
    const existingFlight = metadataInFlight.get(fetchFn);
    if (existingFlight) {
      return existingFlight;
    }
  }

  const fetchPromise = (async () => {
    const res = await fetchFn(METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(
        `Failed to obtain GCP metadata access token (HTTP ${res.status})`,
      );
    }
    const json = (await res.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof json.access_token !== "string" || !json.access_token) {
      throw new Error("GCP metadata server returned empty access_token");
    }
    const expiresInSec =
      typeof json.expires_in === "number" &&
      Number.isFinite(json.expires_in) &&
      json.expires_in > 0
        ? json.expires_in
        : 300;
    metadataTokenCache.set(fetchFn, {
      token: json.access_token,
      expiresAtMs: now() + expiresInSec * 1000,
    });
    return json.access_token;
  })();

  metadataInFlight.set(fetchFn, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (metadataInFlight.get(fetchFn) === fetchPromise) {
      metadataInFlight.delete(fetchFn);
    }
  }
}

// ---------------------------------------------------------------------------
// Firestore REST Value Encoding / Decoding
// ---------------------------------------------------------------------------

type FirestoreRestValue =
  | { nullValue: null }
  | { booleanValue: boolean }
  | { integerValue: string }
  | { doubleValue: number }
  | { stringValue: string }
  | { arrayValue: { values?: FirestoreRestValue[] } }
  | { mapValue: { fields?: Record<string, FirestoreRestValue> } };

export function toFirestoreValue(val: unknown): FirestoreRestValue {
  if (val === null || val === undefined) {
    return { nullValue: null };
  }
  if (typeof val === "boolean") {
    return { booleanValue: val };
  }
  if (typeof val === "number") {
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (typeof val === "string") {
    return { stringValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === "object") {
    const fields: Record<string, FirestoreRestValue> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFirestoreValue(val: FirestoreRestValue): unknown {
  if ("nullValue" in val) return null;
  if ("booleanValue" in val) return val.booleanValue;
  if ("integerValue" in val) return Number(val.integerValue);
  if ("doubleValue" in val) return val.doubleValue;
  if ("stringValue" in val) return val.stringValue;
  if ("arrayValue" in val) {
    return (val.arrayValue.values ?? []).map(fromFirestoreValue);
  }
  if ("mapValue" in val) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val.mapValue.fields ?? {})) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return null;
}

function encodeFields(
  data: Record<string, unknown>,
): Record<string, FirestoreRestValue> {
  const fields: Record<string, FirestoreRestValue> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

function decodeFields(
  fields?: Record<string, FirestoreRestValue>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields ?? {})) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

const FIRESTORE_OP_MAP: Record<string, string> = {
  "==": "EQUAL",
  "!=": "NOT_EQUAL",
  ">": "GREATER_THAN",
  ">=": "GREATER_THAN_OR_EQUAL",
  "<": "LESS_THAN",
  "<=": "LESS_THAN_OR_EQUAL",
  in: "IN",
  "array-contains": "ARRAY_CONTAINS",
};

class FirestoreAbortedError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "FirestoreAbortedError";
  }
}

function isFirestoreAborted(status: number, bodyText: string): boolean {
  if (status !== 409) {
    return false;
  }
  const trimmed = bodyText.trim();
  if (!trimmed.startsWith("{")) {
    return true;
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { status?: unknown };
      status?: unknown;
    };
    const errStatus =
      typeof parsed?.error?.status === "string"
        ? parsed.error.status
        : typeof parsed?.status === "string"
          ? parsed.status
          : undefined;
    return !errStatus || errStatus === "ABORTED";
  } catch {
    return true;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RestFirestoreClientOptions {
  projectId: string;
  databaseId?: string;
  baseUrl?: string;
  getAccessToken?: GcpAccessTokenProvider;
  fetchFn?: typeof fetch;
  requestTimeoutMs?: number;
  transactionMaxRetries?: number;
  transactionBaseDelayMs?: number;
  transactionMaxDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

/**
 * Dependency-free Google Cloud Firestore v1 REST client implementing
 * {@link FirestoreClientLike} for portable `bun build --compile` binaries.
 */
export class RestFirestoreClient implements FirestoreClientLike {
  private readonly projectId: string;
  private readonly databaseId: string;
  private readonly baseUrl: string;
  private readonly getAccessToken: GcpAccessTokenProvider;
  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly transactionMaxRetries: number;
  private readonly transactionBaseDelayMs: number;
  private readonly transactionMaxDelayMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  constructor(options: RestFirestoreClientOptions) {
    this.projectId = options.projectId;
    this.databaseId = options.databaseId ?? "(default)";
    this.baseUrl = (
      options.baseUrl ?? "https://firestore.googleapis.com/v1"
    ).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? fetch;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.transactionMaxRetries = Math.max(
      0,
      options.transactionMaxRetries ?? DEFAULT_TRANSACTION_MAX_RETRIES,
    );
    this.transactionBaseDelayMs = Math.max(
      1,
      options.transactionBaseDelayMs ?? DEFAULT_TRANSACTION_BASE_DELAY_MS,
    );
    this.transactionMaxDelayMs = Math.max(
      this.transactionBaseDelayMs,
      options.transactionMaxDelayMs ?? DEFAULT_TRANSACTION_MAX_DELAY_MS,
    );
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.getAccessToken =
      options.getAccessToken ??
      (() => fetchGcpMetadataAccessToken(this.fetchFn));
  }

  private documentsRoot(): string {
    return `projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
  }

  private docPath(collection: string, docId: string): string {
    return `${this.documentsRoot()}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
  }

  private async request(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const token = await this.getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...((init.headers as Record<string, string>) ?? {}),
    };
    return this.fetchFn(`${this.baseUrl}/${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(this.requestTimeoutMs),
    });
  }

  async getDoc<T extends Record<string, unknown>>(
    collection: string,
    docId: string,
  ): Promise<T | null> {
    const res = await this.request(this.docPath(collection, docId), {
      method: "GET",
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(
        `Firestore getDoc failed (${res.status}): ${await res.text()}`,
      );
    }
    const json = (await res.json()) as {
      fields?: Record<string, FirestoreRestValue>;
    };
    return decodeFields(json.fields) as T;
  }

  async setDoc(
    collection: string,
    docId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const res = await this.request(this.docPath(collection, docId), {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeFields(data) }),
    });
    if (!res.ok) {
      throw new Error(
        `Firestore setDoc failed (${res.status}): ${await res.text()}`,
      );
    }
  }

  async updateDoc(
    collection: string,
    docId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const fieldPaths = Object.keys(patch)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
      .join("&");
    const url = fieldPaths
      ? `${this.docPath(collection, docId)}?${fieldPaths}`
      : this.docPath(collection, docId);
    const res = await this.request(url, {
      method: "PATCH",
      body: JSON.stringify({ fields: encodeFields(patch) }),
    });
    if (!res.ok) {
      throw new Error(
        `Firestore updateDoc failed (${res.status}): ${await res.text()}`,
      );
    }
  }

  async deleteDoc(collection: string, docId: string): Promise<void> {
    const res = await this.request(this.docPath(collection, docId), {
      method: "DELETE",
    });
    if (res.status === 404) {
      return;
    }
    if (!res.ok) {
      throw new Error(
        `Firestore deleteDoc failed (${res.status}): ${await res.text()}`,
      );
    }
  }

  async queryCollection<T extends Record<string, unknown>>(
    collection: string,
    options: FirestoreQueryOptions = {},
  ): Promise<T[]> {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId: collection }],
    };

    if (options.filters && options.filters.length > 0) {
      const filterObjs = options.filters.map((f) => ({
        fieldFilter: {
          field: { fieldPath: f.field },
          op: FIRESTORE_OP_MAP[f.op] ?? "EQUAL",
          value: toFirestoreValue(f.value),
        },
      }));
      structuredQuery.where =
        filterObjs.length === 1
          ? filterObjs[0]
          : { compositeFilter: { op: "AND", filters: filterObjs } };
    }

    if (options.orderBy && options.orderBy.length > 0) {
      structuredQuery.orderBy = options.orderBy.map((o) => ({
        field: { fieldPath: o.field },
        direction: o.direction === "desc" ? "DESCENDING" : "ASCENDING",
      }));
    }

    if (options.limit !== undefined) {
      structuredQuery.limit = options.limit;
    }

    const res = await this.request(`${this.documentsRoot()}:runQuery`, {
      method: "POST",
      body: JSON.stringify({ structuredQuery }),
    });
    if (!res.ok) {
      throw new Error(
        `Firestore queryCollection failed (${res.status}): ${await res.text()}`,
      );
    }

    const rows = (await res.json()) as Array<{
      document?: { fields?: Record<string, FirestoreRestValue> };
    }>;
    const out: T[] = [];
    for (const row of rows) {
      if (row.document?.fields) {
        out.push(decodeFields(row.document.fields) as T);
      }
    }
    return out;
  }

  async runTransaction<R>(
    fn: (tx: FirestoreTransactionLike) => Promise<R>,
  ): Promise<R> {
    for (let attempt = 0; attempt <= this.transactionMaxRetries; attempt += 1) {
      let transaction: string | null = null;
      let committed = false;

      try {
        const beginRes = await this.request(
          `${this.documentsRoot()}:beginTransaction`,
          {
            method: "POST",
            body: JSON.stringify({ options: { readWrite: {} } }),
          },
        );
        if (!beginRes.ok) {
          const text = await beginRes.text();
          if (isFirestoreAborted(beginRes.status, text)) {
            throw new FirestoreAbortedError(
              `Firestore beginTransaction aborted (${beginRes.status}): ${text}`,
            );
          }
          throw new Error(
            `Firestore beginTransaction failed (${beginRes.status}): ${text}`,
          );
        }

        const beginJson = (await beginRes.json()) as { transaction: string };
        transaction = beginJson.transaction;
        const txToken = transaction;
        const writes: Array<Record<string, unknown>> = [];

        const tx: FirestoreTransactionLike = {
          get: async <T extends Record<string, unknown>>(
            collection: string,
            docId: string,
          ): Promise<T | null> => {
            const path = `${this.docPath(collection, docId)}?transaction=${encodeURIComponent(txToken)}`;
            const res = await this.request(path, { method: "GET" });
            if (res.status === 404) return null;
            if (!res.ok) {
              const text = await res.text();
              if (isFirestoreAborted(res.status, text)) {
                throw new FirestoreAbortedError(
                  `Firestore tx.get aborted (${res.status}): ${text}`,
                );
              }
              throw new Error(
                `Firestore tx.get failed (${res.status}): ${text}`,
              );
            }
            const json = (await res.json()) as {
              fields?: Record<string, FirestoreRestValue>;
            };
            return decodeFields(json.fields) as T;
          },
          set: async (collection, docId, data) => {
            writes.push({
              update: {
                name: this.docPath(collection, docId),
                fields: encodeFields(data),
              },
            });
          },
          update: async (collection, docId, patch) => {
            writes.push({
              update: {
                name: this.docPath(collection, docId),
                fields: encodeFields(patch),
              },
              updateMask: { fieldPaths: Object.keys(patch) },
            });
          },
          delete: async (collection, docId) => {
            writes.push({ delete: this.docPath(collection, docId) });
          },
        };

        const result = await fn(tx);
        const commitRes = await this.request(`${this.documentsRoot()}:commit`, {
          method: "POST",
          body: JSON.stringify({ transaction: txToken, writes }),
        });
        if (!commitRes.ok) {
          const text = await commitRes.text();
          if (isFirestoreAborted(commitRes.status, text)) {
            throw new FirestoreAbortedError(
              `Firestore commit aborted (${commitRes.status}): ${text}`,
            );
          }
          throw new Error(
            `Firestore commit failed (${commitRes.status}): ${text}`,
          );
        }
        committed = true;
        return result;
      } catch (err) {
        if (transaction && !committed) {
          await this.request(`${this.documentsRoot()}:rollback`, {
            method: "POST",
            body: JSON.stringify({ transaction }),
          }).catch(() => {});
        }
        if (
          err instanceof FirestoreAbortedError &&
          attempt < this.transactionMaxRetries
        ) {
          const expMs = this.transactionBaseDelayMs * 2 ** attempt;
          const jitteredMs = Math.min(
            this.transactionMaxDelayMs,
            Math.max(1, Math.round(expMs * (0.5 + Math.random() * 0.5))),
          );
          await this.sleepFn(jitteredMs);
          continue;
        }
        throw err;
      }
    }

    throw new Error("Firestore runTransaction exhausted retries");
  }
}

export interface RestGcsBucketOptions {
  bucketName: string;
  baseUrl?: string;
  uploadBaseUrl?: string;
  getAccessToken?: GcpAccessTokenProvider;
  fetchFn?: typeof fetch;
  requestTimeoutMs?: number;
  listMaxPages?: number;
}

/**
 * Dependency-free Google Cloud Storage JSON API client implementing
 * {@link GcsBucketLike} for `CloudStorageAdapter`.
 */
export class RestGcsBucket implements GcsBucketLike {
  private readonly bucketName: string;
  private readonly baseUrl: string;
  private readonly uploadBaseUrl: string;
  private readonly getAccessToken: GcpAccessTokenProvider;
  private readonly fetchFn: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly listMaxPages: number;

  constructor(options: RestGcsBucketOptions) {
    this.bucketName = options.bucketName;
    this.baseUrl = (
      options.baseUrl ?? "https://storage.googleapis.com/storage/v1"
    ).replace(/\/+$/, "");
    this.uploadBaseUrl = (
      options.uploadBaseUrl ??
      "https://storage.googleapis.com/upload/storage/v1"
    ).replace(/\/+$/, "");
    this.fetchFn = options.fetchFn ?? fetch;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.listMaxPages = Math.max(1, options.listMaxPages ?? DEFAULT_LIST_MAX_PAGES);
    this.getAccessToken =
      options.getAccessToken ??
      (() => fetchGcpMetadataAccessToken(this.fetchFn));
  }

  async uploadObject(
    key: string,
    data: Uint8Array | string,
    options?: { contentType?: string; metadata?: Record<string, string> },
  ): Promise<void> {
    const token = await this.getAccessToken();
    const contentType = options?.contentType ?? "application/octet-stream";
    const rawBytes: Uint8Array<ArrayBuffer> =
      typeof data === "string"
        ? Buffer.from(data, "utf8")
        : data.buffer instanceof ArrayBuffer
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);

    const hasMetadata =
      options?.metadata !== undefined && Object.keys(options.metadata).length > 0;

    if (hasMetadata) {
      const boundary = `harness_${crypto.randomUUID().replace(/-/g, "")}`;
      const metadataPart = JSON.stringify({
        name: key,
        contentType,
        metadata: options.metadata,
      });
      const prefix = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataPart}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`,
        "utf8",
      );
      const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
      const multipartBody = Buffer.concat([prefix, rawBytes, suffix]);
      const url = `${this.uploadBaseUrl}/b/${encodeURIComponent(this.bucketName)}/o?uploadType=multipart`;
      const res = await this.fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
        },
        body: multipartBody,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!res.ok) {
        throw new Error(
          `GCS uploadObject("${key}") failed (${res.status}): ${await res.text()}`,
        );
      }
      return;
    }

    const url = `${this.uploadBaseUrl}/b/${encodeURIComponent(this.bucketName)}/o?uploadType=media&name=${encodeURIComponent(key)}`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": contentType,
      },
      body: rawBytes,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (!res.ok) {
      throw new Error(
        `GCS uploadObject("${key}") failed (${res.status}): ${await res.text()}`,
      );
    }
  }

  async downloadObject(key: string): Promise<Uint8Array | null> {
    const token = await this.getAccessToken();
    const url = `${this.baseUrl}/b/${encodeURIComponent(this.bucketName)}/o/${encodeURIComponent(key)}?alt=media`;
    const res = await this.fetchFn(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(
        `GCS downloadObject("${key}") failed (${res.status}): ${await res.text()}`,
      );
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async deleteObject(key: string): Promise<boolean> {
    const token = await this.getAccessToken();
    const url = `${this.baseUrl}/b/${encodeURIComponent(this.bucketName)}/o/${encodeURIComponent(key)}`;
    const res = await this.fetchFn(url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404) {
      return false;
    }
    if (!res.ok) {
      throw new Error(
        `GCS deleteObject("${key}") failed (${res.status}): ${await res.text()}`,
      );
    }
    return true;
  }

  async listObjects(prefix?: string): Promise<GcsObjectInfo[]> {
    const allItems: GcsObjectInfo[] = [];
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();

    for (let page = 0; page < this.listMaxPages; page += 1) {
      const token = await this.getAccessToken();
      const params = new URLSearchParams();
      if (prefix) {
        params.set("prefix", prefix);
      }
      if (pageToken) {
        params.set("pageToken", pageToken);
      }
      const qs = params.toString();
      const url = `${this.baseUrl}/b/${encodeURIComponent(this.bucketName)}/o${qs ? `?${qs}` : ""}`;
      const res = await this.fetchFn(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!res.ok) {
        throw new Error(
          `GCS listObjects failed (${res.status}): ${await res.text()}`,
        );
      }
      const payload = (await res.json()) as {
        nextPageToken?: unknown;
        items?: Array<{
          name: string;
          size?: string;
          contentType?: string;
          updated?: string;
          metadata?: Record<string, string>;
        }>;
      };
      for (const item of payload.items ?? []) {
        allItems.push({
          key: item.name,
          ...(item.size !== undefined ? { size: Number(item.size) } : {}),
          ...(item.contentType !== undefined
            ? { contentType: item.contentType }
            : {}),
          ...(item.updated !== undefined
            ? { updatedAt: Date.parse(item.updated) }
            : {}),
          ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
        });
      }

      const nextToken =
        typeof payload.nextPageToken === "string" &&
        payload.nextPageToken.length > 0
          ? payload.nextPageToken
          : undefined;
      if (!nextToken || seenTokens.has(nextToken)) {
        break;
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return allItems;
  }
}
