import { EnvdServer, bootstrapFromTokenFile } from "./index";

const hostname = process.env.HARNESS_ENVD_HOST ?? "127.0.0.1";
const port = Number.parseInt(process.env.HARNESS_ENVD_PORT ?? "49983", 10);
const workspaceDir = process.env.HARNESS_WORKSPACE_DIR ?? "/workspace";
const tokenFile = process.env.HARNESS_ENVD_TOKEN_FILE;
const inlineToken = process.env.HARNESS_ENVD_TOKEN;

const server = tokenFile
  ? await bootstrapFromTokenFile(tokenFile, { hostname, port, workspaceDir })
  : new EnvdServer({
      token:
        inlineToken ??
        (() => {
          throw new Error("Set HARNESS_ENVD_TOKEN_FILE or HARNESS_ENVD_TOKEN");
        })(),
      hostname,
      port,
      workspaceDir,
    });

if (!tokenFile) {
  await server.start();
}

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await server.shutdown();
  process.exit(0);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
