import type { GitHubIssue } from "./github-controls.js";

const AUTO_ISSUE_BRANCH_PREFIX = "auto/issue-";
const REFERENCE_SCORE = 10;
const MIN_KEYWORD_SCORE = 2;

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 40);
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "the",
  "for",
  "in",
  "on",
  "to",
  "and",
  "or",
  "of",
  "with",
  "fix",
  "add",
  "update",
  "make",
  "use",
  "issue",
]);

export type OpenPullRequestRef = {
  baseRefName: string;
  headRefName: string;
};

export function extractIssueReferences(text: string): number[] {
  const references = new Set<number>();
  for (const match of text.matchAll(/(?:^|\s)#(\d+)\b/g)) {
    const issueNumber = Number(match[1]);
    if (issueNumber > 0) {
      references.add(issueNumber);
    }
  }
  return [...references];
}

export function significantTitleWords(title: string): string[] {
  return slugify(title)
    .split("-")
    .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
}

export function parseAutoIssueBranch(
  branchName: string,
): { issueNumber: number; slug: string } | null {
  const match = branchName.match(/^auto\/issue-(\d+)-(.+)$/);
  if (!match) {
    return null;
  }

  return {
    issueNumber: Number(match[1]),
    slug: match[2],
  };
}

export function scoreBranchRelevance(
  branchName: string,
  issue: GitHubIssue,
  options: {
    referencedIssues?: number[];
    stackTipBranches?: Set<string>;
  } = {},
): number {
  const parsed = parseAutoIssueBranch(branchName);
  if (!parsed || parsed.issueNumber === issue.number) {
    return 0;
  }

  let score = 0;
  const referencedIssues =
    options.referencedIssues ?? extractIssueReferences(issue.body ?? "");

  if (referencedIssues.includes(parsed.issueNumber)) {
    score += REFERENCE_SCORE;
  }

  const titleWords = significantTitleWords(issue.title ?? "");
  const branchWords = parsed.slug.split("-").filter((word) => word.length > 2);
  score += titleWords.filter((word) => branchWords.includes(word)).length;

  if (options.stackTipBranches?.has(branchName)) {
    score += 1;
  }

  return score;
}

export function resolveDevelopmentBaseBranch(
  issue: GitHubIssue,
  defaultBaseBranch: string,
  remoteBranches: string[],
  openPullRequests: OpenPullRequestRef[] = [],
): string {
  const stackTipBranches = new Set(
    openPullRequests
      .filter((pullRequest) =>
        pullRequest.baseRefName.startsWith(AUTO_ISSUE_BRANCH_PREFIX),
      )
      .map((pullRequest) => pullRequest.headRefName),
  );

  const referencedIssues = extractIssueReferences(issue.body ?? "");
  let bestBranch = "";
  let bestScore = 0;

  for (const branchName of remoteBranches) {
    if (!branchName.startsWith(AUTO_ISSUE_BRANCH_PREFIX)) {
      continue;
    }

    const score = scoreBranchRelevance(branchName, issue, {
      referencedIssues,
      stackTipBranches,
    });

    if (score > bestScore) {
      bestScore = score;
      bestBranch = branchName;
    }
  }

  if (bestScore >= MIN_KEYWORD_SCORE) {
    return bestBranch;
  }

  return defaultBaseBranch;
}
