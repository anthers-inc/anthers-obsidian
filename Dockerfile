# SPDX-License-Identifier: Apache-2.0
#
# The publishing server's image: build the frontend once, ship the runtime the lean way.
#
# ⚠️ The base is pinned to a minor line rather than floated on `1`, following the same rule
# the node bundle states: an unattended restart should pick up patches, never a major whose
# behavior nobody has read. Bump the pin deliberately.
#
# ⚠️ 1.4, not 1.3: the client build now splits (the Mermaid renderer is a lazy chunk),
# and 1.3's HTML entry point wrote a lazy chunk's address into `index.html` instead of the
# app's, leaving a blank page. 1.4 is the bundler the local build uses.
FROM oven/bun:1.4-slim AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM oven/bun:1.4-slim
WORKDIR /app

# ⚠️ `bun` (the runtime) is the only thing that runs here — no package manager, so the
# production install is the builder's node_modules copied forward. The lockfile guarantees
# the copy carries exactly what the build used.
COPY --from=builder /app/build ./build
COPY --from=builder /app/src ./src
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
# The boundary suite reads the sync-side ignore list from the repository root, and the
# image workflow runs that suite inside this stage. The server itself never reads the file.
COPY --from=builder /app/vault-sync-ignore.example ./

# ⭐ The vault stays read-only. The server's one writable directory is `/data`, where slug
# history survives container replacement, so it runs as its own unprivileged user rather
# than root.
RUN mkdir -p /data && chown bun:bun /data

USER bun

ENV VAULT_PATH=/vault \
    SLUG_HISTORY_PATH=/data/slug-history.json \
    PORT=3000
EXPOSE 3000

# /health answers 200 the moment the server is up — the startup parse runs before the
# listener binds, so a green healthcheck means indexes are actually built, not merely booted.
# The image carries no wget or curl; bun's own fetch is the probe instead.
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=5 \
	CMD bun -e "await fetch('http://127.0.0.1:' + (process.env.PORT ?? 3000) + '/health').then((r) => { if (!r.ok) process.exit(1); })" || exit 1

CMD ["bun", "run", "src/server/index.ts"]