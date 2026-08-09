import type { GitHubIssue, IssueMode } from "./github-controls.js";
import type { PullRequestRefs } from "./github-mentions.js";
import { formatNeedsInfoForPrompt, formatNeedsInfoRepliesForPrompt } from "./needs-info.js";

export type AgentPromptOptions = {
  planOutputPath?: string;
  latestPlanComment?: string;
  linkedReposPrompt?: string;
  needsInfoPrompt?: string;
  needsInfoReplies?: string;
  requestNeedsInfoScript?: string;
  mentionInstruction?: string;
  existingPullRequest?: PullRequestRefs;
};

export function buildAgentPrompt(
  issue: GitHubIssue,
  repository: string,
  mode: IssueMode,
  options: AgentPromptOptions = {},
): string {
  const existingPr = options.existingPullRequest;
  const targetLabel = existingPr ? "pull request" : "issue";
  const lines = [
    existingPr
      ? "You are working inside a git worktree for an existing GitHub pull request."
      : "You are working inside a git worktree for a GitHub issue fix.",
    `Mode: ${mode}`,
    `Repository: ${repository}`,
    existingPr
      ? `Pull request #${issue.number}: ${issue.title ?? "(untitled)"}`
      : `Issue #${issue.number}: ${issue.title ?? "(untitled)"}`,
    `${existingPr ? "PR" : "Issue"} URL: ${issue.html_url ?? "(unknown)"}`,
    ...(existingPr
      ? [
          `PR head branch: ${existingPr.headRefName}`,
          `PR base branch: ${existingPr.baseRefName}`,
        ]
      : []),
    "",
    `${existingPr ? "PR" : "Issue"} body:`,
    issue.body?.trim() || "(empty)",
    "",
    "Task:",
    ...(mode === "plan"
      ? [
          `- Analyze the ${targetLabel} and propose a concrete implementation plan.`,
          "- Do not modify application source files.",
          "- If work spans another linked repository, create sub-issues there and reference them in the plan.",
          "- Do not run git commit, git push, or create PRs.",
          "- Output only the implementation plan with clear, numbered steps.",
        ]
      : existingPr
        ? [
            "- Read CONTEXT.md in the repo root if it exists; use its domain language and constraints.",
            "- Implement the requested changes on this existing pull request's head branch.",
            "- Use red-green-refactor: write a failing test first, then implement until it passes.",
            "- Run the relevant test file after each change; run the full test suite before finishing.",
            "- If work belongs in another linked repository, create a sub-issue there instead of changing the wrong repo.",
            "- Do not run git commit, git push, or create PRs.",
            "- Leave the worktree with file changes staged or unstaged; another process will commit and push to the existing PR branch.",
            "- Do not open a new pull request.",
          ]
        : [
            "- Read CONTEXT.md in the repo root if it exists; use its domain language and constraints.",
            "- Implement a minimal, correct fix for this issue in this repository.",
            "- Use red-green-refactor: write a failing test first, then implement until it passes.",
            "- Run the relevant test file after each change; run the full test suite before finishing.",
            "- If work belongs in another linked repository, create a sub-issue there instead of changing the wrong repo.",
            "- Do not run git commit, git push, or create PRs.",
            "- Leave the worktree with file changes staged or unstaged; another process will commit and open the PR.",
          ]),
  ];

  if (options.requestNeedsInfoScript) {
    lines.push("", formatNeedsInfoForPrompt(options.requestNeedsInfoScript));
  }

  if (options.needsInfoPrompt) {
    lines.push("", options.needsInfoPrompt);
  }

  if (options.needsInfoReplies?.trim()) {
    lines.push("", formatNeedsInfoRepliesForPrompt(options.needsInfoReplies));
  }

  if (mode === "development" && options.mentionInstruction?.trim()) {
    lines.push("", options.mentionInstruction.trim());
  }

  if (options.linkedReposPrompt) {
    lines.push("", options.linkedReposPrompt);
  }

  if (mode === "plan") {
    if (!options.planOutputPath) {
      throw new Error("planOutputPath is required for plan mode prompts");
    }
    lines.push(
      "",
      "Write the final plan to this exact file path:",
      options.planOutputPath,
      "",
      "The file must be markdown and include:",
      "1) Problem summary",
      "2) Proposed changes",
      "3) Validation/test plan",
      "Do not create a PR in plan mode.",
    );
  } else {
    const planComment = options.latestPlanComment?.trim() ?? "";
    lines.push(
      "",
      planComment
        ? "Follow this previously generated plan comment as the implementation source of truth:\n\n" +
          planComment
        : existingPr
          ? "No prior AI plan comment was found. Implement based on the pull request details and maintainer instructions."
          : "No prior AI plan comment was found. Implement based on issue details.",
    );
  }

  return lines.join("\n");
}
