# Bun 1.4.4 fixes CVE-2026-111497 (Brotli decoder out-of-bounds write).
# oven/bun:1.4.4-alpine is Alpine 3.24, which is still in support.
# ---------- sops (SOPS-encrypted secrets.json support; checksum-verified) ----------
FROM oven/bun:1.4.4-alpine AS sops-bin
ARG TARGETARCH=amd64
ARG SOPS_VERSION=3.13.3
RUN set -eu; f="sops-v${SOPS_VERSION}.linux.${TARGETARCH}"; \
    wget -qO "/tmp/$f" "https://github.com/getsops/sops/releases/download/v${SOPS_VERSION}/$f"; \
    wget -qO /tmp/sums "https://github.com/getsops/sops/releases/download/v${SOPS_VERSION}/sops-v${SOPS_VERSION}.checksums.txt"; \
    cd /tmp && grep " $f\$" sums | sha256sum -c - && install -m 0755 "/tmp/$f" /usr/local/bin/sops

# ---------- Stage 1: build the Next.js admin UI ----------
FROM oven/bun:1.4.4-alpine AS web-build
WORKDIR /app
COPY package.json bun.lock* ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/control-plane/package.json packages/control-plane/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/web/package.json apps/web/package.json
RUN bun install --frozen-lockfile
COPY packages/contracts packages/contracts
COPY apps/web apps/web
ENV NODE_ENV=production
RUN bun run --cwd apps/web build

# ---------- Stage 2: install proxy runtime deps ----------
FROM oven/bun:1.4.4-alpine AS server-deps
WORKDIR /app
COPY package.json bun.lock* ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/server/package.json packages/server/package.json
COPY packages/control-plane/package.json packages/control-plane/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/web/package.json apps/web/package.json
RUN bun install --frozen-lockfile --production

# ---------- Stage 3: final runtime ----------
FROM oven/bun:1.4.4-alpine
WORKDIR /app

COPY package.json bun.lock* ./
COPY --from=server-deps /app/node_modules ./node_modules
# Bun's isolated linker keeps each workspace's dependency symlinks beside that
# workspace. The root store alone is not enough for runtime module resolution.
COPY --from=server-deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=server-deps /app/packages/server/node_modules ./packages/server/node_modules
COPY packages/contracts packages/contracts
COPY packages/server packages/server

COPY --from=web-build /app/apps/web/out ./web-static
COPY --from=sops-bin /usr/local/bin/sops /usr/local/bin/sops

RUN mkdir -p /app/config/providers /app/config/models /app/config/templates /app/.storage /app/data \
    && chown -R bun:bun /app/config /app/.storage /app/data

USER bun

# All persistent state (config store, providers/models JSON, secrets) lives
# under /app/data — mount a single volume there. Legacy /app/config and
# /app/.env mounts keep working: they are read as fallbacks and migrated into
# the data dir on first boot.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=9876 \
    MODEL_PROXY_WEB_ROOT=/app/web-static \
    MODEL_PROXY_DATA_DIR=/app/data \
    METRICS_CACHE_DAYS=7 \
    MODEL_PROXY_GC_INTERVAL_SECONDS=60 \
    MODEL_PROXY_SOFT_HEAP_MB=900 \
    BUN_JSC_forceRAMSize=1610612736

# Memory: only the last METRICS_CACHE_DAYS of request metrics stay in RAM; a
# periodic GC hint runs every MODEL_PROXY_GC_INTERVAL_SECONDS and a forced GC
# when RSS > MODEL_PROXY_SOFT_HEAP_MB. BUN_JSC_forceRAMSize makes JSC size its
# heap heuristics for ~1.5 GiB instead of the host's RAM. The hard ceiling is
# the container mem_limit (cgroup OOM kill + restart: unless-stopped).

EXPOSE 9876

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --spider -q http://127.0.0.1:9876/health || exit 1

CMD ["bun", "run", "packages/server/src/cli/main.ts", "--host", "0.0.0.0", "--port", "9876"]
