import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  EventBus,
  LaneScheduler,
  ModelRegistry,
  SpaceManager,
} from "@harness/core";
import {
  AgentRegistry,
  AppBridgeHost,
  MarketplaceManager,
  TokenVault,
} from "@harness/extensibility";
import { SqliteStore } from "@harness/storage";
import { RoomManager } from "./room-actor";
import { GatewayServer, type RateLimitConfig } from "./server";

export interface CloudGatewayRuntime {
  server: GatewayServer;
  store: SqliteStore;
  tokenVault: TokenVault;
  eventBus: EventBus;
  laneScheduler: LaneScheduler;
  spaceManager: SpaceManager;
  roomManager: RoomManager;
  marketplaceManager: MarketplaceManager;
  agentRegistry: AgentRegistry;
  modelRegistry: ModelRegistry;
  appBridgeHost: AppBridgeHost;
  close: () => Promise<void>;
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
 * Instantiates a Cloud Run hardened {@link GatewayServer} wired with SQLite
 * storage (Litestream-ready), SpaceManager, RoomManager, MarketplaceManager,
 * AgentRegistry, TokenVault, ModelRegistry, and AppBridgeHost from environment variables.
 */
export async function createCloudGatewayFromEnv(
  env: Record<string, string | undefined> = process.env,
): Promise<CloudGatewayRuntime> {
  const stateDir = resolve(env.HARNESS_STATE_DIR ?? "/tmp/harness-gateway");
  const workspaceDir = resolve(env.HARNESS_WORKSPACE_DIR ?? stateDir);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const store = new SqliteStore(join(stateDir, "state.db"));
  const tokenVault = new TokenVault({ dbPath: join(stateDir, "vault.db") });
  const eventBus = new EventBus();
  const laneScheduler = new LaneScheduler({ eventBus });

  try {
    const modelRegistry = new ModelRegistry();
    const spaceManager = new SpaceManager({ store });
    const roomManager = new RoomManager();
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

    const rawToken = env.HARNESS_DAEMON_TOKEN?.trim();
    const daemonToken =
      rawToken && rawToken.length > 0 ? rawToken : undefined;

    const server = new GatewayServer({
      cloudMode: true,
      structuredLogging: true,
      eventBus,
      laneScheduler,
      store,
      modelRegistry,
      marketplaceManager,
      agentRegistry,
      tokenVault,
      appBridgeHost,
      spaceManager,
      roomManager,
      daemonToken,
      corsAllowedOrigins: parseCorsOrigins(env.HARNESS_CORS_ORIGINS),
      rateLimit: parseRateLimitConfig(env),
    });

    const close = async () => {
      await server.gracefulShutdown("Cloud gateway shutting down");
      tokenVault.close();
      laneScheduler.dispose();
      eventBus.clear();
      store.close();
    };

    return {
      server,
      store,
      tokenVault,
      eventBus,
      laneScheduler,
      spaceManager,
      roomManager,
      marketplaceManager,
      agentRegistry,
      modelRegistry,
      appBridgeHost,
      close,
    };
  } catch (err) {
    tokenVault.close();
    laneScheduler.dispose();
    eventBus.clear();
    store.close();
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
