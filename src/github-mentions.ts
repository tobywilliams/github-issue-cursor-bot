import type { IssueComment } from "./needs-info.js";
import type { GitHubIssue } from "./github-controls.js";
import { NEEDS_INFO_COMMENT_HEADER } from "./needs-info.js";

export type MentionComment = IssueComment & {
  id: number;
  issueNumber: number;
};

export type PullRequestRefs = {
  number: number;
  url: string;
  headRefName: string;
  baseRefName: string;
  isCrossRepository: boolean;
};

export type MentionCandidate = {
  issue: GitHubIssue;
  mentionInstruction: string;
  commentIds: number[];
  pullRequest?: PullRequestRefs;
};

export function isPullRequestIssue(issue: GitHubIssue): boolean {
  return Boolean(issue.pull_request);
}

/** Comment openings the bot itself posts — never treat these as mention triggers. */
const BOT_AUTOMATION_COMMENT_PREFIXES = [
  NEEDS_INFO_COMMENT_HEADER,
  "## No code changes",
  "## AI Plan",
  "## Automation failed",
  "## Linked sub-issues created",
  "AI plan run completed",
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse configured mention aliases.
 * Accepts a single name or comma-separated list (no @). Does not need to be a
 * real GitHub user — `@cursor-bot` / `/cursor-bot` in comment text is enough.
 */
export function parseMentionAliases(configured: string): string[] {
  const aliases: string[] = [];
  for (const part of configured.split(",")) {
    const login = part.trim().replace(/^@/, "");
    if (!login) {
      continue;
    }
    const withoutBotSuffix = login.replace(/\[bot\]$/i, "");
    for (const candidate of [login, withoutBotSuffix]) {
      if (
        candidate &&
        !aliases.some((existing) => existing.toLowerCase() === candidate.toLowerCase())
      ) {
        aliases.push(candidate);
      }
    }
  }
  return aliases;
}

/** @deprecated Use parseMentionAliases — kept for call-site clarity. */
export function mentionLoginsForBot(botLogin: string): string[] {
  return parseMentionAliases(botLogin);
}

export function primaryMentionAlias(configured: string): string | null {
  return parseMentionAliases(configured)[0] ?? null;
}

/** Human-readable trigger examples for UI/docs, e.g. `@cursor-bot` or `/cursor-bot`. */
export function formatMentionTriggerExamples(configured: string): string {
  const primary = primaryMentionAlias(configured);
  if (!primary) {
    return "@<bot>";
  }
  return `@${primary} or /${primary}`;
}

function commentLooksLikeBotAutomation(body: string): boolean {
  const trimmed = body.trimStart();
  return BOT_AUTOMATION_COMMENT_PREFIXES.some((prefix) =>
    trimmed.toLowerCase().startsWith(prefix.toLowerCase()),
  );
}

export function commentMentionsBot(body: string, botLogin: string): boolean {
  const aliases = parseMentionAliases(botLogin);
  if (aliases.length === 0 || !body.trim()) {
    return false;
  }

  return aliases.some((alias) => {
    const escaped = escapeRegExp(alias);
    // @alias — classic mention (works even if the login is not a real GitHub user)
    const atMention = new RegExp(
      `(^|[^A-Za-z0-9_-])@${escaped}(?![A-Za-z0-9_-])`,
      "i",
    );
    // /alias — slash trigger that never depends on GitHub autocomplete
    const slashTrigger = new RegExp(
      `(^|[^A-Za-z0-9_-])/${escaped}(?![A-Za-z0-9_-])`,
      "i",
    );
    return atMention.test(body) || slashTrigger.test(body);
  });
}

/**
 * Skip comments authored as the bot identity (GitHub App / dedicated bot user),
 * or comments that are clearly automation output from this service.
 */
export function isBotAuthoredComment(
  authorLogin: string | undefined,
  botLogin: string,
  body?: string,
): boolean {
  if (body && commentLooksLikeBotAutomation(body)) {
    return true;
  }

  const author = authorLogin?.trim();
  if (!author) {
    return false;
  }

  const aliases = parseMentionAliases(botLogin);
  return aliases.some((login) => login.toLowerCase() === author.toLowerCase());
}

export function formatMentionInstruction(
  comments: MentionComment[],
  options: { isPullRequest?: boolean } = {},
): string {
  const target = options.isPullRequest ? "pull request" : "issue";
  const lines: string[] = [
    `A maintainer tagged you on this ${target}:`,
    "",
  ];

  for (const comment of comments) {
    const author = comment.authorLogin?.trim();
    const body = comment.body.trim();
    if (!body) {
      continue;
    }
    lines.push(author ? `**@${author}:**` : "**Maintainer:**", "", body, "");
  }

  return lines.join("\n").trim();
}

export function groupMentionCommentsByIssue(
  comments: MentionComment[],
): Map<number, MentionComment[]> {
  const byIssue = new Map<number, MentionComment[]>();

  // Comments arrive newest-first from the API; reverse within each issue so
  // the prompt reads chronologically, while still collecting all unprocessed.
  const chronological = [...comments].sort((a, b) => {
    const aTime = a.createdAt ? Date.parse(a.createdAt) : 0;
    const bTime = b.createdAt ? Date.parse(b.createdAt) : 0;
    if (aTime !== bTime) {
      return aTime - bTime;
    }
    return a.id - b.id;
  });

  for (const comment of chronological) {
    const existing = byIssue.get(comment.issueNumber) ?? [];
    existing.push(comment);
    byIssue.set(comment.issueNumber, existing);
  }

  return byIssue;
}

export function extractIssueNumberFromIssueUrl(issueUrl: string): number | null {
  const match = issueUrl.match(/\/issues\/(\d+)(?:\/|$|\?)/);
  if (!match?.[1]) {
    return null;
  }
  const number = Number(match[1]);
  return Number.isFinite(number) ? number : null;
}
