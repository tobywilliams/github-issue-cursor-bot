import type { GitHubIssue, IssueMode } from "./github-controls.js";

export function buildAgentPrompt(
  issue: GitHubIssue,
  repository: string,
  mode: IssueMode,
  options: {
    planOutputPath?: string;
    latestPlanComment?: string;
    linkedReposPrompt?: string;
  } = {},
): string {
  const lines = [
    "You are working inside a git worktree for a GitHub issue fix.",
    `Mode: ${mode}`,
    `Repository: ${repository}`,
    `Issue #${issue.number}: ${issue.title ?? "(untitled)"}`,
    `Issue URL: ${issue.html_url ?? "(unknown)"}`,
    "",
    "Issue body:",
    issue.body?.trim() || "(empty)",
    "",
    "Task:",
    ...(mode === "plan"
      ? [
          "- Analyze the issue and propose a concrete implementation plan.",
          "- Do not modify application source files.",
          "- If work spans another linked repository, create sub-issues there and reference them in the plan.",
          "- Do not run git commit, git push, or create PRs.",
          "- Output only the implementation plan with clear, numbered steps.",
        ]
      : [
          "- Implement a minimal, correct fix for this issue in this repository.",
          "- Add or update tests when appropriate.",
          "- If work belongs in another linked repository, create a sub-issue there instead of changing the wrong repo.",
          "- Do not run git commit, git push, or create PRs.",
          "- Leave the worktree with file changes staged or unstaged; another process will commit and open the PR.",
        ]),
  ];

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
        : "No prior AI plan comment was found. Implement based on issue details.",
    );
  }

  return lines.join("\n");
}
