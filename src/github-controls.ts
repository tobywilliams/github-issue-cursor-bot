import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { AGENT_SESSION_FILENAME } from "./agent-session.js";
import {
  extractNeedsInfoReplies,
  hasNeedsInfoReply,
  type IssueComment,
} from "./needs-info.js";
import {
  commentMentionsBot,
  extractIssueNumberFromIssueUrl,
  formatMentionInstruction,
  groupMentionCommentsByIssue,
  isBotAuthoredComment,
  isPullRequestIssue,
  type MentionCandidate,
  type MentionComment,
  type PullRequestRefs,
} from "./github-mentions.js";
import {
  resolveDevelopmentBaseBranch,
  type OpenPullRequestRef,
} from "./resolve-development-base-branch.js";
import {
  getOriginRemoteUrl,
  isSshGitRemote,
  shouldWarnAboutSshRemotes,
  sshRemoteWarning,
} from "./repo-validation.js";

export type GitHubIssue = {
  number: number;
  title: string;
  body?: string | null;
  html_url?: string;
  updated_at?: string;
  labels?: Array<{ name?: string }>;
  pull_request?: Record<string, unknown>;
};

type RepoInfo = {
  nameWithOwner: string;
  defaultBranchRef?: { name?: string };
};

type IssueCommentsPayload = {
  comments?: Array<{ body?: string; author?: { login?: string } }>;
};

type RestIssueComment = {
  id?: number;
  body?: string;
  user?: { login?: string };
  created_at?: string;
  issue_url?: string;
};

export type { MentionCandidate, MentionComment, PullRequestRefs };

export type IssueMode = "plan" | "development";
export type PlanState = "not_started" | "completed";

export type GitHubLabelConfig = {
  planIssueLabel: string;
  developmentIssueLabel: string;
  planCompletedLabel: string;
  developmentTriggeredLabel: string;
  processingLabel: string;
  errorLabel: string;
  needsInfoLabel: string;
};

export type RuntimeRepo = {
  repo: string;
  repoPath: string;
  baseBranch: string;
};

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string> = {},
): Promise<string> {
  return await new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
        return;
      }

      reject(
        new Error(
          `${command} ${args.join(" ")} failed with code ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    });
  });
}

async function runGhJson<T>(args: string[], cwd: string): Promise<T> {
  const stdout = await runCommand("gh", args, cwd);
  return JSON.parse(stdout) as T;
}

function quoteForSingleQuotes(text: string): string {
  return text.replace(/'/g, "'\"'\"'");
}

const AUTO_ISSUE_BRANCH_GLOB = "auto/issue-*";

export function isGitHubRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /API rate limit exceeded|HTTP 403:.*rate limit|secondary rate limit/i.test(
    message,
  );
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 40);
}

export class GitHubControls {
  constructor(
    private readonly labels: GitHubLabelConfig,
    private runtime: RuntimeRepo,
    private readonly activityLogger?:
      | ((
          level: "info" | "success" | "warn" | "error",
          message: string,
          repo?: string | null,
          details?: unknown,
        ) => void),
  ) {}

  getRuntime(): RuntimeRepo {
    return this.runtime;
  }

  setRuntime(runtime: RuntimeRepo): void {
    this.runtime = runtime;
  }

  setBaseBranch(baseBranch: string): void {
    this.runtime = {
      ...this.runtime,
      baseBranch,
    };
  }

  getDefaultBaseBranch(): string {
    return this.runtime.baseBranch;
  }

  async resolveDevelopmentBaseBranchForIssue(
    issue: GitHubIssue,
  ): Promise<string> {
    const [remoteBranches, openPullRequests] = await Promise.all([
      this.listRemoteAutoIssueBranches(),
      this.listOpenAutoIssuePullRequests(),
    ]);

    return resolveDevelopmentBaseBranch(
      issue,
      this.runtime.baseBranch,
      remoteBranches,
      openPullRequests,
    );
  }

  private async listRemoteAutoIssueBranches(): Promise<string[]> {
    const output = await runCommand(
      "git",
      ["ls-remote", "--heads", "origin", `${AUTO_ISSUE_BRANCH_GLOB}`],
      this.runtime.repoPath,
    );

    if (!output) {
      return [];
    }

    return output
      .split("\n")
      .map((line) => line.split("\t")[1]?.replace("refs/heads/", "") ?? "")
      .filter((branchName) => branchName.startsWith("auto/issue-"));
  }

  private async listOpenAutoIssuePullRequests(): Promise<OpenPullRequestRef[]> {
    const pullRequests = await runGhJson<
      Array<{ baseRefName?: string; headRefName?: string }>
    >(
      [
        "pr",
        "list",
        "--repo",
        this.runtime.repo,
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "baseRefName,headRefName",
      ],
      this.runtime.repoPath,
    );

    return pullRequests
      .filter(
        (pullRequest): pullRequest is OpenPullRequestRef =>
          typeof pullRequest.baseRefName === "string" &&
          typeof pullRequest.headRefName === "string" &&
          (pullRequest.baseRefName.startsWith("auto/issue-") ||
            pullRequest.headRefName.startsWith("auto/issue-")),
      )
      .map((pullRequest) => ({
        baseRefName: pullRequest.baseRefName,
        headRefName: pullRequest.headRefName,
      }));
  }

  getIssueMode(issue: GitHubIssue): IssueMode | null {
    const labels = issue.labels ?? [];
    const normalizedLabels = new Set(
      labels.map((label) => label.name?.toLowerCase()).filter(Boolean),
    );

    if (normalizedLabels.has(this.labels.developmentIssueLabel.toLowerCase())) {
      return "development";
    }
    if (normalizedLabels.has(this.labels.planIssueLabel.toLowerCase())) {
      return "plan";
    }
    return null;
  }

  hasTriggeredLabel(issue: GitHubIssue): boolean {
    const labels = issue.labels ?? [];
    return labels.some(
      (label) =>
        label.name?.toLowerCase() ===
        this.labels.developmentTriggeredLabel.toLowerCase(),
    );
  }

  getPlanState(issue: GitHubIssue): PlanState {
    const labels = issue.labels ?? [];
    const completed = labels.some(
      (label) =>
        label.name?.toLowerCase() === this.labels.planCompletedLabel.toLowerCase(),
    );
    return completed ? "completed" : "not_started";
  }

  hasProcessingLabel(issue: GitHubIssue): boolean {
    const labels = issue.labels ?? [];
    return labels.some(
      (label) =>
        label.name?.toLowerCase() === this.labels.processingLabel.toLowerCase(),
    );
  }

  hasErrorLabel(issue: GitHubIssue): boolean {
    const labels = issue.labels ?? [];
    return labels.some(
      (label) =>
        label.name?.toLowerCase() === this.labels.errorLabel.toLowerCase(),
    );
  }

  hasNeedsInfoLabel(issue: GitHubIssue): boolean {
    const labels = issue.labels ?? [];
    return labels.some(
      (label) =>
        label.name?.toLowerCase() === this.labels.needsInfoLabel.toLowerCase(),
    );
  }

  async getIssueComments(issueNumber: number): Promise<IssueComment[]> {
    const payload = await runGhJson<IssueCommentsPayload>(
      [
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        this.runtime.repo,
        "--json",
        "comments",
      ],
      process.cwd(),
    );

    return (payload.comments ?? []).map((comment) => ({
      body: comment.body?.trim() ?? "",
      authorLogin: comment.author?.login,
    }));
  }

  async getIssue(issueNumber: number): Promise<GitHubIssue> {
    return await runGhJson<GitHubIssue>(
      ["api", `repos/${this.runtime.repo}/issues/${issueNumber}`],
      process.cwd(),
    );
  }

  async getPullRequestRefs(issueNumber: number): Promise<PullRequestRefs> {
    const pr = await runGhJson<{
      number?: number;
      url?: string;
      headRefName?: string;
      baseRefName?: string;
      isCrossRepository?: boolean;
    }>(
      [
        "pr",
        "view",
        String(issueNumber),
        "--repo",
        this.runtime.repo,
        "--json",
        "number,url,headRefName,baseRefName,isCrossRepository",
      ],
      process.cwd(),
    );

    const headRefName = pr.headRefName?.trim();
    const baseRefName = pr.baseRefName?.trim();
    if (!headRefName || !baseRefName) {
      throw new Error(
        `Could not resolve head/base refs for pull request #${issueNumber}.`,
      );
    }

    return {
      number: pr.number ?? issueNumber,
      url: pr.url?.trim() || `https://github.com/${this.runtime.repo}/pull/${issueNumber}`,
      headRefName,
      baseRefName,
      isCrossRepository: Boolean(pr.isCrossRepository),
    };
  }

  async resolveAuthenticatedLogin(): Promise<string> {
    const user = await runGhJson<{ login?: string }>(
      ["api", "user"],
      process.cwd(),
    );
    const login = user.login?.trim();
    if (!login) {
      throw new Error("Could not resolve authenticated GitHub username via gh api user.");
    }
    return login;
  }

  async listRecentIssueComments(perPage = 100): Promise<MentionComment[]> {
    const comments = await runGhJson<RestIssueComment[]>(
      [
        "api",
        `repos/${this.runtime.repo}/issues/comments?sort=updated&direction=desc&per_page=${perPage}`,
      ],
      process.cwd(),
    );

    const results: MentionComment[] = [];
    for (const comment of comments) {
      if (typeof comment.id !== "number" || !comment.issue_url) {
        continue;
      }
      const issueNumber = extractIssueNumberFromIssueUrl(comment.issue_url);
      if (issueNumber === null) {
        continue;
      }
      results.push({
        id: comment.id,
        issueNumber,
        body: comment.body?.trim() ?? "",
        authorLogin: comment.user?.login,
        createdAt: comment.created_at,
      });
    }
    return results;
  }

  async listMentionTriggeredIssues(
    botLogin: string,
    options: {
      isProcessed: (commentId: number) => boolean;
    },
  ): Promise<MentionCandidate[]> {
    const recent = await this.listRecentIssueComments();
    const unprocessedMentions: MentionComment[] = [];

    for (const comment of recent) {
      if (options.isProcessed(comment.id)) {
        continue;
      }
      if (isBotAuthoredComment(comment.authorLogin, botLogin, comment.body)) {
        continue;
      }
      if (!commentMentionsBot(comment.body, botLogin)) {
        continue;
      }
      unprocessedMentions.push(comment);
    }

    if (unprocessedMentions.length === 0) {
      return [];
    }

    const byIssue = groupMentionCommentsByIssue(unprocessedMentions);
    const candidates: MentionCandidate[] = [];

    for (const [issueNumber, comments] of byIssue) {
      let issue: GitHubIssue;
      try {
        issue = await this.getIssue(issueNumber);
      } catch (error) {
        this.activityLogger?.(
          "warn",
          `Could not load issue #${issueNumber} for mention trigger: ${String(error)}`,
          this.runtime.repo,
        );
        continue;
      }

      // Closed issues / merged PRs can still appear via the comments endpoint.
      const state = (issue as GitHubIssue & { state?: string }).state;
      if (state && state !== "open") {
        continue;
      }

      if (this.hasProcessingLabel(issue)) {
        continue;
      }
      if (this.hasErrorLabel(issue)) {
        continue;
      }
      // Issue mentions skip after a successful run; PR mentions stay re-triggerable
      // so maintainers can ask for follow-up changes on the same PR.
      if (!isPullRequestIssue(issue) && this.hasTriggeredLabel(issue)) {
        continue;
      }
      if (this.hasNeedsInfoLabel(issue)) {
        continue;
      }

      let pullRequest: PullRequestRefs | undefined;
      if (isPullRequestIssue(issue)) {
        try {
          pullRequest = await this.getPullRequestRefs(issueNumber);
        } catch (error) {
          this.activityLogger?.(
            "warn",
            `Could not load pull request #${issueNumber} for mention trigger: ${String(error)}`,
            this.runtime.repo,
          );
          continue;
        }

        if (pullRequest.isCrossRepository) {
          this.activityLogger?.(
            "warn",
            `Skipping @mention on fork PR #${issueNumber}; bot can only push to same-repo branches.`,
            this.runtime.repo,
          );
          continue;
        }
      }

      candidates.push({
        issue,
        mentionInstruction: formatMentionInstruction(comments, {
          isPullRequest: Boolean(pullRequest),
        }),
        commentIds: comments.map((comment) => comment.id),
        pullRequest,
      });
    }

    return candidates;
  }

  async getNeedsInfoReplies(issueNumber: number): Promise<string> {
    return extractNeedsInfoReplies(await this.getIssueComments(issueNumber));
  }

  async hasNeedsInfoReply(issueNumber: number): Promise<boolean> {
    return hasNeedsInfoReply(await this.getIssueComments(issueNumber));
  }

  async resolveRuntimeRepo(
    repoPath: string,
    repoOverride: string,
    defaultBaseBranch: string,
  ): Promise<void> {
    const resolvedPath = path.resolve(repoPath || process.cwd());

    try {
      await runCommand("git", ["rev-parse", "--is-inside-work-tree"], resolvedPath);
    } catch {
      throw new Error(
        `Not a git repository: ${resolvedPath}. Set GITHUB_REPO_PATH to your local clone (e.g. /repos/my-repo in Docker).`,
      );
    }

    if (shouldWarnAboutSshRemotes()) {
      const originUrl = await getOriginRemoteUrl(resolvedPath);
      if (originUrl && isSshGitRemote(originUrl)) {
        console.warn(sshRemoteWarning(resolvedPath, originUrl));
      }
    }

    if (repoOverride) {
      this.runtime = {
        repo: repoOverride,
        repoPath: resolvedPath,
        baseBranch: defaultBaseBranch,
      };
      return;
    }

    const repoInfo = await runGhJson<RepoInfo>(
      ["repo", "view", "--json", "nameWithOwner,defaultBranchRef"],
      resolvedPath,
    );

    if (!repoInfo.nameWithOwner) {
      throw new Error(
        "Could not infer GitHub repository from current directory. Run from a cloned repo or set GITHUB_TARGET_REPO.",
      );
    }

    this.runtime = {
      repo: repoInfo.nameWithOwner,
      repoPath: resolvedPath,
      baseBranch: repoInfo.defaultBranchRef?.name ?? defaultBaseBranch,
    };
  }

  async ensureWorkflowLabelsExist(): Promise<void> {
    const { repo } = this.runtime;

    const desiredLabels: Array<{
      name: string;
      color: string;
      description: string;
    }> = [
      {
        name: this.labels.planCompletedLabel,
        color: "0E8A16",
        description: "Issue has a generated implementation plan",
      },
      {
        name: this.labels.developmentTriggeredLabel,
        color: "A371F7",
        description: "Issue has been picked up for development",
      },
      {
        name: this.labels.processingLabel,
        color: "FBCA04",
        description:
          "Issue is currently being processed by Cursor automation",
      },
      {
        name: this.labels.errorLabel,
        color: "D73A4A",
        description: "Automation failed; remove this label to retry",
      },
      {
        name: this.labels.needsInfoLabel,
        color: "FEF2C0",
        description:
          "Waiting for maintainer replies before automation continues",
      },
    ];

    const existing = await runGhJson<Array<{ name?: string }>>(
      ["label", "list", "--repo", repo, "--limit", "100", "--json", "name"],
      process.cwd(),
    );
    const existingNames = new Set(
      existing
        .map((label) => label.name?.trim().toLowerCase())
        .filter((name): name is string => Boolean(name)),
    );

    for (const label of desiredLabels) {
      if (existingNames.has(label.name.toLowerCase())) {
        continue;
      }

      try {
        await runCommand(
          "gh",
          [
            "label",
            "create",
            label.name,
            "--repo",
            repo,
            "--color",
            label.color,
            "--description",
            label.description,
          ],
          process.cwd(),
        );
      } catch (error) {
        // Another process may have created it between list and create.
        if (/already exists/i.test(String(error))) {
          continue;
        }
        throw error;
      }
    }
  }

  async listProcessingIssues(): Promise<GitHubIssue[]> {
    const label = encodeURIComponent(this.labels.processingLabel);
    return await runGhJson<GitHubIssue[]>(
      [
        "api",
        `repos/${this.runtime.repo}/issues?state=open&labels=${label}&per_page=100`,
      ],
      process.cwd(),
    );
  }

  async listCandidateIssues(): Promise<GitHubIssue[]> {
    const issues = await runGhJson<GitHubIssue[]>(
      ["api", `repos/${this.runtime.repo}/issues?state=open&per_page=100`],
      process.cwd(),
    );

    const candidates: GitHubIssue[] = [];

    for (const issue of issues) {
      if (issue.pull_request) {
        continue;
      }

      if (this.hasProcessingLabel(issue)) {
        continue;
      }

      if (this.hasErrorLabel(issue)) {
        continue;
      }

      const mode = this.getIssueMode(issue);
      if (!mode) {
        continue;
      }

      if (this.hasNeedsInfoLabel(issue)) {
        if (!(await this.hasNeedsInfoReply(issue.number))) {
          continue;
        }
      } else if (mode === "plan") {
        if (this.getPlanState(issue) === "completed") {
          continue;
        }
      } else if (this.hasTriggeredLabel(issue)) {
        continue;
      }

      candidates.push(issue);
    }

    return candidates;
  }

  async addIssueLabel(issueNumber: number, label: string): Promise<void> {
    await runCommand(
      "gh",
      [
        "issue",
        "edit",
        String(issueNumber),
        "--repo",
        this.runtime.repo,
        "--add-label",
        label,
      ],
      process.cwd(),
    );
  }

  async removeIssueLabel(issueNumber: number, label: string): Promise<void> {
    await runCommand(
      "gh",
      [
        "issue",
        "edit",
        String(issueNumber),
        "--repo",
        this.runtime.repo,
        "--remove-label",
        label,
      ],
      process.cwd(),
    );
  }

  async commentOnIssue(issueNumber: number, body: string): Promise<void> {
    await runCommand(
      "bash",
      [
        "-lc",
        `gh issue comment ${issueNumber} --repo ${this.runtime.repo} --body '${quoteForSingleQuotes(body)}'`,
      ],
      process.cwd(),
    );

    // Ensure the dashboard activity log includes every comment posted by the bot
    // (PR comments are also "issue comments" via `gh issue comment`).
    const previewLimit = 2000;
    const preview =
      body.length > previewLimit
        ? `${body.slice(0, previewLimit)}\n\n...[truncated ${body.length - previewLimit} chars]`
        : body;
    this.activityLogger?.(
      "success",
      `Posted issue comment on #${issueNumber}.`,
      this.runtime.repo,
      preview,
    );
  }

  /**
   * Acknowledge an issue/PR comment with a reaction (default: eyes).
   * Idempotent: ignores "already reacted" API errors.
   */
  async reactToIssueComment(
    commentId: number,
    content: "eyes" | "+1" | "-1" | "laugh" | "confused" | "heart" | "hooray" | "rocket" = "eyes",
  ): Promise<void> {
    try {
      await runCommand(
        "gh",
        [
          "api",
          "--method",
          "POST",
          "-H",
          "Accept: application/vnd.github+json",
          `repos/${this.runtime.repo}/issues/comments/${commentId}/reactions`,
          "-f",
          `content=${content}`,
        ],
        process.cwd(),
      );
    } catch (error) {
      const message = String(error);
      if (/already|422|Conflict/i.test(message)) {
        return;
      }
      throw error;
    }
  }

  async reactToIssueComments(
    commentIds: number[],
    content: "eyes" | "+1" | "-1" | "laugh" | "confused" | "heart" | "hooray" | "rocket" = "eyes",
  ): Promise<void> {
    for (const commentId of commentIds) {
      await this.reactToIssueComment(commentId, content);
    }
  }

  async getLatestPlanComment(issueNumber: number): Promise<string> {
    const payload = await runGhJson<IssueCommentsPayload>(
      [
        "issue",
        "view",
        String(issueNumber),
        "--repo",
        this.runtime.repo,
        "--json",
        "comments",
      ],
      process.cwd(),
    );
    const comments = payload.comments ?? [];
    for (let i = comments.length - 1; i >= 0; i -= 1) {
      const body = comments[i]?.body?.trim() || "";
      if (body.startsWith("## AI Plan")) {
        return body;
      }
    }
    return "";
  }

  async worktreeExists(worktreePath: string): Promise<boolean> {
    try {
      await fs.access(worktreePath);
      await fs.access(path.join(worktreePath, ".git"));
      return true;
    } catch {
      return false;
    }
  }

  async removeStaleWorktree(worktreePath: string): Promise<void> {
    const { repoPath } = this.runtime;
    const candidatePaths = new Set<string>([worktreePath]);
    try {
      candidatePaths.add(await fs.realpath(worktreePath));
    } catch {
      // Path may not exist yet.
    }

    for (const candidatePath of candidatePaths) {
      await runCommand(
        "git",
        ["worktree", "remove", "--force", candidatePath],
        repoPath,
      ).catch(() => {});
    }

    await runCommand("git", ["worktree", "prune"], repoPath).catch(() => {});
    await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});

    try {
      await fs.access(worktreePath);
      throw new Error(
        `Stale worktree directory still exists at ${worktreePath}. Stop the bot and run: git -C "${repoPath}" worktree prune && rm -rf "${worktreePath}"`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
  }

  async checkoutBranch(worktreePath: string, branchName: string): Promise<void> {
    try {
      await runCommand("git", ["checkout", "-b", branchName], worktreePath);
    } catch {
      await runCommand("git", ["checkout", branchName], worktreePath);
    }
  }

  async fetchBaseBranch(): Promise<void> {
    await runCommand(
      "git",
      ["fetch", "origin", this.runtime.baseBranch],
      this.runtime.repoPath,
    );
  }

  async fetchBranch(branchName: string): Promise<void> {
    await runCommand(
      "git",
      ["fetch", "origin", branchName],
      this.runtime.repoPath,
    );
  }

  async addWorktree(worktreePath: string): Promise<void> {
    await runCommand(
      "git",
      [
        "worktree",
        "add",
        "--detach",
        worktreePath,
        `origin/${this.runtime.baseBranch}`,
      ],
      this.runtime.repoPath,
    );
  }

  /**
   * Create a worktree checked out to an existing remote branch (e.g. a PR head).
   * Uses -B so a local branch of the same name tracks origin/{branchName}.
   */
  async addWorktreeForBranch(
    worktreePath: string,
    branchName: string,
  ): Promise<void> {
    await this.fetchBranch(branchName);
    await runCommand(
      "git",
      [
        "worktree",
        "add",
        "-B",
        branchName,
        worktreePath,
        `origin/${branchName}`,
      ],
      this.runtime.repoPath,
    );
  }

  async gitStatusPorcelain(worktreePath: string): Promise<string> {
    return runCommand("git", ["status", "--porcelain"], worktreePath);
  }

  async gitAddAll(worktreePath: string): Promise<void> {
    await runCommand("git", ["add", "-A"], worktreePath);
  }

  async gitCommit(worktreePath: string, message: string): Promise<void> {
    await runCommand("git", ["commit", "-m", message], worktreePath);
  }

  async gitPushBranch(worktreePath: string, branchName: string): Promise<void> {
    await runCommand(
      "git",
      ["push", "-u", "origin", branchName],
      worktreePath,
    );
  }

  async createPullRequest(
    worktreePath: string,
    branchName: string,
    issue: GitHubIssue,
  ): Promise<{ url?: string; number?: number }> {
    const { repo, baseBranch } = this.runtime;
    const prTitle = `Fix #${issue.number}: ${issue.title}`;
    const prBody = [
      `Automated fix for #${issue.number}.`,
      "",
      `Issue: ${issue.html_url ?? "(unknown)"}`,
      "",
      "This PR was generated by the GitHub issue monitor + Cursor agent workflow.",
    ].join("\n");

    const stdout = await runCommand(
      "bash",
      [
        "-lc",
        `gh pr create --repo ${repo} --base ${baseBranch} --head ${branchName} --title '${quoteForSingleQuotes(prTitle)}' --body '${quoteForSingleQuotes(prBody)}'`,
      ],
      worktreePath,
    );

    const urlMatch = stdout.match(/https:\/\/github\.com\/[^\s]+/);
    const url = urlMatch?.[0];
    const numberMatch = url?.match(/\/pull\/(\d+)/);
    const number = numberMatch ? Number(numberMatch[1]) : undefined;

    return { url, number };
  }

  async markPlanCompleted(issueNumber: number): Promise<void> {
    await this.addIssueLabel(issueNumber, this.labels.planCompletedLabel);
    await this.removeIssueLabel(issueNumber, this.labels.planIssueLabel).catch(
      () => {},
    );
  }

  async markDevelopmentTriggered(issueNumber: number): Promise<void> {
    await this.addIssueLabel(
      issueNumber,
      this.labels.developmentTriggeredLabel,
    );
  }

  async markNeedsInfo(issueNumber: number): Promise<void> {
    await this.addIssueLabel(issueNumber, this.labels.needsInfoLabel);
  }

  async clearNeedsInfo(issueNumber: number): Promise<void> {
    await this.removeIssueLabel(issueNumber, this.labels.needsInfoLabel).catch(
      () => {},
    );
  }

  async markIssueFailed(
    issueNumber: number,
    errorMessage: string,
    options: { preserveWorktree?: boolean; worktreePath?: string } = {},
  ): Promise<void> {
    const body = [
      "## Automation failed",
      "",
      "The github-issue-bot encountered an error while processing this issue:",
      "",
      `**Error:** ${errorMessage}`,
      "",
      `This issue has been tagged with \`${this.labels.errorLabel}\` and will not be retried automatically.`,
      `To retry, remove the \`${this.labels.errorLabel}\` label and re-add the trigger label.`,
      ...(options.preserveWorktree && options.worktreePath
        ? [
            "",
            `The agent worktree was preserved at \`${options.worktreePath}\` so in-progress changes are kept for the next run.`,
            `Session state is stored in \`${AGENT_SESSION_FILENAME}\` inside that worktree for resume.`,
          ]
        : []),
    ].join("\n");

    await this.commentOnIssue(issueNumber, body);
    await this.addIssueLabel(issueNumber, this.labels.errorLabel);
  }
}
