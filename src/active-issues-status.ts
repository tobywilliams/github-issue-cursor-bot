import fs from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { clearAgentSession } from "./agent-session.js";
import { GitHubControls, type IssueMode } from "./github-controls.js";
import { loadAppConfig, type AppConfig } from "./config-store.js";
import { listActivityLog, listMonitoredRepos } from "./db/database.js";
import type { BotRunner, BotStatusSnapshot } from "./bot-runner.js";

export type ActiveIssuePhase = "queued" | "running" | "orphaned";

export type ActiveIssueSnapshot = {
  number: number;
  mode: IssueMode | null;
  title: string;
  repo: string;
  htmlUrl: string;
  startedAt: number | null;
  phase: ActiveIssuePhase;
  queuePosition?: number;
};

export type ClearOrphanedResult = {
  repo: string;
  number: number;
  worktreeRemoved: boolean;
};

export type RecentIssueCompletion = {
  number: number;
  repo: string | null;
  summary: string;
  level: string;
  completedAt: string;
};

export type BotStatusResponse = BotStatusSnapshot & {
  recentCompletions: RecentIssueCompletion[];
};

const PROCESSING_SCAN_TTL_MS = 120_000;

const COMPLETION_PATTERNS: Array<{
  re: RegExp;
  summary: (issueNumber: number) => string;
}> = [
  {
    re: /Posted plan comment for issue #(\d+)/,
    summary: (n) => `#${n} plan posted`,
  },
  {
    re: /Created PR for issue #(\d+)/,
    summary: (n) => `#${n} PR created`,
  },
  {
    re: /Updated PR #(\d+)/,
    summary: (n) => `#${n} PR updated`,
  },
  {
    re: /agent finished for (?:issue|PR) #(\d+)/i,
    summary: (n) => `#${n} agent finished`,
  },
  {
    re: /Triggered Cursor automation for (?:issue|PR) #(\d+)/,
    summary: (n) => `#${n} automation triggered`,
  },
  {
    re: /(?:Issue|PR) #(\d+) failed:/i,
    summary: (n) => `#${n} failed`,
  },
];

let processingScanCache: {
  at: number;
  issues: ActiveIssueSnapshot[];
} | null = null;

export function invalidateProcessingScanCache(): void {
  processingScanCache = null;
}

function createGitHubControls(config: AppConfig): GitHubControls {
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
    () => {},
  );
}

function issueKey(repo: string, issueNumber: number): string {
  return `${repo.toLowerCase()}#${issueNumber}`;
}

function githubIssueUrl(repo: string, issueNumber: number, htmlUrl?: string): string {
  return htmlUrl ?? `https://github.com/${repo}/issues/${issueNumber}`;
}

export function mergeActiveIssues(
  inMemory: ActiveIssueSnapshot[],
  orphaned: ActiveIssueSnapshot[],
): ActiveIssueSnapshot[] {
  const tracked = new Set(inMemory.map((issue) => issueKey(issue.repo, issue.number)));
  const merged = [
    ...inMemory,
    ...orphaned.filter(
      (issue) => !tracked.has(issueKey(issue.repo, issue.number)),
    ),
  ];

  const phaseOrder: Record<ActiveIssuePhase, number> = {
    running: 0,
    queued: 1,
    orphaned: 2,
  };

  merged.sort((a, b) => {
    const phaseDiff = phaseOrder[a.phase] - phaseOrder[b.phase];
    if (phaseDiff !== 0) {
      return phaseDiff;
    }
    return (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER);
  });

  return merged;
}

export function extractRecentCompletions(
  activity: Array<{
    level: string;
    message: string;
    repo: string | null;
    created_at: string;
  }>,
  limit = 5,
): RecentIssueCompletion[] {
  const seen = new Set<string>();
  const results: RecentIssueCompletion[] = [];

  for (const entry of activity) {
    for (const { re, summary } of COMPLETION_PATTERNS) {
      const match = entry.message.match(re);
      if (!match) {
        continue;
      }

      const number = Number(match[1]);
      const key = `${entry.repo ?? ""}#${number}`;
      if (seen.has(key)) {
        break;
      }

      seen.add(key);
      results.push({
        number,
        repo: entry.repo,
        summary: summary(number),
        level: entry.level,
        completedAt: entry.created_at,
      });
      break;
    }

    if (results.length >= limit) {
      break;
    }
  }

  return results;
}

async function scanOrphanedProcessingIssues(
  db: Database.Database,
  config: AppConfig,
  options: { force?: boolean } = {},
): Promise<ActiveIssueSnapshot[]> {
  const now = Date.now();
  if (
    !options.force &&
    processingScanCache &&
    now - processingScanCache.at < PROCESSING_SCAN_TTL_MS
  ) {
    return processingScanCache.issues;
  }

  const repos = listMonitoredRepos(db, { enabledOnly: true });
  const orphaned: ActiveIssueSnapshot[] = [];

  for (const monitoredRepo of repos) {
    const github = createGitHubControls(config);

    try {
      await github.resolveRuntimeRepo(
        monitoredRepo.local_path,
        monitoredRepo.github_repo ?? "",
        monitoredRepo.base_branch,
      );
    } catch {
      continue;
    }

    const runtimeRepo = github.getRuntime().repo;

    try {
      const issues = await github.listProcessingIssues();
      for (const issue of issues) {
        orphaned.push({
          number: issue.number,
          mode: github.getIssueMode(issue),
          title: issue.title ?? `#${issue.number}`,
          repo: runtimeRepo,
          htmlUrl: githubIssueUrl(runtimeRepo, issue.number, issue.html_url),
          startedAt: issue.updated_at
            ? Date.parse(issue.updated_at)
            : null,
          phase: "orphaned",
        });
      }
    } catch {
      // Skip repos that fail to scan (network, auth, etc.).
    }
  }

  processingScanCache = { at: now, issues: orphaned };
  return orphaned;
}

function worktreePathForIssue(config: AppConfig, repo: string, issueNumber: number): string {
  return path.join(
    config.worktreeRoot,
    `${repo.replace("/", "_")}-${issueNumber}`,
  );
}

async function resolveGitHubForRepo(
  db: Database.Database,
  config: AppConfig,
  repo: string,
): Promise<GitHubControls> {
  const monitoredRepos = listMonitoredRepos(db, { enabledOnly: true });
  const matches: Array<{ controls: GitHubControls; repo: string }> = [];

  for (const monitoredRepo of monitoredRepos) {
    const github = createGitHubControls(config);
    try {
      await github.resolveRuntimeRepo(
        monitoredRepo.local_path,
        monitoredRepo.github_repo ?? "",
        monitoredRepo.base_branch,
      );
    } catch {
      continue;
    }

    const runtimeRepo = github.getRuntime().repo;
    if (runtimeRepo.toLowerCase() === repo.toLowerCase()) {
      matches.push({ controls: github, repo: runtimeRepo });
    }
  }

  if (matches.length === 0) {
    throw new Error(`No enabled monitored repository matches ${repo}`);
  }

  return matches[0]!.controls;
}

async function removeOrphanWorktree(
  github: GitHubControls,
  config: AppConfig,
  repo: string,
  issueNumber: number,
): Promise<boolean> {
  const worktreePath = worktreePathForIssue(config, repo, issueNumber);
  try {
    await fs.access(worktreePath);
  } catch {
    return false;
  }

  await clearAgentSession(worktreePath).catch(() => {});
  await github.removeStaleWorktree(worktreePath);
  return true;
}

export async function clearOrphanedIssue(
  db: Database.Database,
  repoRoot: string,
  options: {
    repo: string;
    number: number;
    trackedKeys?: Set<string>;
    removeWorktree?: boolean;
  },
): Promise<ClearOrphanedResult> {
  const repo = options.repo.trim();
  const issueNumber = options.number;
  if (!repo || !Number.isFinite(issueNumber) || issueNumber <= 0) {
    throw new Error("repo and a positive issue number are required");
  }

  const key = issueKey(repo, issueNumber);
  if (options.trackedKeys?.has(key)) {
    throw new Error(
      `Issue ${repo}#${issueNumber} is currently tracked by the bot and is not orphaned`,
    );
  }

  const config = loadAppConfig(db, repoRoot);
  const github = await resolveGitHubForRepo(db, config, repo);
  const runtimeRepo = github.getRuntime().repo;

  await github.removeIssueLabel(issueNumber, config.processingLabel);

  let worktreeRemoved = false;
  if (options.removeWorktree !== false) {
    worktreeRemoved = await removeOrphanWorktree(
      github,
      config,
      runtimeRepo,
      issueNumber,
    ).catch(() => false);
  }

  invalidateProcessingScanCache();

  return {
    repo: runtimeRepo,
    number: issueNumber,
    worktreeRemoved,
  };
}

export async function clearAllOrphanedIssues(
  db: Database.Database,
  repoRoot: string,
  options: {
    trackedKeys?: Set<string>;
    removeWorktree?: boolean;
  } = {},
): Promise<ClearOrphanedResult[]> {
  const config = loadAppConfig(db, repoRoot);
  const orphaned = await scanOrphanedProcessingIssues(db, config, { force: true });
  const tracked = options.trackedKeys ?? new Set<string>();
  const results: ClearOrphanedResult[] = [];

  for (const issue of orphaned) {
    if (tracked.has(issueKey(issue.repo, issue.number))) {
      continue;
    }

    results.push(
      await clearOrphanedIssue(db, repoRoot, {
        repo: issue.repo,
        number: issue.number,
        trackedKeys: tracked,
        removeWorktree: options.removeWorktree,
      }),
    );
  }

  invalidateProcessingScanCache();
  return results;
}

export async function buildActiveIssuesStatus(
  db: Database.Database,
  repoRoot: string,
  botRunner: BotRunner | null,
): Promise<BotStatusResponse> {
  const config = loadAppConfig(db, repoRoot);
  const activity = listActivityLog(db, 100);
  const recentCompletions = extractRecentCompletions(activity);

  const baseStatus: BotStatusSnapshot =
    botRunner?.getStatus() ?? {
      running: false,
      pollInProgress: false,
      nextPollAt: null,
      pollIntervalMs: config.pollIntervalMs,
      provider: config.llmProvider,
      botUsername: config.botUsername.trim() || null,
      mentionTriggerEnabled: config.mentionTriggerEnabled,
      activeIssues: [],
      monitoredRepos: listMonitoredRepos(db).map((row) => ({
        id: row.id,
        name: row.name,
        repo: row.github_repo ?? row.local_path,
        enabled: row.enabled === 1,
      })),
    };

  const orphaned = await scanOrphanedProcessingIssues(db, config);
  const activeIssues = mergeActiveIssues(baseStatus.activeIssues, orphaned);

  return {
    ...baseStatus,
    activeIssues,
    recentCompletions,
  };
}
