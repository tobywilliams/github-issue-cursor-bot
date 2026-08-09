#!/usr/bin/env bash
set -euo pipefail

log() {
  echo "[entrypoint] $*" >&2
}

die() {
  log "ERROR: $*"
  exit 1
}

HOME="${HOME:-/home/bot}"
export HOME

# Subscription/OAuth path: API key must not override Claude Code login.
if [[ "${CLAUDE_BARE_MODE:-false}" != "true" ]] && [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
  log "WARNING: ANTHROPIC_API_KEY is set while CLAUDE_BARE_MODE=false."
  log "Claude Code may bill the API key instead of your work subscription. Unset it for NAS deploys."
fi

[[ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]] || die "GH_TOKEN (or GITHUB_TOKEN) is required for GitHub auth in Docker."

export GH_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN}}"
export GITHUB_TOKEN="${GITHUB_TOKEN:-${GH_TOKEN}}"

# Configure git to use gh credentials for HTTPS GitHub remotes.
gh auth setup-git

if ! gh api user --jq .login >/dev/null 2>&1; then
  die "gh authentication failed. Check GH_TOKEN scopes (issues, pull requests, contents)."
fi

GH_LOGIN="$(gh api user --jq .login)"
log "Authenticated to GitHub as ${GH_LOGIN}"

# Git identity for bot commits (overridable via env).
git config --global user.name "${GIT_AUTHOR_NAME:-github-issue-bot}"
git config --global user.email "${GIT_AUTHOR_EMAIL:-github-issue-bot@users.noreply.github.com}"

# Minimal Claude onboarding flags so headless -p does not hang on first-run prompts.
if [[ ! -f "${HOME}/.claude.json" ]]; then
  cat >"${HOME}/.claude.json" <<'EOF'
{
  "hasCompletedOnboarding": true,
  "hasTrustDialogAccepted": true
}
EOF
  log "Wrote ${HOME}/.claude.json (onboarding bypass)"
fi

mkdir -p "${HOME}/.claude"

if [[ "${CLAUDE_BARE_MODE:-false}" != "true" ]]; then
  if [[ -z "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]] \
    && [[ ! -f "${HOME}/.claude/.credentials.json" ]] \
    && [[ ! -f "${HOME}/.claude/credentials.json" ]]; then
    die "Claude subscription credentials not found.
Mount your Claude Code login volume at ${HOME}/.claude (see README Docker section),
or set CLAUDE_CODE_OAUTH_TOKEN. Do not use ANTHROPIC_API_KEY for work-plan billing."
  fi
  log "Claude Code will use subscription/OAuth credentials (CLAUDE_BARE_MODE=false)"
else
  [[ -n "${ANTHROPIC_API_KEY:-}" ]] || die "CLAUDE_BARE_MODE=true requires ANTHROPIC_API_KEY"
  log "Claude Code bare mode enabled (API key billing)"
fi

if ! command -v "${CLAUDE_BIN:-claude}" >/dev/null 2>&1; then
  die "Claude Code CLI not found (${CLAUDE_BIN:-claude}). Image build may have failed."
fi

# Warn when mounted clones still use SSH remotes (GH_TOKEN only helps HTTPS).
if [[ -d /repos ]]; then
  while IFS= read -r -d '' gitdir; do
    repo_dir="$(dirname "${gitdir}")"
    # Skip nested .git under worktrees if any
    [[ "${repo_dir}" == /repos/* ]] || continue
    remote_url="$(git -C "${repo_dir}" remote get-url origin 2>/dev/null || true)"
    if [[ "${remote_url}" == git@* ]] || [[ "${remote_url}" == ssh://* ]]; then
      log "WARNING: ${repo_dir} origin is SSH (${remote_url})."
      log "Convert to HTTPS so GH_TOKEN can push, e.g.:"
      log "  git -C ${repo_dir} remote set-url origin https://github.com/OWNER/REPO.git"
    fi
  done < <(find /repos -mindepth 2 -maxdepth 3 -type d -name .git -print0 2>/dev/null || true)
fi

mkdir -p /app/data /app/worktrees

exec "$@"
