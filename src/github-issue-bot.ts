import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { CursorAgentError } from "@cursor/sdk";
import {
  createIssueAgentControls,
  normalizeWebhookSecret,
  parseLlmProvider,
  type LlmProvider,
} from "./agent-provider.js";
import {
  getAgentSessionIdFromError,
  shouldPreserveWorktree,
} from "./agent-errors.js";
import { ClaudeAgentError } from "./claude-controls.js";
import { CursorAgentRunError } from "./cursor-controls.js";
import {
  AGENT_SESSION_FILENAME,
  buildResumeAgentPrompt,
  clearAgentSession,
  readAgentSession,
  writeAgentSession,
} from "./agent-session.js";
import { CliStatus } from "./cli-status.js";
import {
  formatLinkedReposForPrompt,
  loadLinkedReposConfig,
  resolveLinkedReposConfigPath,
  writeLinkedReposToWorktree,
  type LinkedReposConfig,
} from "./linked-repos.js";
import {
  GitHubControls,
  slugify,
  type GitHubIssue,
  type IssueMode,
} from "./github-controls.js";
import {
  formatCreatedSubIssuesComment,
  markSubIssuesPostedToParent,
  readCreatedSubIssues,
  writeWorktreeParentContext,
} from "./worktree-context.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const createLinkedIssueScript = path.join(repoRoot, "bin", "create-linked-issue.mjs");
dotenv.config();
dotenv.config({ path: path.join(repoRoot, ".env"), override: false });

const llmProvider = parseLlmProvider(process.env.LLM_PROVIDER);
const automationWebhookUrl =
  process.env.CURSOR_AUTOMATION_WEBHOOK_URL?.trim() || "";

if (llmProvider === "cursor") {
  if (!automationWebhookUrl && !process.env.CURSOR_API_KEY) {
    throw new Error(
      "Missing required env var: CURSOR_API_KEY (or set CURSOR_AUTOMATION_WEBHOOK_URL)",
    );
  }
} else if (automationWebhookUrl) {
  throw new Error(
    "CURSOR_AUTOMATION_WEBHOOK_URL requires LLM_PROVIDER=cursor",
  );
}

const config = {
  llmProvider,
  cursorApiKey: process.env.CURSOR_API_KEY ?? "",
  cursorModel: process.env.CURSOR_MODEL ?? "composer-2.5",
  claudeBin: process.env.CLAUDE_BIN?.trim() || "claude",
  claudeMaxTurns: Number(process.env.CLAUDE_MAX_TURNS ?? 25),
  claudeAllowedTools:
    process.env.CLAUDE_ALLOWED_TOOLS?.trim() || "Bash,Read,Edit",
  claudePermissionMode:
    process.env.CLAUDE_PERMISSION_MODE?.trim() || "acceptEdits",
  claudeBareMode: process.env.CLAUDE_BARE_MODE?.trim() === "true",
  baseBranch: process.env.GITHUB_BASE_BRANCH ?? "main",
  repoOverride: process.env.GITHUB_TARGET_REPO?.trim() || "",
  repoPath: process.env.GITHUB_REPO_PATH?.trim() || "",
  planIssueLabel: process.env.GITHUB_PLAN_ISSUE_LABEL?.trim() || "cursor-plan",
  developmentIssueLabel:
    process.env.GITHUB_DEVELOPMENT_ISSUE_LABEL?.trim() || "cursor-bot",
  planCompletedLabel:
    process.env.GITHUB_PLAN_COMPLETED_LABEL?.trim() || "cursor-plan-completed",
  developmentTriggeredLabel:
    process.env.GITHUB_DEVELOPMENT_TRIGGERED_LABEL?.trim() ||
    "cursor-bot-triggered",
  processingLabel:
    process.env.GITHUB_PROCESSING_LABEL?.trim() || "cursor-bot-processing",
  errorLabel:
    process.env.GITHUB_ERROR_LABEL?.trim() || "cursor-bot-error",
  pollIntervalMs: Number(process.env.GITHUB_POLL_INTERVAL_MS ?? 30000),
  automationWebhookUrl,
  automationWebhookSecret: normalizeWebhookSecret(
    process.env.CURSOR_AUTOMATION_WEBHOOK_SECRET ?? "",
  ),
  worktreeRoot:
    process.env.GITHUB_ISSUE_WORKTREE_ROOT?.trim() ||
    path.join(os.tmpdir(), "cursor-github-issue-bot"),
  linkedReposConfigPath: process.env.GITHUB_LINKED_REPOS_CONFIG?.trim() || "",
};

let linkedReposConfig: LinkedReposConfig | null = null;
let linkedReposConfigPath = "";

const github = new GitHubControls(
  {
    planIssueLabel: config.planIssueLabel,
    developmentIssueLabel: config.developmentIssueLabel,
    planCompletedLabel: config.planCompletedLabel,
    developmentTriggeredLabel: config.developmentTriggeredLabel,
    processingLabel: config.processingLabel,
    errorLabel: config.errorLabel,
  },
  { repo: "", repoPath: "", baseBranch: config.baseBranch },
);

const agent = createIssueAgentControls({
  provider: config.llmProvider,
  cursor: {
    cursorApiKey: config.cursorApiKey,
    cursorModel: config.cursorModel,
    automationWebhookUrl: config.automationWebhookUrl,
    automationWebhookSecret: config.automationWebhookSecret,
  },
  claude: {
    claudeBin: config.claudeBin,
    maxTurns: config.claudeMaxTurns,
    allowedTools: config.claudeAllowedTools,
    permissionMode: config.claudePermissionMode,
    bareMode: config.claudeBareMode,
  },
});

let queue = Promise.resolve();
let pollInProgress = false;
let cli: CliStatus | null = null;

async function persistAgentSession(
  worktreePath: string,
  provider: LlmProvider,
  issueNumber: number,
  sessionId: string | undefined,
): Promise<void> {
  if (!sessionId || sessionId === "unknown") {
    return;
  }

  await writeAgentSession(worktreePath, {
    provider,
    sessionId,
    issueNumber,
    updatedAt: new Date().toISOString(),
  });
}

async function handleIssueFailure(
  issueNumber: number,
  errorMessage: string,
  options: { preserveWorktree?: boolean; worktreePath?: string } = {},
): Promise<void> {
  cli?.error(`Issue #${issueNumber} failed: ${errorMessage}`);
  if (options.preserveWorktree && options.worktreePath) {
    cli?.info(
      `Preserved worktree for issue #${issueNumber} at ${options.worktreePath}`,
    );
  }
  await github
    .markIssueFailed(issueNumber, errorMessage, options)
    .catch((error) => {
      cli?.error(
        `Could not mark issue #${issueNumber} as failed: ${String(error)}`,
      );
    });
}

function buildLinkedReposPrompt(): string | undefined {
  if (!linkedReposConfig || linkedReposConfig.repos.length === 0) {
    return undefined;
  }
  return formatLinkedReposForPrompt(
    linkedReposConfig,
    createLinkedIssueScript,
  );
}

async function maybePostCreatedSubIssues(
  issueNumber: number,
  worktreePath: string,
): Promise<void> {
  const records = (await readCreatedSubIssues(worktreePath)).filter(
    (record) => !record.postedToParent,
  );
  if (records.length === 0) {
    return;
  }

  await github.commentOnIssue(
    issueNumber,
    formatCreatedSubIssuesComment(records),
  );
  await markSubIssuesPostedToParent(
    worktreePath,
    records.map((record) => record.url),
  );
  cli?.success(
    `Posted ${records.length} linked sub-issue comment(s) on #${issueNumber}.`,
  );
}

async function processIssue(
  issue: GitHubIssue,
  mode: IssueMode,
): Promise<void> {
  const defaultBaseBranch = github.getDefaultBaseBranch();
  let developmentBaseBranch = defaultBaseBranch;

  try {
    developmentBaseBranch =
      mode === "development"
        ? await github.resolveDevelopmentBaseBranchForIssue(issue)
        : defaultBaseBranch;

    if (developmentBaseBranch !== defaultBaseBranch) {
      github.setBaseBranch(developmentBaseBranch);
      cli?.info(
        `Using feature branch ${developmentBaseBranch} as base for issue #${issue.number}.`,
      );
    }

    const runtime = github.getRuntime();

    if (agent.usesAutomationWebhook()) {
      try {
        await agent.triggerAutomation?.(issue, mode, {
          repository: runtime.repo,
          baseBranch: runtime.baseBranch,
        });
        if (mode === "plan") {
          await github.markPlanCompleted(issue.number);
        } else {
          await github.markDevelopmentTriggered(issue.number);
        }
        cli?.success(
          `Triggered Cursor automation for issue #${issue.number} (${mode}).`,
        );
      } catch (error) {
        const message =
          error instanceof Error ? error.message : String(error);
        await handleIssueFailure(issue.number, message);
      }
      return;
    }

    const repository = runtime.repo;
    const branchName = `auto/issue-${issue.number}-${slugify(issue.title) || "fix"}`;
    const worktreePath = path.join(
      config.worktreeRoot,
      `${repository.replace("/", "_")}-${issue.number}`,
    );
    const planOutputPath = path.join(worktreePath, ".cursor-issue-plan.md");

    await fs.mkdir(config.worktreeRoot, { recursive: true });
    await github.fetchBaseBranch();

    let worktreeCreated = false;
    let preserveWorktree = false;
    const reusingWorktree = await github.worktreeExists(worktreePath);
    if (reusingWorktree) {
      cli?.info(
        `Reusing preserved worktree for issue #${issue.number} at ${worktreePath}`,
      );
      worktreeCreated = true;
    } else {
      await github.removeStaleWorktree(worktreePath);
    }

    try {
      if (!reusingWorktree) {
        await github.addWorktree(worktreePath);
        worktreeCreated = true;
      }

      await github.checkoutBranch(worktreePath, branchName);

      await writeWorktreeParentContext(worktreePath, {
        parentRepo: repository,
        parentIssueNumber: issue.number,
        parentIssueUrl: issue.html_url ?? "",
        parentIssueTitle: issue.title ?? "",
        mode,
      });
      if (linkedReposConfig) {
        await writeLinkedReposToWorktree(worktreePath, linkedReposConfig);
      }

      const linkedReposPrompt = buildLinkedReposPrompt();

      const latestPlanComment =
        mode === "development"
          ? await github.getLatestPlanComment(issue.number)
          : "";

      const existingSession = await readAgentSession(worktreePath);
      const resumeSessionId =
        existingSession?.provider === config.llmProvider &&
        existingSession.issueNumber === issue.number
          ? existingSession.sessionId
          : undefined;

      if (resumeSessionId) {
        cli?.info(
          `Resuming ${agent.provider} session ${resumeSessionId} for issue #${issue.number}`,
        );
      }

      const prompt = resumeSessionId
        ? buildResumeAgentPrompt(issue, mode, {
            planOutputPath: mode === "plan" ? planOutputPath : undefined,
            linkedReposPrompt,
          })
        : agent.buildAgentPrompt(issue, repository, mode, {
            planOutputPath: mode === "plan" ? planOutputPath : undefined,
            latestPlanComment:
              mode === "development" ? latestPlanComment : undefined,
            linkedReposPrompt,
          });

      const run = await agent.runAgent(prompt, worktreePath, {
        resumeSessionId,
      });
      await persistAgentSession(
        worktreePath,
        config.llmProvider,
        issue.number,
        run.id,
      );
      await maybePostCreatedSubIssues(issue.number, worktreePath);
      cli?.success(
        `${agent.provider} agent finished for issue #${issue.number} (session ${run.id}).`,
      );

      if (mode === "plan") {
        let planBody = "";
        try {
          planBody = (await fs.readFile(planOutputPath, "utf8")).trim();
        } catch {
          planBody = "";
        }

        const comment = planBody
          ? `## AI Plan\n\n${planBody}\n\n---\nGenerated by github-issue-bot.`
          : "AI plan run completed, but no plan file was generated. Please re-run with the plan label.";
        await github.commentOnIssue(issue.number, comment);
        await github.markPlanCompleted(issue.number);
        await clearAgentSession(worktreePath);
        cli?.success(`Posted plan comment for issue #${issue.number}.`);
        return;
      }

      const status = await github.gitStatusPorcelain(worktreePath);
      if (!status) {
        cli?.warn(
          `No code changes for issue #${issue.number}; skipping commit/PR.`,
        );
        return;
      }

      await github.gitAddAll(worktreePath);
      await github.gitCommit(
        worktreePath,
        `fix: resolve #${issue.number} ${issue.title}`,
      );
      await github.gitPushBranch(worktreePath, branchName);
      await github.markDevelopmentTriggered(issue.number);
      await github.createPullRequest(worktreePath, branchName, issue);
      await clearAgentSession(worktreePath);

      cli?.success(
        `Created PR for issue #${issue.number} on branch ${branchName}`,
      );
    } catch (error) {
      await maybePostCreatedSubIssues(issue.number, worktreePath).catch(() => {});
      preserveWorktree = shouldPreserveWorktree(error);
      const sessionId = getAgentSessionIdFromError(error);
      if (sessionId) {
        await persistAgentSession(
          worktreePath,
          config.llmProvider,
          issue.number,
          sessionId,
        );
        cli?.info(
          `Saved ${agent.provider} session ${sessionId} to ${AGENT_SESSION_FILENAME}`,
        );
      }

      const failureOptions = preserveWorktree
        ? { preserveWorktree: true, worktreePath }
        : {};

      if (error instanceof CursorAgentRunError) {
        await handleIssueFailure(issue.number, error.message, failureOptions);
        return;
      }

      if (error instanceof CursorAgentError) {
        await handleIssueFailure(
          issue.number,
          `${error.message} (retryable=${error.isRetryable})`,
          failureOptions,
        );
        return;
      }

      if (error instanceof ClaudeAgentError) {
        await handleIssueFailure(
          issue.number,
          error.userMessage,
          failureOptions,
        );
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      await handleIssueFailure(issue.number, message, failureOptions);
    } finally {
      if (worktreeCreated && !preserveWorktree) {
        await clearAgentSession(worktreePath).catch(() => {});
        await github.removeStaleWorktree(worktreePath).catch((error) => {
          cli?.error(`Failed to remove worktree: ${String(error)}`);
        });
      }
    }
  } finally {
    if (developmentBaseBranch !== defaultBaseBranch) {
      github.setBaseBranch(defaultBaseBranch);
    }
    cli?.untrackIssue(issue.number);
    await github
      .removeIssueLabel(issue.number, config.processingLabel)
      .catch(() => {});
  }
}

async function pollIssuesOnce(): Promise<void> {
  if (pollInProgress) {
    return;
  }

  pollInProgress = true;
  cli?.setPollInProgress(true);
  try {
    const candidates = await github.listCandidateIssues();
    if (candidates.length === 0) {
      return;
    }

    for (const issue of candidates) {
      const mode = github.getIssueMode(issue);
      if (!mode) {
        continue;
      }

      try {
        await github.addIssueLabel(issue.number, config.processingLabel);
      } catch (error) {
        cli?.error(
          `Could not mark #${issue.number} as processing: ${String(error)}`,
        );
        continue;
      }

      cli?.trackIssue(issue, mode);
      cli?.info(`Queued #${issue.number} (${mode}).`);

      queue = queue
        .then(async () => processIssue(issue, mode))
        .catch((error) => {
          cli?.error(`Queue processing failure: ${String(error)}`);
        });
    }
  } catch (error) {
    cli?.error(`Polling failed: ${String(error)}`);
  } finally {
    pollInProgress = false;
    cli?.setPollInProgress(false);
    cli?.scheduleNextPoll();
  }
}

async function main(): Promise<void> {
  if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 5000) {
    throw new Error("GITHUB_POLL_INTERVAL_MS must be a number >= 5000");
  }

  if (
    config.llmProvider === "claude" &&
    (!Number.isFinite(config.claudeMaxTurns) || config.claudeMaxTurns < 1)
  ) {
    throw new Error("CLAUDE_MAX_TURNS must be a number >= 1");
  }

  await github.resolveRuntimeRepo(
    config.repoPath,
    config.repoOverride,
    config.baseBranch,
  );
  await github.ensureWorkflowLabelsExist();

  linkedReposConfigPath = resolveLinkedReposConfigPath(
    repoRoot,
    config.linkedReposConfigPath,
  );
  linkedReposConfig = await loadLinkedReposConfig(linkedReposConfigPath);

  const runtime = github.getRuntime();
  const runMode = agent.usesAutomationWebhook()
    ? "webhook"
    : `local-worktree/${agent.provider}`;

  cli = new CliStatus({
    pollIntervalMs: config.pollIntervalMs,
    repo: runtime.repo,
    provider: config.llmProvider,
  });

  cli.start();
  cli.banner(
    `Polling every ${config.pollIntervalMs}ms · mode ${runMode} · labels plan=${config.planIssueLabel}, dev=${config.developmentIssueLabel}, processing=${config.processingLabel}, error=${config.errorLabel}${
      linkedReposConfig
        ? ` · linked repos=${linkedReposConfig.repos.length}`
        : ""
    }`,
  );
  cli.scheduleNextPoll();

  await pollIssuesOnce();

  setInterval(() => {
    void pollIssuesOnce();
  }, config.pollIntervalMs);
}

void main().catch((error) => {
  console.error("Fatal startup failure:", error);
  process.exit(1);
});
