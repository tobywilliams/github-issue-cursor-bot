import fs from "node:fs/promises";
import path from "node:path";
import type { GitHubIssue, IssueMode } from "./github-controls.js";
import { formatNeedsInfoRepliesForPrompt } from "./needs-info.js";

export const AGENT_SESSION_FILENAME = ".cursor-issue-bot-session.json";

export type RunAgentOptions = {
  resumeSessionId?: string;
};

export type AgentSessionRecord = {
  provider: "cursor" | "claude";
  sessionId: string;
  issueNumber: number;
  updatedAt: string;
};

export function getAgentSessionFilePath(worktreePath: string): string {
  return path.join(worktreePath, AGENT_SESSION_FILENAME);
}

export async function readAgentSession(
  worktreePath: string,
): Promise<AgentSessionRecord | null> {
  try {
    const raw = await fs.readFile(getAgentSessionFilePath(worktreePath), "utf8");
    const parsed = JSON.parse(raw) as Partial<AgentSessionRecord>;
    if (
      (parsed.provider === "cursor" || parsed.provider === "claude") &&
      typeof parsed.sessionId === "string" &&
      parsed.sessionId.length > 0 &&
      typeof parsed.issueNumber === "number"
    ) {
      return {
        provider: parsed.provider,
        sessionId: parsed.sessionId,
        issueNumber: parsed.issueNumber,
        updatedAt: parsed.updatedAt ?? "",
      };
    }
  } catch {
    // No session file or invalid contents.
  }
  return null;
}

export async function writeAgentSession(
  worktreePath: string,
  record: AgentSessionRecord,
): Promise<void> {
  await fs.writeFile(
    getAgentSessionFilePath(worktreePath),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  );
}

export async function clearAgentSession(worktreePath: string): Promise<void> {
  await fs.rm(getAgentSessionFilePath(worktreePath), { force: true });
}

export function buildResumeAgentPrompt(
  issue: GitHubIssue,
  mode: IssueMode,
  options: {
    planOutputPath?: string;
    linkedReposPrompt?: string;
    needsInfoReplies?: string;
    mentionInstruction?: string;
    existingPullRequest?: boolean;
  } = {},
): string {
  const target = options.existingPullRequest ? "pull request" : "issue";
  const lines = [
    "Resume this interrupted agent session.",
    `Continue working on GitHub ${target} #${issue.number}: ${issue.title ?? "(untitled)"}.`,
    "Pick up exactly where you left off; do not restart from scratch.",
    "",
    ...(mode === "plan"
      ? [
          "- Finish the implementation plan.",
          "- Do not modify application source files.",
          "- Do not run git commit, git push, or create PRs.",
        ]
      : [
          "- Continue implementing the requested changes.",
          "- Do not run git commit, git push, or create PRs.",
          options.existingPullRequest
            ? "- Leave file changes in the worktree for another process to commit and push to the existing PR branch."
            : "- Leave file changes in the worktree for another process to commit.",
          ...(options.existingPullRequest
            ? ["- Do not open a new pull request."]
            : []),
        ]),
  ];

  if (mode === "plan" && options.planOutputPath) {
    lines.push(
      "",
      "Write the final plan to this exact file path:",
      options.planOutputPath,
    );
  }

  if (options.linkedReposPrompt) {
    lines.push("", options.linkedReposPrompt);
  }

  if (options.needsInfoReplies?.trim()) {
    lines.push("", formatNeedsInfoRepliesForPrompt(options.needsInfoReplies));
  }

  if (mode === "development" && options.mentionInstruction?.trim()) {
    lines.push("", options.mentionInstruction.trim());
  }

  return lines.join("\n");
}
