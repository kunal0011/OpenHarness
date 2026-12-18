import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { LanguageModel } from "ai";
import {
  AgentEngine,
  AutoDreamConsolidator,
  EventBus,
  LaneScheduler,
  ModelRegistry,
  SessionRuntimeRegistry,
  SharedArtifactManager,
  SpaceManager,
  TaskRegistry,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  TokenVault,
} from "@harness/extensibility";
import {
  ApprovalPolicyEngine,
  CloudRunJobProvider,
  GceSpotGvisorProvider,
  GcpCloudRunJobClient,
  GcpComputeSpotClient,
  PathGuard,
  PermissionEngine,
  classifyPath,
  createEnvdWssExecClient,
  type GcsSyncClient,
  type GcsSyncOptions,
  type PermissionGrantRecord,
  type PermissionGrantStoreLike,
} from "@harness/sandbox";
import {
  FileTime,
  ProcessManager,
  ResultOffloader,
  StreamingToolExecutor,
  ToolRegistry,
  createBuiltinTools,
} from "@harness/tools";
import {
  CheckpointManager,
  CloudStorageAdapter,
  LocalSqliteStorageAdapter,
  RestFirestoreClient,
  RestGcsBucket,
  SqliteStore,
  type FirestoreClientLike,
  type GcsBucketLike,
  type StorageAdapter,
} from "@harness/storage";
import {
  AuthMiddleware,
  UnauthorizedError,
  isValidAgentCapabilityRole,
  type VerifiedJwtClaims,
} from "./auth-middleware";
import { createFirebaseJwtVerifier } from "./firebase-auth";
import { FirestoreQuotaStore, QuotaManager } from "./quota-manager";
import { StripeBillingService } from "./stripe-billing";
import { CronScheduler } from "./cron";
import { PairingManager } from "./pairing";
import { RoomManager } from "./room-actor";
import { GatewayServer, type RateLimitConfig } from "./server";

/** Error thrown when mandatory Cloud Run auth or storage env vars are missing. */
export class CloudGatewayConfigError extends Error {
  readonly missing: readonly string[];

  constructor(message: string, missing: readonly string[] = []) {
    super(message);
    this.name = "CloudGatewayConfigError";
    this.missing = [...missing];
  }
}

export interface CloudGatewayRuntime {
  server: GatewayServer;
  engine: AgentEngine;
  store?: SqliteStore;
  storageAdapter: StorageAdapter;
  authMiddleware?: AuthMiddleware;
  tokenVault: TokenVault;
  eventBus: EventBus;
  laneScheduler: LaneScheduler;
  taskRegistry: TaskRegistry;
  checkpointManager: CheckpointManager;
  pairingManager: PairingManager;
  cronScheduler: CronScheduler;
  sharedArtifactManager: SharedArtifactManager;
  autoDreamConsolidator: AutoDreamConsolidator;
  sessionRuntimeRegistry: SessionRuntimeRegistry;
  spaceManager: SpaceManager;
  roomManager: RoomManager;
  marketplaceManager: MarketplaceManager;
  agentRegistry: AgentRegistry;
  modelRegistry: ModelRegistry;
  appBridgeHost: AppBridgeHost;
  gceSpotProvider?: GceSpotGvisorProvider;
  cloudRunJobProvider?: CloudRunJobProvider;
  close: () => Promise<void>;
}

export interface CreateCloudGatewayOverrides {
  model?: LanguageModel;
  modelRegistry?: ModelRegistry;
  firestore?: FirestoreClientLike;
  gcs?: GcsBucketLike;
  storageAdapter?: StorageAdapter;
  verifyJwt?: (token: string) => Promise<VerifiedJwtClaims>;
  fetchFn?: typeof fetch;
}

const APP_CONFIG_ALIASES: Record<string, string> = {
  daemonToken: "HARNESS_DAEMON_TOKEN",
  jwtSecret: "HARNESS_JWT_SECRET",
  jwtIssuer: "HARNESS_JWT_ISSUER",
  jwtAudience: "HARNESS_JWT_AUDIENCE",
  tokenVaultKey: "HARNESS_TOKEN_VAULT_KEY",
  storageMode: "HARNESS_STORAGE_MODE",
  firestoreProjectId: "HARNESS_FIRESTORE_PROJECT_ID",
  gcpProjectId: "GCP_PROJECT_ID",
  firestoreDatabaseId: "HARNESS_FIRESTORE_DATABASE_ID",
  firestorePrefix: "HARNESS_FIRESTORE_PREFIX",
  gcsBucket: "HARNESS_GCS_BUCKET",
  gcsPrefix: "HARNESS_GCS_PREFIX",
  stateDir: "HARNESS_STATE_DIR",
  workspaceDir: "HARNESS_WORKSPACE_DIR",
  model: "HARNESS_MODEL",
  modelId: "HARNESS_MODEL",
  gceZone: "HARNESS_GCE_ZONE",
  gcpZone: "GCP_ZONE",
  gceInstanceName: "HARNESS_GCE_INSTANCE_NAME",
  envdUrl: "HARNESS_ENVD_URL",
  envdToken: "HARNESS_ENVD_TOKEN",
  defaultSpaceId: "HARNESS_DEFAULT_SPACE_ID",
  cloudRunRegion: "HARNESS_CLOUD_RUN_REGION",
  gcpRegion: "GCP_REGION",
  cloudRunJobName: "HARNESS_CLOUD_RUN_JOB_NAME",
  port: "PORT",
  trustProxy: "HARNESS_TRUST_PROXY",
  uiCapabilityToken: "HARNESS_UI_CAP_TOKEN",
  uiCapToken: "HARNESS_UI_CAP_TOKEN",
  corsAllowedOrigins: "HARNESS_CORS_ORIGINS",
  corsOrigins: "HARNESS_CORS_ORIGINS",
  rateLimitMax: "HARNESS_RATE_LIMIT_MAX",
  rateLimitWindowMs: "HARNESS_RATE_LIMIT_WINDOW_MS",
  firebaseProjectId: "HARNESS_FIREBASE_PROJECT_ID",
  requireEmailVerified: "HARNESS_REQUIRE_EMAIL_VERIFIED",
  stripeSecretKey: "HARNESS_STRIPE_SECRET_KEY",
  stripeWebhookSecret: "HARNESS_STRIPE_WEBHOOK_SECRET",
  defaultBillingPlan: "HARNESS_DEFAULT_BILLING_PLAN",
};

function stringifyConfigValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry) => entry.length > 0);
    return items.length > 0 ? items.join(",") : undefined;
  }
  return undefined;
}

function resolveCloudEnv(
  rawEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...rawEnv };
  const rawJson = rawEnv.HARNESS_APP_CONFIG_JSON?.trim();
  if (!rawJson) {
    return merged;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new CloudGatewayConfigError(
      `Invalid HARNESS_APP_CONFIG_JSON: ${err instanceof Error ? err.message : String(err)}`,
      ["HARNESS_APP_CONFIG_JSON"],
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudGatewayConfigError(
      "Invalid HARNESS_APP_CONFIG_JSON: expected a JSON object.",
      ["HARNESS_APP_CONFIG_JSON"],
    );
  }
  for (const [rawKey, rawVal] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    const targetKey = APP_CONFIG_ALIASES[rawKey] ?? rawKey;
    const strVal = stringifyConfigValue(rawVal);
    if (strVal !== undefined) {
      merged[targetKey] = strVal;
    }
  }
  return merged;
}

function parseCorsOrigins(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const origins = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return origins.length > 0 ? origins : undefined;
}

function parseRateLimitConfig(
  env: Record<string, string | undefined>,
): RateLimitConfig | undefined {
  const rawMax = env.HARNESS_RATE_LIMIT_MAX;
  if (!rawMax) return undefined;
  const maxRequests = Number.parseInt(rawMax, 10);
  if (!Number.isFinite(maxRequests) || maxRequests < 1) {
    return undefined;
  }
  const rawWindow = env.HARNESS_RATE_LIMIT_WINDOW_MS;
  const parsedWindow = rawWindow ? Number.parseInt(rawWindow, 10) : 60_000;
  const windowMs =
    Number.isFinite(parsedWindow) && parsedWindow >= 100
      ? parsedWindow
      : 60_000;
  return { maxRequests, windowMs };
}

/**
 * Verifies an HS256 JWT signed with `HARNESS_JWT_SECRET` using strict header
 * algorithm enforcement (`alg === "HS256"`), constant-time HMAC comparison,
 * required `exp` check, optional `nbf`, and optional `iss`/`aud` validation.
 */
function createHs256JwtVerifier(
  secret: string,
  options: { issuer?: string; audience?: string } = {},
): (token: string) => Promise<VerifiedJwtClaims> {
  return async (token: string): Promise<VerifiedJwtClaims> => {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new UnauthorizedError("Malformed JWT");
    }
    const [headerB64, payloadB64, sigB64] = parts;

    let header: Record<string, unknown>;
    try {
      const parsedHeader: unknown = JSON.parse(
        Buffer.from(headerB64, "base64url").toString("utf8"),
      );
      if (
        !parsedHeader ||
        typeof parsedHeader !== "object" ||
        Array.isArray(parsedHeader)
      ) {
        throw new UnauthorizedError("Invalid JWT header");
      }
      header = parsedHeader as Record<string, unknown>;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError("Malformed JWT header");
    }

    if (header.alg !== "HS256") {
      throw new UnauthorizedError(
        `Unsupported JWT algorithm: ${String(header.alg ?? "none")}`,
      );
    }

    const expectedSig = createHmac("sha256", secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const providedSig = Buffer.from(sigB64, "base64url");
    if (
      expectedSig.length !== providedSig.length ||
      !timingSafeEqual(expectedSig, providedSig)
    ) {
      throw new UnauthorizedError("Invalid JWT signature");
    }

    let rawClaims: Record<string, unknown>;
    try {
      const parsedPayload: unknown = JSON.parse(
        Buffer.from(payloadB64, "base64url").toString("utf8"),
      );
      if (
        !parsedPayload ||
        typeof parsedPayload !== "object" ||
        Array.isArray(parsedPayload)
      ) {
        throw new UnauthorizedError("Invalid JWT payload");
      }
      rawClaims = parsedPayload as Record<string, unknown>;
    } catch (err) {
      if (err instanceof UnauthorizedError) throw err;
      throw new UnauthorizedError("Malformed JWT payload");
    }

    if (typeof rawClaims.sub !== "string" || !rawClaims.sub.trim()) {
      throw new UnauthorizedError("JWT missing sub claim");
    }

    if (typeof rawClaims.exp !== "number" || !Number.isFinite(rawClaims.exp)) {
      throw new UnauthorizedError("JWT missing required numeric exp claim");
    }
    const expiresAtMs =
      rawClaims.exp < 1e12 ? rawClaims.exp * 1000 : rawClaims.exp;
    if (expiresAtMs <= Date.now()) {
      throw new UnauthorizedError("JWT expired");
    }

    if (rawClaims.nbf !== undefined) {
      if (typeof rawClaims.nbf !== "number" || !Number.isFinite(rawClaims.nbf)) {
        throw new UnauthorizedError("JWT has invalid nbf claim");
      }
      const notBeforeMs =
        rawClaims.nbf < 1e12 ? rawClaims.nbf * 1000 : rawClaims.nbf;
      if (notBeforeMs > Date.now()) {
        throw new UnauthorizedError("JWT not yet valid");
      }
    }

    if (options.issuer && rawClaims.iss !== options.issuer) {
      throw new UnauthorizedError("JWT issuer mismatch");
    }

    if (options.audience) {
      const aud = rawClaims.aud;
      const matchesAud =
        aud === options.audience ||
        (Array.isArray(aud) && aud.includes(options.audience));
      if (!matchesAud) {
        throw new UnauthorizedError("JWT audience mismatch");
      }
    }

    let agentRole: VerifiedJwtClaims["agentRole"];
    if (rawClaims.agentRole !== undefined && rawClaims.agentRole !== null) {
      if (!isValidAgentCapabilityRole(rawClaims.agentRole)) {
        throw new UnauthorizedError("JWT has invalid agentRole claim");
      }
      agentRole = rawClaims.agentRole;
    }

    return {
      sub: rawClaims.sub,
      ...(typeof rawClaims.email === "string" ? { email: rawClaims.email } : {}),
      ...(typeof rawClaims.iss === "string" ? { iss: rawClaims.iss } : {}),
      ...(typeof rawClaims.aud === "string" || Array.isArray(rawClaims.aud)
        ? { aud: rawClaims.aud as string | string[] }
        : {}),
      exp: rawClaims.exp,
      ...(typeof rawClaims.nbf === "number" ? { nbf: rawClaims.nbf } : {}),
      ...(agentRole !== undefined ? { agentRole } : {}),
    };
  };
}

const MAX_SYNC_FILES = 10_000;
const MAX_SYNC_BYTES = 50 * 1024 * 1024;

function isSubPath(rootReal: string, candidate: string): boolean {
  const rel = relative(rootReal, candidate);
  return (
    rel !== "" &&
    !rel.startsWith("..") &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/**
 * Real GCS workspace pack sync client backed by `RestGcsBucket` / `GcsBucketLike`.
 * Serializes non-excluded workspace files into a gzipped pack at
 * `spaces/<spaceId>/workspace-pack.json.gz` with traversal/symlink validation.
 */
export function createGcsWorkspaceSyncClient(
  gcs: GcsBucketLike,
  options: { prefix?: string } = {},
): GcsSyncClient {
  const prefix = (options.prefix ?? "spaces").replace(/^\/+|\/+$/g, "");
  const packKeyFor = (spaceId: string) =>
    `${prefix}/${encodeURIComponent(spaceId)}/workspace-pack.json.gz`;

  return {
    async pullWorkspacePack(
      _gcsBucket: string,
      spaceId: string,
      workspaceDir: string,
      _opts?: GcsSyncOptions,
    ): Promise<void> {
      const packed = await gcs.downloadObject(packKeyFor(spaceId));
      if (!packed || packed.byteLength === 0) {
        return;
      }
      const rawJson = Buffer.from(Bun.gunzipSync(new Uint8Array(packed))).toString("utf8");
      const parsed = JSON.parse(rawJson) as {
        version?: number;
        files?: Array<{ path?: string; contentBase64?: string }>;
      };
      if (!Array.isArray(parsed.files)) {
        return;
      }
      await mkdir(workspaceDir, { recursive: true });
      const rootReal = await realpath(resolve(workspaceDir));
      let totalBytes = 0;
      let written = 0;
      for (const entry of parsed.files) {
        if (written >= MAX_SYNC_FILES) break;
        if (
          typeof entry.path !== "string" ||
          typeof entry.contentBase64 !== "string"
        ) {
          continue;
        }
        const rel = entry.path.replace(/^\/+/, "");
        if (!rel || isAbsolute(rel) || rel.split("/").includes("..")) {
          continue;
        }
        const target = resolve(rootReal, rel);
        if (!isSubPath(rootReal, target)) {
          continue;
        }
        const check = classifyPath(target, rootReal);
        if (check.zone === "protected" || check.zone === "outside_workspace") {
          continue;
        }
        const data = Buffer.from(entry.contentBase64, "base64");
        totalBytes += data.byteLength;
        if (totalBytes > MAX_SYNC_BYTES) {
          throw new Error(
            `GCS workspace pack exceeds maximum unpacked byte limit (${MAX_SYNC_BYTES})`,
          );
        }
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, data);
        written += 1;
      }
    },

    async pushWorkspacePack(
      _gcsBucket: string,
      spaceId: string,
      workspaceDir: string,
      opts?: GcsSyncOptions,
    ): Promise<void> {
      const rootReal = await realpath(resolve(workspaceDir));
      const glob = new Bun.Glob("**/*");
      const files: Array<{ path: string; contentBase64: string }> = [];
      let totalBytes = 0;

      for await (const rel of glob.scan({
        cwd: rootReal,
        dot: true,
        onlyFiles: true,
      })) {
        if (files.length >= MAX_SYNC_FILES) break;
        const posixRel = rel.split(sep).join("/");
        const parts = posixRel.split("/");
        if (parts.includes("node_modules")) continue;
        if (parts.includes(".git") && !opts?.includeShadowGit) continue;

        const fullPath = resolve(rootReal, posixRel);
        let realTarget: string;
        try {
          realTarget = await realpath(fullPath);
        } catch {
          continue;
        }
        if (!isSubPath(rootReal, realTarget)) continue;
        const check = classifyPath(realTarget, rootReal);
        if (check.zone === "protected" || check.zone === "outside_workspace") {
          continue;
        }
        const fileStat = await stat(realTarget).catch(() => null);
        if (!fileStat || !fileStat.isFile()) continue;
        if (totalBytes + fileStat.size > MAX_SYNC_BYTES) continue;

        const bytes = await readFile(realTarget);
        totalBytes += bytes.byteLength;
        files.push({
          path: posixRel,
          contentBase64: bytes.toString("base64"),
        });
      }

      const manifest = JSON.stringify({
        version: 1,
        spaceId,
        createdAt: Date.now(),
        files,
      });
      const compressed = Bun.gzipSync(Buffer.from(manifest, "utf8"));
      await gcs.uploadObject(packKeyFor(spaceId), compressed, {
        contentType: "application/gzip",
        metadata: {
          spaceId,
          fileCount: String(files.length),
        },
      });
    },
  };
}

/**
 * Instantiates a Cloud Run hardened {@link GatewayServer} wired with
 * `AgentEngine`, `AuthMiddleware`, `CloudStorageAdapter` (`RestFirestoreClient`
 * + `RestGcsBucket`), `GcpComputeSpotClient` / `GcpCloudRunJobClient`,
 * `SpaceManager`, `RoomManager`, `MarketplaceManager`, `AgentRegistry`,
 * `TokenVault`, `ModelRegistry`, and `AppBridgeHost`.
 *
 * Fails fast with {@link CloudGatewayConfigError} when required cloud auth or
 * storage configuration is missing (fail closed).
 */
export async function createCloudGatewayFromEnv(
  rawEnv: Record<string, string | undefined> = process.env,
  overrides: CreateCloudGatewayOverrides = {},
): Promise<CloudGatewayRuntime> {
  const env = resolveCloudEnv(rawEnv);
  const rawToken = env.HARNESS_DAEMON_TOKEN?.trim();
  const daemonToken =
    rawToken && rawToken.length > 0 ? rawToken : undefined;
  const jwtSecret = env.HARNESS_JWT_SECRET?.trim();
  const jwtIssuer = env.HARNESS_JWT_ISSUER?.trim() || undefined;
  const jwtAudience = env.HARNESS_JWT_AUDIENCE?.trim() || undefined;
  const firebaseProjectId = env.HARNESS_FIREBASE_PROJECT_ID?.trim() || undefined;
  const requireEmailVerified =
    env.HARNESS_REQUIRE_EMAIL_VERIFIED === "1" ||
    env.HARNESS_REQUIRE_EMAIL_VERIFIED === "true";

  const hs256Verifier = jwtSecret
    ? createHs256JwtVerifier(jwtSecret, {
        issuer: jwtIssuer,
        audience: jwtAudience,
      })
    : undefined;
  const firebaseVerifier = firebaseProjectId
    ? createFirebaseJwtVerifier({
        projectId: firebaseProjectId,
        requireEmailVerified,
        fetchFn: overrides.fetchFn,
      })
    : undefined;

  const verifyJwt =
    overrides.verifyJwt ??
    (firebaseVerifier && hs256Verifier
      ? async (token: string): Promise<VerifiedJwtClaims> => {
          try {
            return await firebaseVerifier(token);
          } catch {
            return await hs256Verifier(token);
          }
        }
      : firebaseVerifier ?? hs256Verifier);

  // Fail closed: Cloud gateway MUST have authentication configured
  if (!daemonToken && !verifyJwt) {
    throw new CloudGatewayConfigError(
      "Cloud gateway requires authentication: set HARNESS_DAEMON_TOKEN, HARNESS_JWT_SECRET, or HARNESS_FIREBASE_PROJECT_ID (or provide overrides.verifyJwt).",
      ["HARNESS_DAEMON_TOKEN|HARNESS_JWT_SECRET|HARNESS_FIREBASE_PROJECT_ID"],
    );
  }

  const tokenVaultKey = env.HARNESS_TOKEN_VAULT_KEY?.trim();
  if (!tokenVaultKey) {
    throw new CloudGatewayConfigError(
      "Cloud gateway requires HARNESS_TOKEN_VAULT_KEY for TokenVault AES-256-GCM encryption.",
      ["HARNESS_TOKEN_VAULT_KEY"],
    );
  }

  const storageMode = (env.HARNESS_STORAGE_MODE ?? "cloud").trim().toLowerCase();
  const gcpProjectId = (
    env.HARNESS_FIRESTORE_PROJECT_ID ??
    env.GCP_PROJECT_ID ??
    env.GOOGLE_CLOUD_PROJECT
  )?.trim();
  const gcsBucketName = env.HARNESS_GCS_BUCKET?.trim();

  if (
    storageMode !== "sqlite" &&
    !overrides.storageAdapter &&
    !(overrides.firestore && overrides.gcs)
  ) {
    const missing: string[] = [];
    if (!gcpProjectId) missing.push("HARNESS_FIRESTORE_PROJECT_ID (or GCP_PROJECT_ID)");
    if (!gcsBucketName) missing.push("HARNESS_GCS_BUCKET");
    if (missing.length > 0) {
      throw new CloudGatewayConfigError(
        `Cloud gateway missing required GCP storage configuration: ${missing.join(", ")}. Set HARNESS_STORAGE_MODE=sqlite only for local dev.`,
        missing,
      );
    }
  }

  const stateDir = resolve(
    env.HARNESS_STATE_DIR?.trim() || join(tmpdir(), "harness-gateway"),
  );
  const workspaceDir = resolve(
    env.HARNESS_WORKSPACE_DIR?.trim() ||
      join(tmpdir(), "harness-cloud-workspaces"),
  );
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const store =
    storageMode === "sqlite" && !overrides.storageAdapter
      ? new SqliteStore(join(stateDir, "state.db"))
      : undefined;
  const tokenVault = new TokenVault({
    dbPath: join(stateDir, "vault.db"),
    encryptionKey: tokenVaultKey,
  });
  const eventBus = new EventBus();
  const laneScheduler = new LaneScheduler({ eventBus });
  const sessionRuntimeRegistry = new SessionRuntimeRegistry();

  try {
    let storageAdapter: StorageAdapter;
    let gcsBucketClient: GcsBucketLike | undefined;
    let firestoreClient: FirestoreClientLike | undefined;
    if (overrides.storageAdapter) {
      storageAdapter = overrides.storageAdapter;
    } else if (storageMode === "sqlite" && store) {
      storageAdapter = new LocalSqliteStorageAdapter(store);
    } else {
      const firestore =
        overrides.firestore ??
        new RestFirestoreClient({
          projectId: gcpProjectId!,
          databaseId: env.HARNESS_FIRESTORE_DATABASE_ID?.trim() || "(default)",
          fetchFn: overrides.fetchFn,
        });
      firestoreClient = firestore;
      const gcs =
        overrides.gcs ??
        new RestGcsBucket({
          bucketName: gcsBucketName!,
          fetchFn: overrides.fetchFn,
        });
      gcsBucketClient = gcs;
      storageAdapter = new CloudStorageAdapter({
        firestore,
        gcs,
        collectionPrefix: env.HARNESS_FIRESTORE_PREFIX?.trim() || undefined,
        gcsPrefix: env.HARNESS_GCS_PREFIX?.trim() || undefined,
      });
    }
    if (!gcsBucketClient && overrides.gcs) {
      gcsBucketClient = overrides.gcs;
    } else if (!gcsBucketClient && gcsBucketName) {
      gcsBucketClient = new RestGcsBucket({
        bucketName: gcsBucketName,
        fetchFn: overrides.fetchFn,
      });
    }

    const taskRegistry = new TaskRegistry({ store: storageAdapter, eventBus });
    const modelRegistry = overrides.modelRegistry ?? new ModelRegistry();
    const spaceManager = new SpaceManager({ store: storageAdapter });
    const roomManager = new RoomManager({ stateStore: storageAdapter });
    const checkpointManager = new CheckpointManager({
      store: storageAdapter,
      laneScheduler,
      eventBus,
      workspaceDir,
    });
    const pairingManager = new PairingManager({ store: storageAdapter });
    const sharedArtifactManager = new SharedArtifactManager({
      store: storageAdapter,
    });
    const autoDreamConsolidator = new AutoDreamConsolidator({
      stateDir,
      workspaceDir,
      artifactManager: sharedArtifactManager,
      eventBus,
      distributedLock: storageAdapter,
    });
    const authMiddleware = verifyJwt
      ? new AuthMiddleware({ verifyJwt, spaceManager })
      : undefined;

    const marketplaceManager = new MarketplaceManager({
      stateDir,
      workspaceDir,
      tokenVault,
    });
    const installedPlugins = await marketplaceManager.listInstalled();
    const agentRegistry = new AgentRegistry();
    agentRegistry.discover({
      workspaceDir,
      userDir: join(stateDir, "agents"),
      pluginDirs: installedPlugins.map((p) => ({
        pluginId: p.pluginId,
        dir: p.installPath,
      })),
    });
    const appBridgeHost = new AppBridgeHost({});

    const fileTime = new FileTime();
    const resultOffloader = new ResultOffloader({
      offloadDir: join(stateDir, "tool-results"),
    });
    const processManager = new ProcessManager();
    const pathGuard = new PathGuard();
    const permissionEngine = new PermissionEngine();
    let grantStore: PermissionGrantStoreLike;
    if (store) {
      grantStore = store;
    } else {
      const cachedGrants = new Map<string, PermissionGrantRecord>();
      try {
        const initialGrants = await storageAdapter.listPermissionGrants();
        for (const grant of initialGrants) {
          cachedGrants.set(grant.id, grant as PermissionGrantRecord);
        }
      } catch {
        // Best-effort initial grant hydration
      }
      grantStore = {
        upsertPermissionGrant(input) {
          const id = input.id ?? crypto.randomUUID();
          const record: PermissionGrantRecord = {
            id,
            sessionId: input.sessionId ?? null,
            agentId: input.agentId ?? null,
            toolPattern: input.toolPattern,
            scope: input.scope,
            decision: input.decision,
            createdAt: input.createdAt ?? Date.now(),
            expiresAt: input.expiresAt ?? null,
          };
          cachedGrants.set(id, record);
          const storageScope =
            record.scope === "allow_prefix"
              ? "allow_tool_prefix"
              : record.scope === "allow_workspace"
                ? "allow_session"
                : record.scope;
          void Promise.resolve(
            storageAdapter.upsertPermissionGrant({
              id,
              sessionId: record.sessionId,
              agentId: record.agentId,
              toolPattern: record.toolPattern,
              scope: storageScope,
              decision: record.decision,
              createdAt: record.createdAt,
              expiresAt: record.expiresAt,
            }),
          ).catch(() => {});
          return record;
        },
        listPermissionGrants(filter) {
          return Array.from(cachedGrants.values()).filter((g) => {
            if (
              filter?.sessionId !== undefined &&
              g.sessionId !== null &&
              g.sessionId !== filter.sessionId
            ) {
              return false;
            }
            if (
              filter?.agentId !== undefined &&
              g.agentId !== null &&
              g.agentId !== filter.agentId
            ) {
              return false;
            }
            return true;
          });
        },
        revokePermissionGrant(id) {
          const existed = cachedGrants.delete(id);
          void Promise.resolve(storageAdapter.revokePermissionGrant(id)).catch(
            () => {},
          );
          return existed;
        },
        clearSessionGrants(sessionId) {
          let removed = 0;
          for (const [id, grant] of cachedGrants.entries()) {
            if (grant.sessionId === sessionId) {
              cachedGrants.delete(id);
              removed += 1;
            }
          }
          void Promise.resolve(storageAdapter.clearSessionGrants(sessionId)).catch(
            () => {},
          );
          return removed;
        },
      };
    }

    const approvalPolicy = new ApprovalPolicyEngine({
      permissionEngine,
      grantStore,
      eventBus,
      pathGuard,
      workspaceDir,
      sandboxActive: true,
      initialMode: "manual",
    });
    const toolRegistry = new ToolRegistry();
    toolRegistry.registerAll(
      createBuiltinTools({
        registry: toolRegistry,
        fileTime,
        resultOffloader,
        processManager,
        sandboxRequired: true,
        evaluateCodePermission: (tool, args, ceiling) =>
          approvalPolicy.evaluate({
            tool,
            args,
            ceiling,
            sessionId: "execute_code",
            agentId: "default",
            workspaceDir,
          }),
      }),
    );

    const engine = new AgentEngine({
      model: overrides.model,
      modelId: env.HARNESS_MODEL?.trim() || undefined,
      modelRegistry,
      eventBus,
      laneScheduler,
      sessionRuntimeRegistry,
      notificationQueue: taskRegistry.notificationQueue,
      store: storageAdapter,
      toolRegistry,
      approvalMode: approvalPolicy.getMode(),
      workspaceDir,
      createToolExecutor: (opts) =>
        new StreamingToolExecutor({
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          workspaceDir: opts.workspaceDir,
          registry: (opts.toolRegistry as ToolRegistry | undefined) ?? toolRegistry,
          abortSignal: opts.abortSignal,
          permissionCeiling: opts.permissionCeiling,
          agentDepth: opts.agentDepth,
          parentSessionId: opts.parentSessionId,
          parentItemId: opts.parentItemId,
          eventBus: opts.eventBus,
          evaluatePermission: (tool, args, ceiling) =>
            approvalPolicy.evaluate({
              tool,
              args,
              ceiling,
              sessionId: opts.sessionId,
              agentId: opts.parentSessionId ? opts.sessionId : "default",
              workspaceDir: opts.workspaceDir,
            }),
          requestInteractiveApproval: opts.requestInteractiveApproval,
        }),
    });

    const cronScheduler = new CronScheduler({
      laneScheduler,
      agentEngine: engine,
      eventBus,
      store: storageAdapter,
      taskRegistry,
    });
    await cronScheduler.hydrateFromStoreAsync();

    // Optional GCP Spot gVisor & Cloud Run Job execution providers (`E14-S05`, `E14-S07`)
    const gceZone = (env.HARNESS_GCE_ZONE ?? env.GCP_ZONE)?.trim();
    const gceInstanceName = env.HARNESS_GCE_INSTANCE_NAME?.trim() || "harness-sandbox-spot";
    let gceSpotProvider: GceSpotGvisorProvider | undefined;
    if (gcpProjectId && gceZone && gcsBucketName) {
      const computeClient = new GcpComputeSpotClient({
        projectId: gcpProjectId,
        zone: gceZone,
        instanceName: gceInstanceName,
        sourceInstanceTemplate: env.HARNESS_GCE_INSTANCE_TEMPLATE?.trim() || undefined,
        fetchFn: overrides.fetchFn,
      });
      const envdUrl = env.HARNESS_ENVD_URL?.trim() || "ws://127.0.0.1:49983";
      const envdToken = env.HARNESS_ENVD_TOKEN?.trim() || daemonToken || "";
      const gcsSyncClient = gcsBucketClient
        ? createGcsWorkspaceSyncClient(gcsBucketClient, {
            prefix: env.HARNESS_GCS_PREFIX?.trim() || undefined,
          })
        : {
            async pullWorkspacePack() {},
            async pushWorkspacePack() {},
          };
      gceSpotProvider = new GceSpotGvisorProvider({
        projectId: gcpProjectId,
        zone: gceZone,
        instanceName: gceInstanceName,
        gcsBucket: gcsBucketName,
        spaceId: env.HARNESS_DEFAULT_SPACE_ID?.trim() || "default",
        workspaceDir,
        gceClient: computeClient,
        gcsSyncClient,
        envdExecClient: createEnvdWssExecClient({
          url: envdUrl,
          token: envdToken,
        }),
      });
    }

    const cloudRunRegion = (
      env.HARNESS_CLOUD_RUN_REGION ?? env.GCP_REGION
    )?.trim();
    const cloudRunJobName = env.HARNESS_CLOUD_RUN_JOB_NAME?.trim() || "harness-batch-job";
    let cloudRunJobProvider: CloudRunJobProvider | undefined;
    if (gcpProjectId && cloudRunRegion) {
      const runJobClient = new GcpCloudRunJobClient({
        projectId: gcpProjectId,
        region: cloudRunRegion,
        jobName: cloudRunJobName,
        fetchFn: overrides.fetchFn,
      });
      cloudRunJobProvider = new CloudRunJobProvider({
        client: runJobClient,
        projectId: gcpProjectId,
        region: cloudRunRegion,
        jobName: cloudRunJobName,
      });
    }

    const parsedPort =
      env.PORT !== undefined ? Number.parseInt(env.PORT, 10) : undefined;
    const trustProxy =
      env.HARNESS_TRUST_PROXY === "1" || env.HARNESS_TRUST_PROXY === "true";
    const rawDefaultPlan = env.HARNESS_DEFAULT_BILLING_PLAN?.trim();
    const defaultPlan =
      rawDefaultPlan === "pro" || rawDefaultPlan === "team"
        ? rawDefaultPlan
        : "free";
    const quotaStore = firestoreClient
      ? new FirestoreQuotaStore(firestoreClient, {
          collectionPrefix: env.HARNESS_FIRESTORE_PREFIX?.trim() || undefined,
        })
      : undefined;
    const quotaManager = new QuotaManager({
      ...(quotaStore ? { store: quotaStore } : {}),
      defaultPlan,
    });
    const stripeWebhookSecret = env.HARNESS_STRIPE_WEBHOOK_SECRET?.trim();
    const stripeBilling = stripeWebhookSecret
      ? new StripeBillingService(quotaManager, {
          webhookSecret: stripeWebhookSecret,
          apiSecretKey: env.HARNESS_STRIPE_SECRET_KEY?.trim() || undefined,
          fetchFn: overrides.fetchFn,
        })
      : undefined;

    const server = new GatewayServer({
      cloudMode: true,
      trustProxy,
      ...(parsedPort !== undefined && Number.isFinite(parsedPort)
        ? { port: parsedPort }
        : {}),
      structuredLogging: true,
      eventBus,
      laneScheduler,
      agentEngine: engine,
      toolRegistry,
      approvalPolicy,
      workspaceDir,
      fileTime,
      ...(store ? { store } : {}),
      storageAdapter,
      authMiddleware,
      taskRegistry,
      checkpointManager,
      pairing: pairingManager,
      cronScheduler,
      modelRegistry,
      marketplaceManager,
      agentRegistry,
      tokenVault,
      quotaManager,
      ...(stripeBilling ? { stripeBilling } : {}),
      appBridgeHost,
      spaceManager,
      roomManager,
      daemonToken,
      uiCapabilityToken: env.HARNESS_UI_CAP_TOKEN?.trim() || undefined,
      corsAllowedOrigins: parseCorsOrigins(env.HARNESS_CORS_ORIGINS),
      rateLimit: parseRateLimitConfig(env),
      ...(gceSpotProvider ? { spaceSandboxOptions: { gceSpotProvider } } : {}),
    });

    const close = async () => {
      await server.gracefulShutdown("Cloud gateway shutting down");
      tokenVault.close();
      laneScheduler.dispose();
      eventBus.clear();
      store?.close();
    };

    return {
      server,
      engine,
      ...(store ? { store } : {}),
      storageAdapter,
      authMiddleware,
      tokenVault,
      eventBus,
      laneScheduler,
      taskRegistry,
      checkpointManager,
      pairingManager,
      cronScheduler,
      sharedArtifactManager,
      autoDreamConsolidator,
      sessionRuntimeRegistry,
      spaceManager,
      roomManager,
      marketplaceManager,
      agentRegistry,
      modelRegistry,
      appBridgeHost,
      gceSpotProvider,
      cloudRunJobProvider,
      close,
    };
  } catch (err) {
    tokenVault.close();
    laneScheduler.dispose();
    eventBus.clear();
    store?.close();
    throw err;
  }
}

if (import.meta.main) {
  const runtime = await createCloudGatewayFromEnv(process.env);
  await runtime.server.start();

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await runtime.close();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
