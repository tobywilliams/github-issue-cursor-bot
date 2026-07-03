import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { AGENT_SESSION_FILENAME } from "./agent-session.js";
import {
  resolveDevelopmentBaseBranch,
  type OpenPullRequestRef,
} from "./resolve-development-base-branch.js";

export type GitHubIssue = {
  number: number;
  title: string;
  body?: string | null;
  html_url?: string;
  labels?: Array<{ name?: string }>;
  pull_request?: Record<string, unknown>;
};

type RepoInfo = {
  nameWithOwner: string;
  defaultBranchRef?: { name?: string };
};

type IssueCommentsPayload = {
  comments?: Array<{ body?: string }>;
};

export type IssueMode = "plan" | "development";
export type PlanState = "not_started" | "completed";

export type GitHubLabelConfig = {
  planIssueLabel: string;
  developmentIssueLabel: string;
  planCompletedLabel: string;
  developmentTriggeredLabel: string;
  processingLabel: string;
  errorLabel: string;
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
        `Not a git repository: ${resolvedPath}. Set GITHUB_REPO_PATH to your local clone (e.g. grip-client).`,
      );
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

    await runCommand(
      "gh",
      [
        "label",
        "create",
        this.labels.planCompletedLabel,
        "--repo",
        repo,
        "--color",
        "0E8A16",
        "--description",
        "Issue has a generated implementation plan",
        "--force",
      ],
      process.cwd(),
    ).catch((error) => {
      console.error("Could not ensure plan-completed label exists:", error);
    });

    await runCommand(
      "gh",
      [
        "label",
        "create",
        this.labels.developmentTriggeredLabel,
        "--repo",
        repo,
        "--color",
        "A371F7",
        "--description",
        "Issue has been picked up for development",
        "--force",
      ],
      process.cwd(),
    ).catch((error) => {
      console.error(
        "Could not ensure development-triggered label exists:",
        error,
      );
    });

    await runCommand(
      "gh",
      [
        "label",
        "create",
        this.labels.processingLabel,
        "--repo",
        repo,
        "--color",
        "FBCA04",
        "--description",
        "Issue is currently being processed by Cursor automation",
        "--force",
      ],
      process.cwd(),
    ).catch((error) => {
      console.error("Could not ensure processing label exists:", error);
    });

    await runCommand(
      "gh",
      [
        "label",
        "create",
        this.labels.errorLabel,
        "--repo",
        repo,
        "--color",
        "D73A4A",
        "--description",
        "Automation failed; remove this label to retry",
        "--force",
      ],
      process.cwd(),
    ).catch((error) => {
      console.error("Could not ensure error label exists:", error);
    });
  }

  async listCandidateIssues(): Promise<GitHubIssue[]> {
    const issues = await runGhJson<GitHubIssue[]>(
      ["api", `repos/${this.runtime.repo}/issues?state=open&per_page=100`],
      process.cwd(),
    );

    return issues.filter((issue) => {
      if (issue.pull_request) {
        return false;
      }

      if (this.hasProcessingLabel(issue)) {
        return false;
      }

      if (this.hasErrorLabel(issue)) {
        return false;
      }

      const mode = this.getIssueMode(issue);
      if (!mode) {
        return false;
      }

      if (mode === "plan") {
        return this.getPlanState(issue) !== "completed";
      }

      return !this.hasTriggeredLabel(issue);
    });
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
  ): Promise<void> {
    const { repo, baseBranch } = this.runtime;
    const prTitle = `Fix #${issue.number}: ${issue.title}`;
    const prBody = [
      `Automated fix for #${issue.number}.`,
      "",
      `Issue: ${issue.html_url ?? "(unknown)"}`,
      "",
      "This PR was generated by the GitHub issue monitor + Cursor agent workflow.",
    ].join("\n");

    await runCommand(
      "bash",
      [
        "-lc",
        `gh pr create --repo ${repo} --base ${baseBranch} --head ${branchName} --title '${quoteForSingleQuotes(prTitle)}' --body '${quoteForSingleQuotes(prBody)}'`,
      ],
      worktreePath,
    );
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
