import {
  createHash,
  createPublicKey,
  createVerify,
  timingSafeEqual,
} from "node:crypto";
import {
  evaluateAndEnforceBudget,
  type BudgetGuardActions,
  type HandleBudgetAlertOptions,
  type OperatorAlert,
} from "./index";

const DEFAULT_METADATA_TOKEN_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const DEFAULT_GOOGLE_OIDC_JWKS_URL =
  "https://www.googleapis.com/oauth2/v3/certs";
const DEFAULT_GOOGLE_OIDC_ISSUERS = [
  "https://accounts.google.com",
  "accounts.google.com",
];

export interface GcpBudgetGuardConfig {
  projectId: string;
  region: string;
  zone: string;
  cloudRunServiceName: string;
  /** Optional explicit GCE Spot VM instance names to stop; if omitted, lists instances with `scheduling.provisioningModel=SPOT`. */
  spotInstanceNames?: string[];
  /** Optional Cloud Scheduler job names to pause on Tier 1 warning. */
  nonCriticalSchedulerJobs?: string[];
  /** Optional webhook URL to POST operator alerts to. */
  operatorAlertWebhookUrl?: string;
  /** Static bearer token override or custom token provider (defaults to GCE metadata server). */
  accessToken?: string;
  getAccessToken?: () => Promise<string>;
  fetchFn?: typeof fetch;
  computeApiBase?: string;
  cloudRunApiBase?: string;
  schedulerApiBase?: string;
  billingApiBase?: string;
}

interface CloudRunEnvVar {
  name: string;
  value?: string;
  valueSource?: unknown;
}

interface CloudRunContainer {
  name?: string;
  image?: string;
  ports?: unknown[];
  resources?: unknown;
  env?: CloudRunEnvVar[];
  [key: string]: unknown;
}

interface CloudRunServiceResource {
  template?: {
    containers?: CloudRunContainer[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

function createMetadataTokenGetter(
  config: Pick<GcpBudgetGuardConfig, "accessToken" | "getAccessToken" | "fetchFn">,
): () => Promise<string> {
  if (config.getAccessToken) {
    return config.getAccessToken;
  }
  const fetchFn = config.fetchFn ?? globalThis.fetch;
  return async () => {
    if (config.accessToken?.trim()) {
      return config.accessToken.trim();
    }
    const envTok =
      process.env.GCP_ACCESS_TOKEN?.trim() ||
      process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim();
    if (envTok) {
      return envTok;
    }
    const res = await fetchFn(DEFAULT_METADATA_TOKEN_URL, {
      headers: { "Metadata-Flavor": "Google" },
    });
    if (!res.ok) {
      throw new Error(`GCP metadata token fetch failed (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { access_token?: string };
    if (!data.access_token) {
      throw new Error("GCP metadata token response missing access_token");
    }
    return data.access_token;
  };
}

/**
 * Creates concrete GCP Compute Engine, Cloud Run Admin v2, Cloud Scheduler,
 * and Cloud Billing REST implementations for {@link BudgetGuardActions}.
 */
export function createGcpBudgetGuardActions(
  config: GcpBudgetGuardConfig,
): BudgetGuardActions {
  const fetchFn = config.fetchFn ?? globalThis.fetch;
  const getToken = createMetadataTokenGetter(config);
  const computeBase = (
    config.computeApiBase ?? "https://compute.googleapis.com/compute/v1"
  ).replace(/\/+$/, "");
  const runBase = (
    config.cloudRunApiBase ?? "https://run.googleapis.com/v2"
  ).replace(/\/+$/, "");
  const schedulerBase = (
    config.schedulerApiBase ?? "https://cloudscheduler.googleapis.com/v1"
  ).replace(/\/+$/, "");
  const billingBase = (
    config.billingApiBase ?? "https://cloudbilling.googleapis.com/v1"
  ).replace(/\/+$/, "");

  const serviceUrl = `${runBase}/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.region)}/services/${encodeURIComponent(config.cloudRunServiceName)}`;

  const authedRequest = async (
    url: string,
    init: RequestInit,
    label: string,
  ): Promise<Response> => {
    const token = await getToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetchFn(url, { ...init, headers });
    if (!res.ok) {
      const detail = await res.text().catch(() => res.statusText);
      throw new Error(`${label} failed (HTTP ${res.status}): ${detail}`);
    }
    return res;
  };

  /**
   * Performs a read-modify-write on Cloud Run v2 `template.containers[0].env` so
   * `image`, `ports`, `resources`, and unrelated env vars / secret `valueSource`s
   * are preserved across `PATCH ?updateMask=template.containers`.
   */
  const patchServiceContainerEnv = async (
    envUpdates: Record<string, string>,
    label: string,
  ): Promise<void> => {
    const getRes = await authedRequest(
      serviceUrl,
      { method: "GET" },
      `${label} GET service`,
    );
    const current = (await getRes.json()) as CloudRunServiceResource;
    const existingContainers = current.template?.containers;
    if (!Array.isArray(existingContainers) || existingContainers.length === 0) {
      throw new Error(
        `${label}: Cloud Run service "${config.cloudRunServiceName}" missing template.containers`,
      );
    }

    const primary: CloudRunContainer = { ...existingContainers[0] };
    const existingEnv = Array.isArray(primary.env) ? primary.env : [];
    const mergedEnv: CloudRunEnvVar[] = existingEnv.filter(
      (item) => typeof item?.name === "string" && !(item.name in envUpdates),
    );
    for (const [name, value] of Object.entries(envUpdates)) {
      mergedEnv.push({ name, value });
    }
    primary.env = mergedEnv;

    const updatedContainers = [primary, ...existingContainers.slice(1)];
    await authedRequest(
      `${serviceUrl}?updateMask=template.containers`,
      {
        method: "PATCH",
        body: JSON.stringify({
          template: {
            containers: updatedContainers,
          },
        }),
      },
      label,
    );
  };

  return {
    async sendOperatorAlert(alert: OperatorAlert): Promise<void> {
      if (config.operatorAlertWebhookUrl) {
        const res = await fetchFn(config.operatorAlertWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(alert),
        });
        if (!res.ok) {
          throw new Error(
            `Operator alert webhook failed (HTTP ${res.status})`,
          );
        }
        return;
      }
      console.warn(JSON.stringify({ event: "budget_guard.alert", ...alert }));
    },

    async setIdleTimeoutMinutes(minutes: number): Promise<void> {
      await patchServiceContainerEnv(
        { HARNESS_ENVD_IDLE_TIMEOUT_MINUTES: String(minutes) },
        "Cloud Run setIdleTimeoutMinutes",
      );
    },

    async pauseNonCriticalJobs(): Promise<void> {
      for (const jobName of config.nonCriticalSchedulerJobs ?? []) {
        const url = `${schedulerBase}/projects/${encodeURIComponent(config.projectId)}/locations/${encodeURIComponent(config.region)}/jobs/${encodeURIComponent(jobName)}:pause`;
        await authedRequest(
          url,
          { method: "POST", body: "{}" },
          `Cloud Scheduler pause ${jobName}`,
        );
      }
    },

    async stopAllSpotVms(): Promise<void> {
      let instanceNames = config.spotInstanceNames;
      if (!instanceNames) {
        const listUrl = `${computeBase}/projects/${encodeURIComponent(config.projectId)}/zones/${encodeURIComponent(config.zone)}/instances?filter=${encodeURIComponent("scheduling.provisioningModel=SPOT")}`;
        const listRes = await authedRequest(
          listUrl,
          { method: "GET" },
          "GCE list Spot VMs",
        );
        const listData = (await listRes.json()) as {
          items?: Array<{ name?: string; status?: string }>;
        };
        instanceNames = (listData.items ?? [])
          .filter((item) => item.name && item.status !== "TERMINATED")
          .map((item) => item.name!);
      }

      for (const instanceName of instanceNames) {
        const stopUrl = `${computeBase}/projects/${encodeURIComponent(config.projectId)}/zones/${encodeURIComponent(config.zone)}/instances/${encodeURIComponent(instanceName)}/stop`;
        await authedRequest(
          stopUrl,
          { method: "POST" },
          `GCE stopInstance ${instanceName}`,
        );
      }
    },

    async clampCloudRunMaxInstances(maxInstances: number): Promise<void> {
      await authedRequest(
        `${serviceUrl}?updateMask=template.scaling`,
        {
          method: "PATCH",
          body: JSON.stringify({
            template: {
              scaling: {
                minInstanceCount: 0,
                maxInstanceCount: Math.max(1, Math.floor(maxInstances)),
              },
            },
          }),
        },
        "Cloud Run clampCloudRunMaxInstances",
      );
    },

    async setRemoteSpacesEnabled(enabled: boolean): Promise<void> {
      await patchServiceContainerEnv(
        { HARNESS_REMOTE_SPACES_ENABLED: enabled ? "true" : "false" },
        "Cloud Run setRemoteSpacesEnabled",
      );
    },

    async detachBillingAccount(): Promise<void> {
      const url = `${billingBase}/projects/${encodeURIComponent(config.projectId)}/billingInfo`;
      await authedRequest(
        url,
        {
          method: "PUT",
          body: JSON.stringify({ billingAccountName: "" }),
        },
        "Cloud Billing detachBillingAccount",
      );
    },
  };
}

export interface GoogleOidcVerifyOptions {
  /** Expected `aud` claim on the Google Pub/Sub OIDC token. */
  oidcAudience: string;
  /** Allowed `iss` claims (default: Google Accounts issuers). */
  oidcIssuers?: string[];
  /** Optional expected `email` claim (e.g. Pub/Sub push service account). */
  oidcExpectedEmail?: string;
  /** JWKS endpoint URL (default: `https://www.googleapis.com/oauth2/v3/certs`). */
  oidcJwksUrl?: string;
  /** Injectable fetch implementation for JWKS retrieval. */
  oidcFetchFn?: typeof fetch;
  /** Clock provider returning epoch seconds (for deterministic testing). */
  nowSeconds?: () => number;
}

export interface BudgetGuardServerOptions extends HandleBudgetAlertOptions {
  actions: BudgetGuardActions;
  /** Shared bearer secret required on Pub/Sub push requests (alternative to OIDC). */
  pushAuthToken?: string;
  /** Expected `aud` claim for Google Pub/Sub OIDC JWT verification. */
  oidcAudience?: string;
  /** Allowed OIDC issuers (default: `["https://accounts.google.com", "accounts.google.com"]`). */
  oidcIssuers?: string[];
  /** Optional expected OIDC service-account email claim. */
  oidcExpectedEmail?: string;
  /** JWKS URL override (default: `https://www.googleapis.com/oauth2/v3/certs`). */
  oidcJwksUrl?: string;
  /** Injectable fetch implementation for OIDC JWKS lookup. */
  oidcFetchFn?: typeof fetch;
  /** Clock provider returning epoch seconds (for deterministic testing). */
  nowSeconds?: () => number;
  port?: number;
  hostname?: string;
}

interface JwkEntry {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

const jwksCacheByFetch = new WeakMap<
  typeof fetch,
  Map<string, { keys: JwkEntry[]; expiresAt: number }>
>();

function parseCacheMaxAgeMs(cacheControl: string | null): number {
  if (!cacheControl) return 5 * 60 * 1000;
  const match = /max-age=(\d+)/i.exec(cacheControl);
  if (!match?.[1]) return 5 * 60 * 1000;
  const seconds = Number.parseInt(match[1], 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return 5 * 60 * 1000;
  return Math.min(seconds * 1000, 24 * 60 * 60 * 1000);
}

async function fetchJwksKeys(
  jwksUrl: string,
  fetchFn: typeof fetch,
  forceRefresh = false,
): Promise<JwkEntry[]> {
  let perUrl = jwksCacheByFetch.get(fetchFn);
  if (!perUrl) {
    perUrl = new Map();
    jwksCacheByFetch.set(fetchFn, perUrl);
  }
  const now = Date.now();
  const cached = perUrl.get(jwksUrl);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.keys;
  }

  const res = await fetchFn(jwksUrl, { method: "GET" });
  if (!res.ok) {
    throw new Error(`OIDC JWKS fetch failed (HTTP ${res.status})`);
  }
  const body = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) {
    throw new Error("OIDC JWKS response missing keys array");
  }
  const keys = body.keys.filter(
    (k): k is JwkEntry => typeof k === "object" && k !== null,
  );
  const ttlMs = parseCacheMaxAgeMs(res.headers.get("cache-control"));
  perUrl.set(jwksUrl, { keys, expiresAt: now + ttlMs });
  return keys;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(segment, "base64url").toString("utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Verifies a Google Pub/Sub OIDC RS256 JWT against fetched JWKS keys and checks
 * `alg === "RS256"`, `iss`, `aud`, `exp`, optional `nbf`, and optional `email`.
 */
export async function verifyGoogleOidcJwt(
  token: string,
  options: GoogleOidcVerifyOptions,
): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return false;
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return false;
  }

  if (header.alg !== "RS256") {
    return false;
  }

  const issuers = options.oidcIssuers ?? DEFAULT_GOOGLE_OIDC_ISSUERS;
  if (typeof payload.iss !== "string" || !issuers.includes(payload.iss)) {
    return false;
  }

  const expectedAud = options.oidcAudience.trim();
  if (!expectedAud) {
    return false;
  }
  const audMatch = Array.isArray(payload.aud)
    ? payload.aud.includes(expectedAud)
    : payload.aud === expectedAud;
  if (!audMatch) {
    return false;
  }

  const nowSec = options.nowSeconds ? options.nowSeconds() : Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return false;
  }
  if (nowSec >= payload.exp) {
    return false;
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
      return false;
    }
    if (nowSec < payload.nbf) {
      return false;
    }
  }

  if (options.oidcExpectedEmail) {
    if (
      payload.email !== options.oidcExpectedEmail ||
      payload.email_verified === false
    ) {
      return false;
    }
  }

  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const jwksUrl = options.oidcJwksUrl ?? DEFAULT_GOOGLE_OIDC_JWKS_URL;
  const fetchFn = options.oidcFetchFn ?? globalThis.fetch;

  let keys: JwkEntry[];
  try {
    keys = await fetchJwksKeys(jwksUrl, fetchFn, false);
  } catch {
    return false;
  }

  const findMatchingKey = (entries: JwkEntry[]): JwkEntry | undefined =>
    entries.find((k) => {
      if (k.kty !== "RSA") return false;
      if (k.use && k.use !== "sig") return false;
      if (k.alg && k.alg !== "RS256") return false;
      if (kid) return k.kid === kid;
      return true;
    });

  let matched = findMatchingKey(keys);
  if (!matched && kid) {
    try {
      keys = await fetchJwksKeys(jwksUrl, fetchFn, true);
      matched = findMatchingKey(keys);
    } catch {
      return false;
    }
  }
  if (!matched) {
    return false;
  }

  try {
    const publicKey = createPublicKey({
      key: matched as Parameters<typeof createPublicKey>[0] extends infer P
        ? P extends { format: "jwk"; key: infer K }
          ? K
          : never
        : never,
      format: "jwk",
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const sig = Buffer.from(sigB64, "base64url");
    return verifier.verify(publicKey, sig);
  } catch {
    return false;
  }
}

function sha256(val: string): Buffer {
  return createHash("sha256").update(val, "utf8").digest();
}

async function isAuthorizedPush(
  req: Request,
  options: Pick<
    BudgetGuardServerOptions,
    | "pushAuthToken"
    | "oidcAudience"
    | "oidcIssuers"
    | "oidcExpectedEmail"
    | "oidcJwksUrl"
    | "oidcFetchFn"
    | "nowSeconds"
  >,
): Promise<boolean> {
  const expectedToken = options.pushAuthToken?.trim() || "";
  const oidcAudience = options.oidcAudience?.trim() || "";

  // Fail closed when neither bearer secret nor OIDC audience is configured.
  if (!expectedToken && !oidcAudience) {
    return false;
  }

  const auth = req.headers.get("authorization");
  const match = auth ? /^Bearer\s+(.+)$/i.exec(auth.trim()) : null;
  const bearer = match?.[1]?.trim();
  if (!bearer) {
    return false;
  }

  if (
    expectedToken &&
    timingSafeEqual(sha256(expectedToken), sha256(bearer))
  ) {
    return true;
  }

  if (oidcAudience) {
    return verifyGoogleOidcJwt(bearer, {
      oidcAudience,
      oidcIssuers: options.oidcIssuers,
      oidcExpectedEmail: options.oidcExpectedEmail,
      oidcJwksUrl: options.oidcJwksUrl,
      oidcFetchFn: options.oidcFetchFn,
      nowSeconds: options.nowSeconds,
    });
  }

  return false;
}

/**
 * Creates a Cloud Run HTTP / Pub/Sub push request handler that parses incoming
 * Cloud Billing notifications and executes {@link evaluateAndEnforceBudget}.
 *
 * Fails closed (`401`) unless either `pushAuthToken` or `oidcAudience` is
 * configured and the incoming request presents a matching bearer secret or valid
 * Google OIDC RS256 JWT.
 */
export function createBudgetGuardFetchHandler(
  options: BudgetGuardServerOptions,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "budget-guard" });
    }

    if (req.method !== "POST") {
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }

    if (!(await isAuthorizedPush(req, options))) {
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    try {
      const result = await evaluateAndEnforceBudget(body, options.actions, {
        enableBillingKillswitch: options.enableBillingKillswitch,
      });
      return Response.json({ ok: true, ...result }, { status: 200 });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isBadPayload =
        message.includes("Failed to decode") ||
        message.includes("Invalid budget alert") ||
        message.includes("must be an object");
      return Response.json(
        { ok: false, error: message },
        { status: isBadPayload ? 400 : 500 },
      );
    }
  };
}

function createActionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): BudgetGuardActions {
  const projectId = env.GCP_PROJECT_ID?.trim();
  if (!projectId) {
    throw new Error("GCP_PROJECT_ID is required to run budget-guard");
  }
  return createGcpBudgetGuardActions({
    projectId,
    region: env.GCP_REGION?.trim() || "us-central1",
    zone: env.GCP_ZONE?.trim() || "us-central1-a",
    cloudRunServiceName: env.CLOUD_RUN_SERVICE?.trim() || "harness-gateway",
    spotInstanceNames: env.GCE_SPOT_INSTANCES
      ? env.GCE_SPOT_INSTANCES.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    nonCriticalSchedulerJobs: env.SCHEDULER_NON_CRITICAL_JOBS
      ? env.SCHEDULER_NON_CRITICAL_JOBS.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    operatorAlertWebhookUrl: env.OPERATOR_ALERT_WEBHOOK_URL?.trim() || undefined,
  });
}

export interface NodeHttpLikeRequest {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
  rawBody?: Buffer | string;
}

export interface NodeHttpLikeResponse {
  status(code: number): NodeHttpLikeResponse;
  setHeader?(name: string, value: string): void;
  json(body: unknown): void;
}

/**
 * Cloud Functions 2nd-gen entrypoint (`entry_point = "budgetGuardHandler"` in
 * `deploy/terraform/budget_guard.tf`). Supports both Eventarc CloudEvent Pub/Sub
 * triggers `(cloudEvent)` and HTTP Functions Framework `(req, res)` invocations
 * (fail-closed on HTTP unless `BUDGET_GUARD_PUSH_TOKEN` or
 * `BUDGET_GUARD_OIDC_AUDIENCE` is configured).
 */
export async function budgetGuardHandler(
  eventOrReq: unknown,
  maybeRes?: NodeHttpLikeResponse,
): Promise<unknown> {
  const actions = createActionsFromEnv(process.env);
  const enableBillingKillswitch =
    process.env.ENABLE_BILLING_KILLSWITCH === "true";

  // HTTP Functions Framework signature: (req, res)
  if (maybeRes && typeof maybeRes.status === "function") {
    const nodeReq = eventOrReq as NodeHttpLikeRequest;
    const headers = new Headers();
    for (const [k, v] of Object.entries(nodeReq.headers ?? {})) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (typeof v === "string") {
        headers.set(k, v);
      }
    }

    const rawUrl = nodeReq.originalUrl || nodeReq.url || "/";
    const fullUrl = rawUrl.startsWith("http")
      ? rawUrl
      : `http://localhost${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
    const method = (nodeReq.method ?? "POST").toUpperCase();
    const bodyText =
      method === "GET" || method === "HEAD"
        ? undefined
        : typeof nodeReq.rawBody === "string"
          ? nodeReq.rawBody
          : Buffer.isBuffer(nodeReq.rawBody)
            ? nodeReq.rawBody.toString("utf8")
            : nodeReq.body !== undefined
              ? JSON.stringify(nodeReq.body)
              : undefined;

    const webReq = new Request(fullUrl, {
      method,
      headers,
      body: bodyText,
    });

    const fetchHandler = createBudgetGuardFetchHandler({
      actions,
      pushAuthToken: process.env.BUDGET_GUARD_PUSH_TOKEN,
      oidcAudience: process.env.BUDGET_GUARD_OIDC_AUDIENCE,
      oidcExpectedEmail: process.env.BUDGET_GUARD_OIDC_EMAIL,
      enableBillingKillswitch,
    });

    const webRes = await fetchHandler(webReq);
    const jsonBody = await webRes.json().catch(() => ({ ok: webRes.ok }));
    maybeRes.status(webRes.status).json(jsonBody);
    return undefined;
  }

  // Eventarc CloudEvent Pub/Sub trigger signature: (cloudEvent)
  return evaluateAndEnforceBudget(eventOrReq, actions, {
    enableBillingKillswitch,
  });
}

/** Starts the Cloud Run HTTP server for `deploy/budget-guard`. */
export function startBudgetGuardServer(options: BudgetGuardServerOptions) {
  const port = options.port ?? Number(process.env.PORT ?? 8080);
  const hostname = options.hostname ?? "0.0.0.0";
  const handler = createBudgetGuardFetchHandler(options);
  return Bun.serve({
    hostname,
    port,
    fetch: handler,
  });
}

if (import.meta.main && !process.env.FUNCTION_TARGET) {
  const pushAuthToken = process.env.BUDGET_GUARD_PUSH_TOKEN?.trim() || undefined;
  const oidcAudience = process.env.BUDGET_GUARD_OIDC_AUDIENCE?.trim() || undefined;
  if (!pushAuthToken && !oidcAudience) {
    throw new Error(
      "BUDGET_GUARD_PUSH_TOKEN or BUDGET_GUARD_OIDC_AUDIENCE is required to start budget-guard server (fail-closed)",
    );
  }
  const actions = createActionsFromEnv(process.env);
  startBudgetGuardServer({
    actions,
    pushAuthToken,
    oidcAudience,
    oidcExpectedEmail: process.env.BUDGET_GUARD_OIDC_EMAIL?.trim() || undefined,
    enableBillingKillswitch: process.env.ENABLE_BILLING_KILLSWITCH === "true",
  });
}
