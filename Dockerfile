# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app

# npm ci invokes node-gyp for better-sqlite3 even with bundled prebuilds.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json patch-deps.cjs ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY .agents/skills/babysit-contribution ./.agents/skills/babysit-contribution
RUN npm run build && npm prune --omit=dev

# Relocate the complete native Codex bundle to a stable system path. The CLI
# resolves Bubblewrap, rg, and its code-mode host relative to this layout;
# copying only bin/codex makes every shared-mode sandbox launch fail.
RUN node -e "const fs=require('fs');const path=require('path');const arch=process.arch==='arm64'?'arm64':'x64';const triple=arch==='arm64'?'aarch64-unknown-linux-musl':'x86_64-unknown-linux-musl';const pkg=require.resolve('@openai/codex-linux-'+arch+'/package.json');fs.cpSync(path.join(path.dirname(pkg),'vendor',triple),'/app/codex-runtime',{recursive:true})" \
    && chmod 0555 /app/codex-runtime/bin/* /app/codex-runtime/codex-path/* /app/codex-runtime/codex-resources/bwrap

FROM node:22-bookworm-slim AS runtime

ARG TARGETARCH
ARG VERSION=dev
ARG REVISION=unknown
ARG OPENCODE_VERSION=2.0.31
ARG ANTIGRAVITY_AMD64_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-x64/cli_linux_x64.tar.gz
ARG ANTIGRAVITY_AMD64_SHA512=b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a
ARG ANTIGRAVITY_ARM64_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-arm/cli_linux_arm64.tar.gz
ARG ANTIGRAVITY_ARM64_SHA512=dc0b974affde9623b159eec34d72fd48f0d220538a7fa60c68ff78615e65b732a3e02069f0c46c3c7d25493a19f9a6da6fe60dd71d35dc3eb1dc5718b747d446
LABEL org.opencontainers.image.title="AI Assistant" \
      org.opencontainers.image.description="Sandboxed Discord AI assistant" \
      org.opencontainers.image.source="https://github.com/Rubiss-Projects/ai-assistant" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$REVISION"

# These are useful agent tools. Additional tools can be added in a derived image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git ripgrep ffmpeg chromium python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global "@opencode/cli@${OPENCODE_VERSION}" \
    && npm cache clean --force \
    && case "${TARGETARCH}" in \
         amd64) agy_url="${ANTIGRAVITY_AMD64_URL}"; agy_sha="${ANTIGRAVITY_AMD64_SHA512}" ;; \
         arm64) agy_url="${ANTIGRAVITY_ARM64_URL}"; agy_sha="${ANTIGRAVITY_ARM64_SHA512}" ;; \
         *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
       esac \
    && curl -fsSL "$agy_url" -o /tmp/antigravity.tar.gz \
    && printf '%s  /tmp/antigravity.tar.gz\n' "$agy_sha" | sha512sum -c - \
    && test "$(tar -tzf /tmp/antigravity.tar.gz)" = "antigravity" \
    && tar -xOzf /tmp/antigravity.tar.gz antigravity > /usr/local/bin/antigravity \
    && chmod 0555 /usr/local/bin/antigravity \
    && rm -f /tmp/antigravity.tar.gz \
    && groupadd --gid 10001 assistant \
    && useradd --uid 10001 --gid assistant --home-dir /data --create-home assistant \
    && install -d -o 10001 -g 10001 -m 0700 /review-control

WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/codex-runtime /usr/local/lib/codex
COPY scripts/container-entrypoint.sh ./container-entrypoint.sh
RUN chmod 0555 /app/container-entrypoint.sh

ENV NODE_ENV=production \
    NPM_CONFIG_NODEDIR=/usr/local \
    HOME=/data \
    AI_ASSISTANT_CONFIG_DIR=/data \
    AI_ASSISTANT_CODEX_TMPDIR=/data/codex-tmp \
    PATH=/usr/local/lib/codex/bin:/app/node_modules/.bin:/usr/local/bin:/usr/bin:/bin \
    CODEX_EXECUTABLE_PATH=/usr/local/lib/codex/bin/codex \
    ANTIGRAVITY_EXECUTABLE_PATH=/usr/local/bin/antigravity

USER 10001:10001
WORKDIR /data
ENTRYPOINT ["/app/container-entrypoint.sh"]
CMD ["start"]
