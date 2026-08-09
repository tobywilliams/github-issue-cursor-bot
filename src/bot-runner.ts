import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { CursorAgentError } from "@cursor/sdk";
import {
  createIssueAgentControls,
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
import {
  formatLinkedReposForPrompt,
  writeLinkedReposToWorktree,
  type LinkedReposConfig,
} from "./linked-repos.js";
import {
  GitHubControls,
  isGitHubRateLimitError,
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
import {
  appendActivityLog,
  isMentionCommentProcessed,
  listMonitoredRepos,
  markMentionCommentsProcessed,
  type MonitoredRepoRow,
} from "./db/database.js";
import {
  clearNeedsInfoRecord,
  readNeedsInfoRecord,
} from "./needs-info.js";
import {
  loadAppConfig,
  loadLinkedReposFromDb,
  validateAppConfig,
  type AppConfig,
} from "./config-store.js";
import type { ActiveIssuePhase, ActiveIssueSnapshot } from "./active-issues-status.js";
import { clearAllOrphanedIssues } from "./active-issues-status.js";
import type { MentionCandidate, PullRequestRefs } from "./github-mentions.js";

export type BotStatusSnapshot = {
  running: boolean;
  pollInProgress: boolean;
  nextPollAt: number | null;
  pollIntervalMs: number;
  provider: string;
  botUsername: string | null;
  mentionTriggerEnabled: boolean;
  activeIssues: ActiveIssueSnapshot[];
  monitoredRepos: Array<{
    id: number;
    name: string;
    repo: string;
    enabled: boolean;
  }>;
};

type ActiveIssueState = {
  number: number;
  mode: IssueMode;
  title: string;
  repo: string;
  htmlUrl: string;
  startedAt: number;
  phase: ActiveIssuePhase;
};

function formatErrorDetails(error: unknown): unknown {
  if (error instanceof Error) {
    // Keep this intentionally shallow: activity log details are meant for
    // debugging, not full object dumps.
    const anyError = error as unknown as Record<string, unknown>;
    const cause =
      error.cause instanceof Error ? formatErrorDetails(error.cause) : undefined;

    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      // Cursor/Claude error types sometimes add extra properties.
      isRetryable: anyError.isRetryable,
      userMessage: anyError.userMessage,
      code: anyError.code,
      status: anyError.status,
      cause,
    };
  }

  return { error: String(error) };
}

function wrapErrorDetails(
  context: {
    origin: string;
    action?: string;
    mode?: IssueMode;
  },
  error: unknown,
): unknown {
  return {
    ...context,
    error: formatErrorDetails(error),
  };
}

export class BotRunner {
  private readonly repoRoot: string;
  private readonly createLinkedIssueScript: string;
  private readonly requestNeedsInfoScript: string;
  private readonly db: Database.Database;
  private config: AppConfig;
  private agent = createIssueAgentControls({
    provider: "cursor",
    cursor: {
      cursorApiKey: "",
      cursorModel: "composer-2.5",
      automationWebhookUrl: "",
      automationWebhookSecret: "",
    },
    claude: {
      claudeBin: "claude",
      maxTurns: 25,
      allowedTools: "Bash,Read,Edit",
      permissionMode: "acceptEdits",
      bareMode: false,
    },
  });
  private queue = Promise.resolve();
  private pollInProgress = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;
  private nextPollAt: number | null = null;
  private activeIssues = new Map<string, ActiveIssueState>();
  private runningIssueKey: string | null = null;
  private resolvedBotUsername: string | null = null;
  /** Extra delay applied after GitHub rate-limit errors (ms). */
  private rateLimitBackoffMs = 0;

  constructor(db: Database.Database, repoRoot: string) {
    this.db = db;
    this.repoRoot = repoRoot;
    this.createLinkedIssueScript = path.join(
      repoRoot,
      "bin",
      "create-linked-issue.mjs",
    );
    this.requestNeedsInfoScript = path.join(
      repoRoot,
      "bin",
      "request-needs-info.mjs",
    );
    this.config = loadAppConfig(db, repoRoot);
    this.agent = this.createAgent(this.config);
  }

  getStatus(): BotStatusSnapshot {
    const repos = listMonitoredRepos(this.db);
    const runtimeRepos = repos.map((row) => ({
      id: row.id,
      name: row.name,
      repo: row.github_repo ?? row.local_path,
      enabled: row.enabled === 1,
    }));

    return {
      running: this.running,
      pollInProgress: this.pollInProgress,
      nextPollAt: this.nextPollAt,
      pollIntervalMs: this.config.pollIntervalMs,
      provider: this.config.llmProvider,
      botUsername:
        this.config.botUsername.trim() || this.resolvedBotUsername,
      mentionTriggerEnabled: this.config.mentionTriggerEnabled,
      activeIssues: this.serializeActiveIssues(),
      monitoredRepos: runtimeRepos,
    };
  }

  private serializeActiveIssues(): ActiveIssueSnapshot[] {
    const items = [...this.activeIssues.values()].sort((a, b) => {
      if (a.phase === "running" && b.phase !== "running") {
        return -1;
      }
      if (b.phase === "running" && a.phase !== "running") {
        return 1;
      }
      return a.startedAt - b.startedAt;
    });

    let queuePosition = 0;
    return items.map((issue) => {
      const snapshot: ActiveIssueSnapshot = {
        number: issue.number,
        mode: issue.mode,
        title: issue.title,
        repo: issue.repo,
        htmlUrl: issue.htmlUrl,
        startedAt: issue.startedAt,
        phase: issue.phase,
      };

      if (issue.phase === "queued") {
        queuePosition += 1;
        snapshot.queuePosition = queuePosition;
      }

      return snapshot;
    });
  }

  reloadConfig(): void {
    this.config = loadAppConfig(this.db, this.repoRoot);
    validateAppConfig(this.config);
    this.agent = this.createAgent(this.config);
    // Clear cached auto-detected login when config changes so a new
    // GITHUB_BOT_USERNAME (or empty → re-detect) takes effect.
    this.resolvedBotUsername = null;
    this.rateLimitBackoffMs = 0;

    if (this.running) {
      this.restartPolling();
    }
  }

  async start(): Promise<void> {
    this.config = loadAppConfig(this.db, this.repoRoot);
    validateAppConfig(this.config);
    this.agent = this.createAgent(this.config);
    this.resolvedBotUsername = null;
    this.rateLimitBackoffMs = 0;

    const repos = listMonitoredRepos(this.db, { enabledOnly: true });
    if (repos.length === 0) {
      this.log(
        "warn",
        "No enabled monitored repositories. Add repos in the web UI.",
      );
    } else {
      await this.ensureWorkflowLabelsForRepos(repos);
      await this.clearOrphanedIssuesOnStartup();
    }

    this.log(
      "info",
      `Bot started · polling every ${this.config.pollIntervalMs}ms · provider ${this.config.llmProvider}`,
    );

    this.running = true;
    this.schedulePoll(0);
  }

  private async clearOrphanedIssuesOnStartup(): Promise<void> {
    try {
      const cleared = await clearAllOrphanedIssues(this.db, this.repoRoot, {
        trackedKeys: new Set(),
      });
      if (cleared.length === 0) {
        return;
      }

      for (const issue of cleared) {
        this.log(
          "info",
          `Cleared orphaned processing lock on issue #${issue.number}${
            issue.worktreeRemoved ? " (worktree removed)" : ""
          }`,
          issue.repo,
        );
      }
    } catch (error) {
      this.log(
        "warn",
        `Failed to clear orphaned issues on startup: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async ensureWorkflowLabelsForRepos(
    repos: MonitoredRepoRow[],
  ): Promise<void> {
    for (const monitoredRepo of repos) {
      const github = this.createGitHubControls(this.config);
      try {
        await github.resolveRuntimeRepo(
          monitoredRepo.local_path,
          monitoredRepo.github_repo ?? "",
          monitoredRepo.base_branch,
        );
        await github.ensureWorkflowLabelsExist();
        this.log(
          "info",
          `Ensured workflow labels for ${monitoredRepo.name}`,
          github.getRuntime().repo,
        );
      } catch (error) {
        this.log(
          "warn",
          `Could not ensure workflow labels for ${monitoredRepo.name}: ${String(error)}`,
          monitoredRepo.github_repo ?? monitoredRepo.local_path,
          formatErrorDetails(error),
        );
      }
    }
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.log("info", "Bot stopped.");
  }

  private restartPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.running) {
      this.schedulePoll(this.config.pollIntervalMs);
    }
  }

  private schedulePoll(delayMs: number): void {
    if (!this.running) {
      return;
    }

    this.nextPollAt = Date.now() + delayMs;

    this.pollTimer = setTimeout(() => {
      void this.pollIssuesOnce().finally(() => {
        const nextDelay = Math.max(
          this.config.pollIntervalMs,
          this.rateLimitBackoffMs,
        );
        this.schedulePoll(nextDelay);
      });
    }, delayMs);
  }

  private noteGitHubRateLimit(error: unknown): void {
    if (!isGitHubRateLimitError(error)) {
      return;
    }

    const previous = this.rateLimitBackoffMs;
    this.rateLimitBackoffMs = Math.min(
      Math.max(previous * 2, 60_000),
      15 * 60_000,
    );
    this.log(
      "warn",
      `GitHub API rate limited; backing off polling to ${this.rateLimitBackoffMs}ms`,
    );
  }

  private clearGitHubRateLimitBackoff(): void {
    if (this.rateLimitBackoffMs > 0) {
      this.log("info", "GitHub API rate limit cleared; restoring poll interval");
    }
    this.rateLimitBackoffMs = 0;
  }

  private createGitHubControls(config: AppConfig): GitHubControls {
    return new GitHubControls(
      {
        planIssueLabel: config.planIssueLabel,
        developmentIssueLabel: config.developmentIssueLabel,
        planCompletedLabel: config.planCompletedLabel,
        developmentTriggeredLabel: config.developmentTriggeredLabel,
        processingLabel: config.processingLabel,
        errorLabel: config.errorLabel,
        needsInfoLabel: config.needsInfoLabel,
      },
      { repo: "", repoPath: "", baseBranch: "main" },
      (level, message, repo, details) => {
        this.appendActivity(level, message, repo ?? null, details);
      },
    );
  }

  private createAgent(config: AppConfig) {
    return createIssueAgentControls({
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
  }

  private log(
    level: "info" | "success" | "warn" | "error",
    message: string,
    repo?: string,
    details?: unknown,
  ): void {
    this.appendActivity(level, message, repo ?? null, details);
    const writer = level === "error" ? console.error : console.log;
    writer(message);
  }

  private appendActivity(
    level: "info" | "success" | "warn" | "error",
    message: string,
    repo: string | null,
    details?: unknown,
  ): void {
    appendActivityLog(this.db, level, message, repo, details);
  }

  private issueKey(repo: string, issueNumber: number): string {
    return `${repo}#${issueNumber}`;
  }

  private trackIssue(
    repo: string,
    issue: { number: number; title: string; html_url?: string },
    mode: IssueMode,
  ): void {
    this.activeIssues.set(this.issueKey(repo, issue.number), {
      number: issue.number,
      mode,
      title: issue.title,
      repo,
      htmlUrl:
        issue.html_url ?? `https://github.com/${repo}/issues/${issue.number}`,
      startedAt: Date.now(),
      phase: "queued",
    });
  }

  private markIssueRunning(repo: string, issueNumber: number): void {
    const key = this.issueKey(repo, issueNumber);
    this.runningIssueKey = key;
    const issue = this.activeIssues.get(key);
    if (issue) {
      issue.phase = "running";
    }
  }

  private untrackIssue(repo: string, issueNumber: number): void {
    const key = this.issueKey(repo, issueNumber);
    if (this.runningIssueKey === key) {
      this.runningIssueKey = null;
    }
    this.activeIssues.delete(key);
  }

  private buildLinkedReposPrompt(
    linkedReposConfig: LinkedReposConfig | null,
  ): string | undefined {
    if (!linkedReposConfig || linkedReposConfig.repos.length === 0) {
      return undefined;
    }
    return formatLinkedReposForPrompt(
      linkedReposConfig,
      this.createLinkedIssueScript,
    );
  }

  private async persistAgentSession(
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

  private async handleIssueFailure(
    github: GitHubControls,
    repo: string,
    issueNumber: number,
    errorMessage: string,
    options: { preserveWorktree?: boolean; worktreePath?: string } = {},
    details?: unknown,
  ): Promise<void> {
    this.log(
      "error",
      `Issue #${issueNumber} failed: ${errorMessage}`,
      repo,
      details,
    );
    if (options.preserveWorktree && options.worktreePath) {
      this.log(
        "info",
        `Preserved worktree for issue #${issueNumber} at ${options.worktreePath}`,
        repo,
      );
    }
    await github
      .markIssueFailed(issueNumber, errorMessage, options)
      .catch((error) => {
        this.log(
          "error",
          `Could not mark issue #${issueNumber} as failed: ${String(error)}`,
          repo,
          formatErrorDetails(error),
        );
      });
  }

  private async maybePostCreatedSubIssues(
    github: GitHubControls,
    issueNumber: number,
    worktreePath: string,
    repo: string,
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
    this.log(
      "success",
      `Posted ${records.length} linked sub-issue comment(s) on #${issueNumber}.`,
      repo,
    );
  }

  private async processIssue(
    github: GitHubControls,
    monitoredRepo: MonitoredRepoRow,
    issue: GitHubIssue,
    mode: IssueMode,
    linkedReposConfig: LinkedReposConfig | null,
    mentionInstruction?: string,
    existingPullRequest?: PullRequestRefs,
  ): Promise<void> {
    const defaultBaseBranch = github.getDefaultBaseBranch();
    let developmentBaseBranch = defaultBaseBranch;
    const runtime = github.getRuntime();
    this.markIssueRunning(runtime.repo, issue.number);
    const isExistingPr = Boolean(existingPullRequest);
    const targetLabel = isExistingPr ? "PR" : "issue";

    try {
      if (isExistingPr && existingPullRequest) {
        // Work from the PR head; keep runtime.baseBranch as the PR base for
        // webhook payloads / logging, but skip stacked auto/issue-* resolution.
        developmentBaseBranch = existingPullRequest.baseRefName;
        if (developmentBaseBranch !== defaultBaseBranch) {
          github.setBaseBranch(developmentBaseBranch);
        }
        this.log(
          "info",
          `Using existing PR #${issue.number} head ${existingPullRequest.headRefName} (base ${existingPullRequest.baseRefName}).`,
          runtime.repo,
        );
      } else {
        developmentBaseBranch =
          mode === "development"
            ? await github.resolveDevelopmentBaseBranchForIssue(issue)
            : defaultBaseBranch;

        if (developmentBaseBranch !== defaultBaseBranch) {
          github.setBaseBranch(developmentBaseBranch);
          this.log(
            "info",
            `Using feature branch ${developmentBaseBranch} as base for issue #${issue.number}.`,
            runtime.repo,
          );
        }
      }

      if (this.agent.usesAutomationWebhook()) {
        try {
          await this.agent.triggerAutomation?.(issue, mode, {
            repository: runtime.repo,
            baseBranch: runtime.baseBranch,
            ...(existingPullRequest
              ? {
                  headBranch: existingPullRequest.headRefName,
                  isPullRequest: true,
                  pullRequestUrl: existingPullRequest.url,
                }
              : {}),
          });
          if (mode === "plan") {
            await github.markPlanCompleted(issue.number);
          } else if (!isExistingPr) {
            await github.markDevelopmentTriggered(issue.number);
          }
          this.log(
            "success",
            `Triggered Cursor automation for ${targetLabel} #${issue.number} (${mode}).`,
            runtime.repo,
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const details = wrapErrorDetails(
            { origin: "cursor", action: "automationWebhook", mode },
            error,
          );
          await this.handleIssueFailure(
            github,
            runtime.repo,
            issue.number,
            `cursor.automationWebhook: ${message}`,
            {},
            details,
          );
        }
        return;
      }

      const repository = runtime.repo;
      const branchName = existingPullRequest
        ? existingPullRequest.headRefName
        : `auto/issue-${issue.number}-${slugify(issue.title) || "fix"}`;
      const worktreePath = path.join(
        this.config.worktreeRoot,
        `${repository.replace("/", "_")}-${issue.number}`,
      );
      const planOutputPath = path.join(worktreePath, ".cursor-issue-plan.md");

      await fs.mkdir(this.config.worktreeRoot, { recursive: true });
      if (existingPullRequest) {
        await github.fetchBranch(existingPullRequest.headRefName);
      } else {
        await github.fetchBaseBranch();
      }

      let worktreeCreated = false;
      let preserveWorktree = false;
      const reusingWorktree = await github.worktreeExists(worktreePath);
      if (reusingWorktree) {
        this.log(
          "info",
          `Reusing preserved worktree for ${targetLabel} #${issue.number} at ${worktreePath}`,
          repository,
        );
        worktreeCreated = true;
      } else {
        await github.removeStaleWorktree(worktreePath);
      }

      try {
        if (!reusingWorktree) {
          if (existingPullRequest) {
            await github.addWorktreeForBranch(worktreePath, branchName);
          } else {
            await github.addWorktree(worktreePath);
          }
          worktreeCreated = true;
        }

        if (!existingPullRequest || reusingWorktree) {
          await github.checkoutBranch(worktreePath, branchName);
        }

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

        const linkedReposPrompt = this.buildLinkedReposPrompt(linkedReposConfig);

        const resumingNeedsInfo = github.hasNeedsInfoLabel(issue);
        if (resumingNeedsInfo) {
          await github.clearNeedsInfo(issue.number);
          await clearNeedsInfoRecord(worktreePath).catch(() => {});
        }

        const needsInfoReplies = resumingNeedsInfo
          ? await github.getNeedsInfoReplies(issue.number)
          : "";

        const latestPlanComment =
          mode === "development"
            ? await github.getLatestPlanComment(issue.number)
            : "";

        const existingSession = await readAgentSession(worktreePath);
        const resumeSessionId =
          existingSession?.provider === this.config.llmProvider &&
          existingSession.issueNumber === issue.number
            ? existingSession.sessionId
            : undefined;

        if (resumeSessionId) {
          this.log(
            "info",
            `Resuming ${this.agent.provider} session ${resumeSessionId} for ${targetLabel} #${issue.number}`,
            repository,
          );
        }

        if (resumingNeedsInfo && needsInfoReplies) {
          this.log(
            "info",
            `Resuming ${targetLabel} #${issue.number} with maintainer replies.`,
            repository,
          );
        }

        const promptOptions = {
          planOutputPath: mode === "plan" ? planOutputPath : undefined,
          latestPlanComment:
            mode === "development" ? latestPlanComment : undefined,
          linkedReposPrompt,
          needsInfoReplies: needsInfoReplies || undefined,
          requestNeedsInfoScript: this.requestNeedsInfoScript,
          mentionInstruction:
            mode === "development" ? mentionInstruction : undefined,
          existingPullRequest,
        };

        const prompt = resumeSessionId
          ? buildResumeAgentPrompt(issue, mode, {
              planOutputPath: promptOptions.planOutputPath,
              linkedReposPrompt,
              needsInfoReplies: promptOptions.needsInfoReplies,
              mentionInstruction: promptOptions.mentionInstruction,
              existingPullRequest: isExistingPr,
            })
          : this.agent.buildAgentPrompt(issue, repository, mode, promptOptions);

        const run = await this.agent.runAgent(prompt, worktreePath, {
          resumeSessionId,
        });
        await this.persistAgentSession(
          worktreePath,
          this.config.llmProvider,
          issue.number,
          run.id,
        );

        const needsInfoPause = await readNeedsInfoRecord(worktreePath);
        if (needsInfoPause) {
          await github.markNeedsInfo(issue.number);
          preserveWorktree = true;
          this.log(
            "info",
            `Waiting for maintainer replies on ${targetLabel} #${issue.number}.`,
            repository,
          );
          return;
        }

        await this.maybePostCreatedSubIssues(
          github,
          issue.number,
          worktreePath,
          repository,
        );
        this.log(
          "success",
          `${this.agent.provider} agent finished for ${targetLabel} #${issue.number} (session ${run.id}).`,
          repository,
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
          this.log(
            "success",
            `Posted plan comment for issue #${issue.number}.`,
            repository,
          );
          return;
        }

        const status = await github.gitStatusPorcelain(worktreePath);
        if (!status) {
          await github.commentOnIssue(
            issue.number,
            isExistingPr
              ? [
                  "## No code changes",
                  "",
                  "The development agent finished without modifying any files, so nothing was pushed to this PR.",
                  "",
                  "Tag the bot again with @alias or /alias if you want another attempt.",
                ].join("\n")
              : [
                  "## No code changes",
                  "",
                  "The development agent finished without modifying any files, so no commit or PR was created.",
                  "",
                  `Tagged with \`${this.config.developmentTriggeredLabel}\` so this run is not retried automatically.`,
                  "To retry, remove that label and re-add the development trigger label (or tag the bot with @alias / /alias again).",
                ].join("\n"),
          );
          if (!isExistingPr) {
            await github.markDevelopmentTriggered(issue.number);
          }
          await clearAgentSession(worktreePath);
          this.log(
            "warn",
            `No code changes for ${targetLabel} #${issue.number}; skipping commit/${isExistingPr ? "push" : "PR"}.`,
            repository,
          );
          return;
        }

        await github.gitAddAll(worktreePath);
        await github.gitCommit(
          worktreePath,
          isExistingPr
            ? `fix: address feedback on #${issue.number} ${issue.title}`
            : `fix: resolve #${issue.number} ${issue.title}`,
        );
        await github.gitPushBranch(worktreePath, branchName);

        if (isExistingPr && existingPullRequest) {
          await github.commentOnIssue(
            issue.number,
            [
              "## PR updated",
              "",
              `Pushed follow-up changes to \`${branchName}\`.`,
              "",
              existingPullRequest.url,
              "",
              "Generated by github-issue-bot.",
            ].join("\n"),
          );
          await clearAgentSession(worktreePath);
          this.log(
            "success",
            `Updated PR #${issue.number} on branch ${branchName}`,
            repository,
            {
              prUrl: existingPullRequest.url,
              prNumber: existingPullRequest.number,
            },
          );
          return;
        }

        await github.markDevelopmentTriggered(issue.number);
        const pr = await github.createPullRequest(
          worktreePath,
          branchName,
          issue,
        );
        await clearAgentSession(worktreePath);

        this.log(
          "success",
          `Created PR for issue #${issue.number} on branch ${branchName}`,
          repository,
          {
            prUrl: pr.url,
            prNumber: pr.number,
          },
        );
      } catch (error) {
        await this.maybePostCreatedSubIssues(
          github,
          issue.number,
          worktreePath,
          repository,
        ).catch(() => {});
        preserveWorktree = shouldPreserveWorktree(error);
        const sessionId = getAgentSessionIdFromError(error);
        if (sessionId) {
          await this.persistAgentSession(
            worktreePath,
            this.config.llmProvider,
            issue.number,
            sessionId,
          );
          this.log(
            "info",
            `Saved ${this.agent.provider} session ${sessionId} to ${AGENT_SESSION_FILENAME}`,
            repository,
          );
        }

        const failureOptions = preserveWorktree
          ? { preserveWorktree: true, worktreePath }
          : {};

        if (error instanceof CursorAgentRunError) {
          const details = wrapErrorDetails(
            { origin: "cursor", action: "runAgent", mode },
            error,
          );
          await this.handleIssueFailure(
            github,
            repository,
            issue.number,
            `cursor.runAgent: ${error.message}`,
            failureOptions,
            details,
          );
          return;
        }

        if (error instanceof CursorAgentError) {
          const details = wrapErrorDetails(
            { origin: "cursor", action: "agent", mode },
            error,
          );
          await this.handleIssueFailure(
            github,
            repository,
            issue.number,
            `cursor.agent: ${error.message} (retryable=${error.isRetryable})`,
            failureOptions,
            details,
          );
          return;
        }

        if (error instanceof ClaudeAgentError) {
          const details = wrapErrorDetails(
            { origin: "claude", action: "runAgent", mode },
            error,
          );
          await this.handleIssueFailure(
            github,
            repository,
            issue.number,
            `claude.runAgent: ${error.userMessage}`,
            failureOptions,
            details,
          );
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        const origin =
          message.includes("gh ") || message.includes("GraphQL:")
            ? "github"
            : message.includes("git ")
              ? "git"
              : "bot";
        const details = wrapErrorDetails({ origin, mode }, error);
        await this.handleIssueFailure(
          github,
          repository,
          issue.number,
          `${origin}: ${message}`,
          failureOptions,
          details,
        );
      } finally {
        if (worktreeCreated && !preserveWorktree) {
          await clearAgentSession(worktreePath).catch(() => {});
          await github.removeStaleWorktree(worktreePath).catch((error) => {
            const details = formatErrorDetails(error);
            this.log(
              "error",
              `Failed to remove worktree: ${String(error)}`,
              repository,
              details,
            );
          });
        }
      }
    } finally {
      if (developmentBaseBranch !== defaultBaseBranch) {
        github.setBaseBranch(defaultBaseBranch);
      }
      this.untrackIssue(runtime.repo, issue.number);
      await github
        .removeIssueLabel(issue.number, this.config.processingLabel)
        .catch(() => {});
    }
  }

  private async resolveBotUsername(github: GitHubControls): Promise<string> {
    const configured = this.config.botUsername.trim();
    if (configured) {
      this.resolvedBotUsername = configured;
      return configured;
    }

    if (this.resolvedBotUsername) {
      return this.resolvedBotUsername;
    }

    const login = await github.resolveAuthenticatedLogin();
    this.resolvedBotUsername = login;
    return login;
  }

  private async pollMonitoredRepo(
    monitoredRepo: MonitoredRepoRow,
  ): Promise<void> {
    // Resolve runtime (repo, repoPath, baseBranch) once per monitored repo poll.
    // Then, create a fresh GitHubControls instance per queued issue so that
    // runtime changes inside processIssue (e.g. baseBranch adjustments) cannot
    // affect other queued issues. This avoids wrong-repo edits/comments when
    // multiple issues are processed from the same monitored repo.
    const github = this.createGitHubControls(this.config);
    await github.resolveRuntimeRepo(
      monitoredRepo.local_path,
      monitoredRepo.github_repo ?? "",
      monitoredRepo.base_branch,
    );

    const runtimeSnapshot = github.getRuntime();
    const runtimeRepo = runtimeSnapshot.repo;
    const linkedReposConfig = loadLinkedReposFromDb(this.db, monitoredRepo.id);

    const labelCandidates = await github.listCandidateIssues();

    const mentionByIssue = new Map<number, MentionCandidate>();
    if (this.config.mentionTriggerEnabled) {
      try {
        const botLogin = await this.resolveBotUsername(github);
        const mentionCandidates = await github.listMentionTriggeredIssues(
          botLogin,
          {
            isProcessed: (commentId) =>
              isMentionCommentProcessed(this.db, runtimeRepo, commentId),
          },
        );
        for (const candidate of mentionCandidates) {
          mentionByIssue.set(candidate.issue.number, candidate);
        }
      } catch (error) {
        if (isGitHubRateLimitError(error)) {
          throw error;
        }
        this.log(
          "warn",
          `Mention trigger scan failed for ${monitoredRepo.name}: ${String(error)}`,
          runtimeRepo,
          formatErrorDetails(error),
        );
      }
    }

    type QueuedCandidate = {
      issue: GitHubIssue;
      mode: IssueMode;
      mentionInstruction?: string;
      mentionCommentIds?: number[];
      fromMention: boolean;
      pullRequest?: PullRequestRefs;
    };

    const queuedByNumber = new Map<number, QueuedCandidate>();

    for (const issue of labelCandidates) {
      const labelMode = github.getIssueMode(issue);
      if (!labelMode) {
        continue;
      }
      const mention = mentionByIssue.get(issue.number);
      const fromMention = Boolean(mention);
      queuedByNumber.set(issue.number, {
        issue,
        // @mention always means development, matching auto-applied cursor-bot label.
        mode: fromMention ? "development" : labelMode,
        mentionInstruction: mention?.mentionInstruction,
        mentionCommentIds: mention?.commentIds,
        fromMention,
        pullRequest: mention?.pullRequest,
      });
    }

    for (const [issueNumber, mention] of mentionByIssue) {
      if (queuedByNumber.has(issueNumber)) {
        continue;
      }
      queuedByNumber.set(issueNumber, {
        issue: mention.issue,
        mode: "development",
        mentionInstruction: mention.mentionInstruction,
        mentionCommentIds: mention.commentIds,
        fromMention: true,
        pullRequest: mention.pullRequest,
      });
    }

    if (queuedByNumber.size === 0) {
      return;
    }

    for (const candidate of queuedByNumber.values()) {
      const { issue, mode } = candidate;
      const githubForIssue = this.createGitHubControls(this.config);
      // Copy runtime so per-issue baseBranch changes don't leak across issues.
      githubForIssue.setRuntime({ ...runtimeSnapshot });

      try {
        if (candidate.fromMention) {
          const hasDevLabel = (issue.labels ?? []).some(
            (label) =>
              label.name?.toLowerCase() ===
              this.config.developmentIssueLabel.toLowerCase(),
          );
          if (!hasDevLabel) {
            await githubForIssue.addIssueLabel(
              issue.number,
              this.config.developmentIssueLabel,
            );
          }
        }

        await githubForIssue.addIssueLabel(
          issue.number,
          this.config.processingLabel,
        );
      } catch (error) {
        this.log(
          "error",
          `Could not mark #${issue.number} as processing: ${String(error)}`,
          runtimeRepo,
          formatErrorDetails(error),
        );
        continue;
      }

      if (candidate.mentionCommentIds?.length) {
        try {
          await githubForIssue.reactToIssueComments(
            candidate.mentionCommentIds,
            "eyes",
          );
        } catch (error) {
          this.log(
            "warn",
            `Could not add eyes reaction on #${issue.number} mention comment(s): ${String(error)}`,
            runtimeRepo,
            formatErrorDetails(error),
          );
        }
        markMentionCommentsProcessed(
          this.db,
          runtimeRepo,
          candidate.mentionCommentIds,
          issue.number,
        );
      }

      this.trackIssue(runtimeRepo, issue, mode);
      const mentionTarget = candidate.pullRequest ? "PR" : "issue";
      this.log(
        "info",
        candidate.fromMention
          ? `Queued ${mentionTarget} #${issue.number} (${mode}) from @mention on ${monitoredRepo.name}.`
          : `Queued #${issue.number} (${mode}) from ${monitoredRepo.name}.`,
        runtimeRepo,
      );

      this.queue = this.queue
        .then(async () =>
          this.processIssue(
            githubForIssue,
            monitoredRepo,
            issue,
            mode,
            linkedReposConfig,
            candidate.mentionInstruction,
            candidate.pullRequest,
          ),
        )
        .catch((error) => {
          this.log(
            "error",
            `Queue processing failure: ${String(error)}`,
            runtimeRepo,
            formatErrorDetails(error),
          );
        });
    }
  }

  private async pollIssuesOnce(): Promise<void> {
    if (this.pollInProgress || !this.running) {
      return;
    }

    this.pollInProgress = true;
    let hitRateLimit = false;

    try {
      const repos = listMonitoredRepos(this.db, { enabledOnly: true });
      if (repos.length === 0) {
        return;
      }

      for (const monitoredRepo of repos) {
        try {
          await this.pollMonitoredRepo(monitoredRepo);
        } catch (error) {
          if (isGitHubRateLimitError(error)) {
            hitRateLimit = true;
            this.noteGitHubRateLimit(error);
          }
          this.log(
            "error",
            `Polling failed for ${monitoredRepo.name}: ${String(error)}`,
            monitoredRepo.github_repo ?? monitoredRepo.local_path,
          );
          if (hitRateLimit) {
            // Stop burning remaining quota across other repos this cycle.
            break;
          }
        }
      }

      if (!hitRateLimit) {
        this.clearGitHubRateLimitBackoff();
      }
    } catch (error) {
      if (isGitHubRateLimitError(error)) {
        this.noteGitHubRateLimit(error);
      }
      this.log(
        "error",
        `Polling failed: ${String(error)}`,
        undefined,
        formatErrorDetails(error),
      );
    } finally {
      this.pollInProgress = false;
      const nextDelay = Math.max(
        this.config.pollIntervalMs,
        this.rateLimitBackoffMs,
      );
      this.nextPollAt = Date.now() + nextDelay;
    }
  }
}

export function getRepoRoot(): string {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, "..");
}

export function defaultWorktreeRoot(): string {
  return path.join(os.tmpdir(), "cursor-github-issue-bot");
}
