FROM node:24-bookworm-slim AS builder

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
  && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

ARG GH_CLI_VERSION=2.74.1

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    gnupg \
    python3 \
    make \
    g++ \
  && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_CLI_VERSION}/gh_${GH_CLI_VERSION}_linux_$(dpkg --print-architecture).tar.gz" \
    | tar -xz -C /tmp \
  && mv "/tmp/gh_${GH_CLI_VERSION}_linux_$(dpkg --print-architecture)/bin/gh" /usr/local/bin/gh \
  && rm -rf /tmp/gh_* /var/lib/apt/lists/*

RUN useradd --create-home --shell /bin/bash --uid 10001 bot

WORKDIR /app

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY bin ./bin
COPY public ./public
COPY scripts/docker-entrypoint.sh /app/scripts/docker-entrypoint.sh

RUN chmod +x /app/scripts/docker-entrypoint.sh \
  && mkdir -p /app/data /app/worktrees /repos \
  && chown -R bot:bot /app /repos

USER bot
ENV HOME=/home/bot \
  PATH="/home/bot/.local/bin:${PATH}" \
  NPM_CONFIG_UPDATE_NOTIFIER=false

# Native Claude Code installer (subscription/OAuth auth). Avoid deprecated npm global install.
RUN curl -fsSL https://claude.ai/install.sh | bash \
  && claude --version

ENV LLM_PROVIDER=claude \
  CLAUDE_BARE_MODE=false \
  CLAUDE_BIN=claude \
  BOT_DATABASE_PATH=/app/data/bot.db \
  GITHUB_ISSUE_WORKTREE_ROOT=/app/worktrees \
  WEB_PORT=3847 \
  NODE_ENV=production \
  RUNNING_IN_DOCKER=1

EXPOSE 3847

ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
CMD ["node", "dist/web-ui.js"]
