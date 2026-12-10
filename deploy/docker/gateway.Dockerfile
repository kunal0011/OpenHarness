# Multi-stage slim Alpine image for @harness/gateway (Cloud Run Control Plane)
FROM oven/bun:1-alpine AS builder
WORKDIR /src

# Copy workspace manifests first for deterministic dependency caching
COPY package.json bun.lock tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/extensibility/package.json packages/extensibility/
COPY packages/gateway/package.json packages/gateway/
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/storage/package.json packages/storage/
COPY packages/tools/package.json packages/tools/
COPY packages/channels/package.json packages/channels/
COPY packages/orchestration/package.json packages/orchestration/
COPY packages/cli/package.json packages/cli/
COPY apps/envd/package.json apps/envd/

RUN bun install --frozen-lockfile --ignore-scripts

# Copy workspace source packages required by @harness/gateway
COPY packages/core packages/core
COPY packages/extensibility packages/extensibility
COPY packages/gateway packages/gateway
COPY packages/sandbox packages/sandbox
COPY packages/storage packages/storage
COPY packages/tools packages/tools

# Generate cloud entrypoint and bundle @harness/gateway for minimal runtime footprint
RUN cat <<'EOF' > /src/gateway-cloud-entry.ts
import { GatewayServer } from "@harness/gateway";

const server = new GatewayServer({ cloudMode: true });
await server.start();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await server.stop();
  process.exit(0);
};

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
EOF

RUN bun build /src/gateway-cloud-entry.ts \
  --target=bun \
  --minify \
  --outfile=/out/gateway.js

# Minimal runtime stage (~120-180 MB)
FROM oven/bun:1-alpine AS runtime
WORKDIR /app

RUN addgroup -S harness && adduser -S -G harness -h /home/harness harness

COPY --from=builder --chown=harness:harness /out/gateway.js /app/gateway.js

ENV NODE_ENV=production \
    PORT=8080

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:8080/health'); if (!r.ok) process.exit(1);"

USER harness

CMD ["bun", "run", "/app/gateway.js"]
