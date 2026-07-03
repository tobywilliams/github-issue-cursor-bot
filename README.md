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

3. Fill required values in `.env`:

- `CURSOR_API_KEY`
- `TRELLO_API_KEY`
- `TRELLO_TOKEN`
- `TRELLO_MODEL_ID` (your Trello board ID)
- `PUBLIC_WEBHOOK_URL` (must be reachable by Trello, e.g. via ngrok or deployed URL)
- `TARGET_LIST_ID` (the Trello list that should trigger Cursor)

4. Start service:

```bash
npm run start
```

## GitHub issue monitor workflow

Start the issue monitor (from the project directory):

```bash
npm run start:github-issues
```

Run from another directory (e.g. your target repo clone):

```bash
# Option 1: compiled JS (run `npm run build` in the bot project first)
LLM_PROVIDER=claude node ~/Projects/github-issue-cursor-bot/dist/github-issue-bot.js

# Option 2: launcher script (uses tsx or dist automatically)
LLM_PROVIDER=claude ~/Projects/github-issue-cursor-bot/bin/github-issue-bot.mjs

# Option 3: tsx (no build step)
LLM_PROVIDER=claude npx tsx ~/Projects/github-issue-cursor-bot/src/github-issue-bot.ts
```

Do not use `node` on the `.ts` source files directly — Node cannot resolve TypeScript imports.

Required env vars for this flow:

- `LLM_PROVIDER` — `cursor` (default) or `claude`
- `CURSOR_API_KEY` (required when `LLM_PROVIDER=cursor` in local-worktree mode)
- Claude Code CLI (required when `LLM_PROVIDER=claude`): `npm install -g @anthropic-ai/claude-code`

Optional controls:

- `GITHUB_TARGET_REPO` (`owner/repo`) override; if omitted, repo is inferred from `GITHUB_REPO_PATH` or launch directory
- `GITHUB_REPO_PATH` local clone path for git worktree operations (required if bot runs outside the target repo)
- `GITHUB_PLAN_ISSUE_LABEL` for issues that should run in plan mode (default `cursor-plan`)
- `GITHUB_DEVELOPMENT_ISSUE_LABEL` for issues that should run in development mode (default `cursor-bot`)
- `GITHUB_PLAN_COMPLETED_LABEL` label applied after plan mode posts an issue comment (default `cursor-plan-completed`)
- `GITHUB_DEVELOPMENT_TRIGGERED_LABEL` label applied after development mode starts (default `cursor-bot-triggered`)
- `GITHUB_PROCESSING_LABEL` label applied while an issue is being processed (default `cursor-bot-processing`); skipped by polling until removed
- `GITHUB_ERROR_LABEL` label applied when automation fails (default `cursor-bot-error`); skipped by polling until removed to allow retry
- `GITHUB_BASE_BRANCH` (default `main`) — fallback branch for plan mode and development when no matching in-flight `auto/issue-*` feature branch is found
- `GITHUB_POLL_INTERVAL_MS` (default `30000`, min `5000`)
- `GITHUB_ISSUE_WORKTREE_ROOT` for temporary git worktrees
- `GITHUB_LINKED_REPOS_CONFIG` path to a JSON file describing other repositories the agent may create sub-issues in (default `linked-repos.json` in the bot project root)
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

1. Determines target repo from current working directory (or `GITHUB_TARGET_REPO` override).
2. Polls open issues in that repo on an interval.
3. Runs **plan mode** for issues with `GITHUB_PLAN_ISSUE_LABEL` that do not yet have `GITHUB_PLAN_COMPLETED_LABEL`, `GITHUB_ERROR_LABEL`, or `GITHUB_PROCESSING_LABEL`.
4. Adds `GITHUB_PROCESSING_LABEL` when queueing, removes it when processing finishes (success or failure).
5. On failure, posts an error comment and applies `GITHUB_ERROR_LABEL` so the issue is not retried until that label is removed.
6. Plan mode generates a plan and posts it as a comment on the issue, then applies `GITHUB_PLAN_COMPLETED_LABEL`.
7. Runs **development mode** for issues with `GITHUB_DEVELOPMENT_ISSUE_LABEL` that do not yet have `GITHUB_DEVELOPMENT_TRIGGERED_LABEL`, `GITHUB_ERROR_LABEL`, or `GITHUB_PROCESSING_LABEL`.
8. In local-worktree mode, development uses the latest posted AI plan comment as implementation guidance.
9. In local-worktree mode, development commits changes, pushes a branch, then runs `gh pr create`.
10. In development mode, the bot may target an existing `auto/issue-*` feature branch instead of the default base when the issue references another issue (`#1234`) or shares significant title keywords with that branch (for stacked PR workflows).
11. In local-worktree mode, it applies `GITHUB_DEVELOPMENT_TRIGGERED_LABEL` after starting development and cleans up the temporary worktree.
12. In automation webhook mode, it sends issue context (including `mode` and resolved `baseBranch`) to your webhook and applies mode-progress labels.

### Cross-repository sub-issues

Copy `linked-repos.example.json` to `linked-repos.json` (or set `GITHUB_LINKED_REPOS_CONFIG`) to describe other repositories the agent may file work into. Each entry needs:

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

- Ensure `gh auth status` succeeds in the runtime environment.
- Ensure the runtime can push branches to `origin`.
