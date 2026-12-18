# Multi-stage slim Debian image for Remote Container Spaces (gVisor + harness-envd)
FROM oven/bun:1-slim AS builder
WORKDIR /src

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
COPY apps/desktop/package.json apps/desktop/
COPY apps/envd/package.json apps/envd/
COPY apps/web/package.json apps/web/

RUN bun install --frozen-lockfile --ignore-scripts

COPY packages/core packages/core
COPY packages/sandbox packages/sandbox
COPY packages/tools packages/tools
COPY apps/envd apps/envd

RUN bun build /src/apps/envd/src/entry.ts \
  --target=bun \
  --minify \
  --outfile=/out/harness-envd.js

# Slim Debian runtime stage with dev toolchain, bun, netns-ebpf script, and non-root user
FROM debian:bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

COPY --from=oven/bun:1-slim /usr/local/bin/bun /usr/local/bin/bun
COPY --from=builder /out/harness-envd.js /opt/harness/harness-envd.js
COPY deploy/sandbox/netns-ebpf.sh /opt/harness/netns-ebpf.sh

RUN chmod 0755 /opt/harness/netns-ebpf.sh \
    && groupadd --system harness \
    && useradd --system --gid harness --create-home --home-dir /home/harness --shell /bin/bash harness \
    && mkdir -p /workspace /home/harness/.harness \
    && chown -R harness:harness /workspace /home/harness /opt/harness

ENV HOME=/home/harness \
    HARNESS_WORKSPACE_DIR=/workspace \
    HARNESS_ENVD_HOST=127.0.0.1 \
    HARNESS_ENVD_PORT=49983

WORKDIR /workspace

STOPSIGNAL SIGTERM

USER harness

CMD ["bun", "run", "/opt/harness/harness-envd.js"]
