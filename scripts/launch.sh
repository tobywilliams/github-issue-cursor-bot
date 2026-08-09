#!/bin/bash
set -euo pipefail

PROJECT="/Users/toby.williams1/Projects/github-issue-cursor-bot"
cd "$PROJECT"

export PATH="/Users/toby.williams1/.nvm/versions/node/v24.2.0/bin:/opt/homebrew/bin:/Users/toby.williams1/.local/bin:/usr/local/bin:/usr/bin:/bin"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

exec node dist/web-ui.js
