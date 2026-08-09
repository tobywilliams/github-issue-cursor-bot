# github-issue-cursor-bot

Service that polls GitHub issues, marks triggered items with a label, asks Cursor to implement a fix, then commits, pushes, and opens a PR.

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create env file:

```bash
cp .env.example .env
```

3. Fill required values in `.env` (secrets and deployment overrides). Most configuration is managed through the web UI after first launch.

4. Start the web UI and bot:

```bash
npm start
```

Then open [http://localhost:3847](http://localhost:3847) (override with `WEB_PORT`).

## Web control panel

The browser UI stores monitored repositories, linked repos, and settings in a local **SQLite** database (`data/bot.db` by default). Use it to control which git folders the bot polls and to edit configuration without hand-editing JSON or env files.

On first launch, existing `.env` values and `linked-repos.json` are imported into the database when present.

The UI provides:

- **Dashboard** — bot status, active issues (including orphaned processing locks), activity log, start/stop/reload
- **Repositories** — add local git clones, enable/disable polling per repo
- **Linked Repos** — cross-repo sub-issue targets (global or scoped to one monitored repo)
- **Settings** — provider, GitHub labels, poll interval, API keys (secrets are masked)

On startup the bot clears orphaned `GITHUB_PROCESSING_LABEL` locks (and leftover worktrees) left behind by a previous crash or kill. You can also use **Release** / **Clear orphans** on the dashboard at any time.

Environment variables still override database values at runtime for secrets and deployment overrides.

Optional:

- `BOT_DATABASE_PATH` — custom SQLite file location
- `WEB_PORT` — web UI port (default `3847`)

## GitHub issue monitor workflow

### Configuration

Configure the bot through the web UI:

- Add monitored repositories (local git clone paths)
- Set provider (`cursor` or `claude`), labels, and poll interval in Settings
- Add API keys for Cursor or Claude as needed

Key settings (also available as env vars):

- `LLM_PROVIDER` — `cursor` (default) or `claude`
- `CURSOR_API_KEY` (required when `LLM_PROVIDER=cursor` in local-worktree mode)
- Claude Code CLI (required when `LLM_PROVIDER=claude`): `npm install -g @anthropic-ai/claude-code`
- `GITHUB_PLAN_ISSUE_LABEL` for issues that should run in plan mode (default `cursor-plan`)
- `GITHUB_DEVELOPMENT_ISSUE_LABEL` for issues that should run in development mode (default `cursor-bot`)
- `GITHUB_PLAN_COMPLETED_LABEL` label applied after plan mode posts an issue comment (default `cursor-plan-completed`)
- `GITHUB_DEVELOPMENT_TRIGGERED_LABEL` label applied after development mode starts (default `cursor-bot-triggered`)
- `GITHUB_PROCESSING_LABEL` label applied while an issue is being processed (default `cursor-bot-processing`); skipped by polling until removed
- `GITHUB_ERROR_LABEL` label applied when automation fails (default `cursor-bot-error`); skipped by polling until removed to allow retry
- `GITHUB_NEEDS_INFO_LABEL` label applied when the agent posts questions and waits for maintainer replies (default `cursor-bot-needs-info`); polling resumes automatically after you reply on the issue
- `GITHUB_BOT_USERNAME` mention alias(es) for development triggers (no `@`, default `cursor-bot`); does not need to be a real GitHub user — use `@alias` or `/alias` in comments; comma-separated for multiple; empty falls back to `gh auth` login
- `GITHUB_MENTION_TRIGGER_ENABLED` when `true` (default), tagging the bot on an open issue triggers development mode like adding `GITHUB_DEVELOPMENT_ISSUE_LABEL`
- `GITHUB_BASE_BRANCH` (default `main`) — fallback branch for plan mode and development when no matching in-flight `auto/issue-*` feature branch is found
- `GITHUB_POLL_INTERVAL_MS` (default `30000`, min `5000`)
- `GITHUB_ISSUE_WORKTREE_ROOT` for temporary git worktrees
- `CURSOR_AUTOMATION_WEBHOOK_URL` to trigger a Cursor Automation webhook instead of creating PRs locally (requires `LLM_PROVIDER=cursor`)
- `CURSOR_AUTOMATION_WEBHOOK_SECRET` webhook token from the automation's **Generate auth header** button (`crsr_...` only; do not use `CURSOR_API_KEY` unless it is the same webhook token)
- `CLAUDE_BIN` path to the Claude Code CLI (default `claude`)
- `CLAUDE_MAX_TURNS` max agent iterations (default `25`)
- `CLAUDE_ALLOWED_TOOLS` comma-separated tools to auto-approve (default `Bash,Read,Edit`)
- `CLAUDE_PERMISSION_MODE` permission mode for headless runs (default `acceptEdits`)
- `CLAUDE_BARE_MODE` set to `true` for CI/scripts without local Claude login (requires `ANTHROPIC_API_KEY`)

Providers:

- **Cursor** (`LLM_PROVIDER=cursor`, default): uses `@cursor/sdk` locally or Cursor Automation webhooks.
- **Claude Code** (`LLM_PROVIDER=claude`): runs `claude -p` in each git worktree for plan and development modes.

Modes:

- **Local worktree mode** (default): bot runs the selected agent locally, commits, pushes, and opens PRs.
- **Automation webhook mode** (`CURSOR_AUTOMATION_WEBHOOK_URL` set, Cursor only): bot labels the issue and POSTs issue context to your automation webhook; your Cursor Automation handles the rest.

How it behaves:

1. Polls open issues in each enabled monitored repository on an interval.
2. Runs **plan mode** for issues with `GITHUB_PLAN_ISSUE_LABEL` that do not yet have `GITHUB_PLAN_COMPLETED_LABEL`, `GITHUB_ERROR_LABEL`, or `GITHUB_PROCESSING_LABEL`.
3. Adds `GITHUB_PROCESSING_LABEL` when queueing, removes it when processing finishes (success or failure).
4. On failure, posts an error comment and applies `GITHUB_ERROR_LABEL` so the issue is not retried until that label is removed.
5. Plan mode generates a plan and posts it as a comment on the issue, then applies `GITHUB_PLAN_COMPLETED_LABEL`.
6. Runs **development mode** for issues with `GITHUB_DEVELOPMENT_ISSUE_LABEL` that do not yet have `GITHUB_DEVELOPMENT_TRIGGERED_LABEL`, `GITHUB_ERROR_LABEL`, or `GITHUB_PROCESSING_LABEL`.
7. In local-worktree mode, development uses the latest posted AI plan comment as implementation guidance.
8. In local-worktree mode, development commits changes, pushes a branch, then runs `gh pr create`.
9. In development mode, the bot may target an existing `auto/issue-*` feature branch instead of the default base when the issue references another issue (`#1234`) or shares significant title keywords with that branch (for stacked PR workflows).
10. In local-worktree mode, it applies `GITHUB_DEVELOPMENT_TRIGGERED_LABEL` after starting development and cleans up the temporary worktree.
11. In automation webhook mode, it sends issue context (including `mode` and resolved `baseBranch`) to your webhook and applies mode-progress labels.
12. If the agent needs maintainer input, it posts structured questions on the parent issue, applies `GITHUB_NEEDS_INFO_LABEL`, and preserves the worktree. Reply on the issue to resume automatically on the next poll.
13. Alternatively, @mention the bot on an open issue or pull request (see below) to trigger development mode without adding a label first.

### Tagging the bot

When mention triggers are enabled (`GITHUB_MENTION_TRIGGER_ENABLED`, default on), comment on any open **issue or pull request** in a monitored repository using the configured alias (default `cursor-bot`):

```
@cursor-bot please implement the fix described above
```

or the slash form (no GitHub autocomplete required):

```
/cursor-bot please implement the fix described above
```

On the next poll the bot:

1. Detects `@alias` or `/alias` (ignoring its own automation comments)
2. Reacts with 👀 on the mentioning comment(s)
3. Applies `GITHUB_DEVELOPMENT_ISSUE_LABEL` if missing
4. Queues **development mode**
5. Injects the mentioning comment into the agent prompt as maintainer instruction

Behavior differs by target:

- **Issue** — same path as adding the development label: worktree from the base branch, new `auto/issue-*` branch, commit, push, and open a PR
- **Pull request** — checks out the PR head branch, applies the requested changes, pushes commits back to that branch, and comments on the PR (does not open a new PR). Fork PRs are skipped. Follow-up `@mentions` on the same PR can re-trigger without clearing labels

Set `GITHUB_BOT_USERNAME` in Settings (or env) to the alias people should type (no `@`). It does **not** need to be a real GitHub user or org collaborator. Use commas for multiple aliases (`cursor-bot,my-bot`). Leave empty to fall back to the `gh api user` login. The dashboard shows the trigger under Bot status.

Issue mentions do not re-trigger items that already have `GITHUB_DEVELOPMENT_TRIGGERED_LABEL`, `GITHUB_ERROR_LABEL`, `GITHUB_PROCESSING_LABEL`, or `GITHUB_NEEDS_INFO_LABEL`. PR mentions ignore `GITHUB_DEVELOPMENT_TRIGGERED_LABEL` so you can keep asking for follow-ups; they still skip while processing, errored, or waiting for needs-info.

### Asking questions (needs-info)

During plan or development runs, the agent can pause and ask structured questions on the parent issue:

```bash
node /path/to/github-issue-cursor-bot/bin/request-needs-info.mjs \
  --body "1. Should we use Redis or in-memory cache?\n2. Which environments need this?"
```

Optional context already resolved:

```bash
node /path/to/github-issue-cursor-bot/bin/request-needs-info.mjs \
  --established "- Bug reproduces only in production\n- Logs show timeout after 30s" \
  --body "1. Do we have a staging replica with the same data volume?"
```

The bot posts a `## Questions for maintainer` comment, applies `cursor-bot-needs-info`, and waits. **Reply on the parent issue** with answers; the bot detects new comments on the next poll, injects them into the prompt, and resumes the preserved worktree/session.

### Cross-repository sub-issues

Configure linked repos in the web UI (or copy `linked-repos.example.json` to `linked-repos.json` for import on first launch). Each entry needs:

- `id` — short handle the agent passes to the create script
- `repo` — `owner/name` on GitHub
- `purpose` — what that repository is for
- `whenToUse` (optional) — guidance on when to route work there

During a run, the bot writes parent-issue context into the worktree and tells the agent how to create linked sub-issues:

```bash
node /path/to/github-issue-cursor-bot/bin/create-linked-issue.mjs \
  --repo api \
  --title "Add endpoint for ..." \
  --body "Details..."
```

Created sub-issues link back to the parent issue in their body. No labels are applied automatically — add trigger labels manually if you want the bot to process them. The bot posts a summary comment on the parent issue listing any sub-issues created during the run.

Recommended issue lifecycle:

1. Create issue
2. Add `GITHUB_PLAN_ISSUE_LABEL`
3. Wait for AI plan comment + `GITHUB_PLAN_COMPLETED_LABEL`
4. Add `GITHUB_DEVELOPMENT_ISSUE_LABEL`
5. Review PR and merge

GitHub setup notes:

- Ensure `gh auth status` succeeds in the runtime environment (or set `GH_TOKEN` / `GITHUB_TOKEN`).
- Ensure the runtime can push branches to `origin`.

## Docker (NAS) — Claude Code subscription

Claude-only image for running the bot on a NAS or other headless host. Local worktrees + `claude -p` run inside the container; GitHub access uses `gh` with `GH_TOKEN`.

### Prerequisites

1. Docker Engine + Compose on the NAS (amd64 or arm64).
2. A fine-grained GitHub PAT in `.env` as `GH_TOKEN` with access to each monitored repo:
   - Issues: read/write
   - Pull requests: read/write
   - Contents: read/write
   - Metadata: read
3. Work Claude Code subscription auth (not an Anthropic API key):
   - On a machine with a browser and Claude Code installed, run `claude setup-token`, then put the printed token in `.env` as `CLAUDE_CODE_OAUTH_TOKEN`.
   - Do **not** set `ANTHROPIC_API_KEY` in the NAS `.env` — it can override OAuth and switch you to pay-per-token API billing.
4. Git clones of monitored repos with **HTTPS** `origin` remotes (SSH remotes will not use `GH_TOKEN`).

### Layout

```text
.
├── .env                 # GH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, optional GITHUB_REPO_PATH
├── data/                # SQLite (persisted)
├── worktrees/           # Issue worktrees (persisted for needs-info / resume)
├── repos/               # Mounted clones, e.g. repos/my-repo → /repos/my-repo
└── claude-home/         # Optional bind for ~/.claude (session cache); OAuth token usually comes from env
```

### Start

```bash
cp .env.example .env
# Edit .env: GH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, LLM_PROVIDER is forced to claude by compose
mkdir -p data worktrees repos claude-home

# Clone a repo over HTTPS into ./repos (example)
git clone https://github.com/OWNER/REPO.git repos/REPO
# Optional first-run seed in .env:
# GITHUB_REPO_PATH=/repos/REPO
# GITHUB_TARGET_REPO=OWNER/REPO

docker compose up -d --build
```

Open `http://<nas-host>:3847`. Treat the UI as trusted-LAN only (the HTTP API has no auth).

Compose sets:

| Variable | Value |
|---|---|
| `LLM_PROVIDER` | `claude` |
| `CLAUDE_BARE_MODE` | `false` (subscription / OAuth) |
| `BOT_DATABASE_PATH` | `/app/data/bot.db` |
| `GITHUB_ISSUE_WORKTREE_ROOT` | `/app/worktrees` |

The entrypoint requires `GH_TOKEN`, runs `gh auth setup-git`, checks Claude credentials, and warns if clones under `/repos` still use SSH remotes.

### Claude auth notes

- **Preferred:** `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token` (valid ~1 year on Pro/Max/Team/Enterprise). Refresh before expiry.
- **Alternative:** interactively `/login` once inside a Linux container with `./claude-home` mounted at `/home/bot/.claude` so credentials land in `.credentials.json`. Copying macOS `~/.claude` alone is not enough — macOS stores tokens in the Keychain.
- Keep `CLAUDE_BARE_MODE=false`. Bare mode is for API-key CI only.

### Git remotes

If a clone was created with SSH:

```bash
git -C repos/REPO remote set-url origin https://github.com/OWNER/REPO.git
```

### Rebuild vs data

Rebuild/redeploy the image freely. Do not wipe `data/`, `worktrees/`, `repos/`, or `claude-home/` unless you intend to reset state or auth.
