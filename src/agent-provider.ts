import {
  ClaudeControls,
  type ClaudeConfig,
} from "./claude-controls.js";
import {
  CursorControls,
  normalizeWebhookSecret,
  type AutomationRuntime,
  type CursorConfig,
} from "./cursor-controls.js";
import type { GitHubIssue, IssueMode } from "./github-controls.js";
import type { RunAgentOptions } from "./agent-session.js";

export type LlmProvider = "cursor" | "claude";

export type { RunAgentOptions };

export type IssueAgentControls = {
  provider: LlmProvider;
  usesAutomationWebhook(): boolean;
  buildAgentPrompt(
    issue: GitHubIssue,
    repository: string,
    mode: IssueMode,
    options?: {
      planOutputPath?: string;
      latestPlanComment?: string;
      linkedReposPrompt?: string;
    },
  ): string;
  runAgent(
    prompt: string,
    worktreePath: string,
    options?: RunAgentOptions,
  ): Promise<{ id: string }>;
  triggerAutomation?(
    issue: GitHubIssue,
    mode: IssueMode,
    runtime: AutomationRuntime,
  ): Promise<void>;
};

export function parseLlmProvider(raw: string | undefined): LlmProvider {
  const value = raw?.trim().toLowerCase() || "cursor";
  if (value === "cursor" || value === "claude") {
    return value;
  }
  throw new Error(`Unknown LLM_PROVIDER "${raw}". Use "cursor" or "claude".`);
}

export function createIssueAgentControls(options: {
  provider: LlmProvider;
  cursor: CursorConfig;
  claude: ClaudeConfig;
}): IssueAgentControls {
  if (options.provider === "claude") {
    const claude = new ClaudeControls(options.claude);
    return {
      provider: "claude",
      usesAutomationWebhook: () => claude.usesAutomationWebhook(),
      buildAgentPrompt: (...args) => claude.buildAgentPrompt(...args),
      runAgent: (prompt, worktreePath, options) =>
        claude.runAgent(prompt, worktreePath, options),
    };
  }

  const cursor = new CursorControls(options.cursor);
  return {
    provider: "cursor",
    usesAutomationWebhook: () => cursor.usesAutomationWebhook(),
    buildAgentPrompt: (...args) => cursor.buildAgentPrompt(...args),
    runAgent: (prompt, worktreePath, options) =>
      cursor.runAgent(prompt, worktreePath, options),
    triggerAutomation: (issue, mode, runtime) =>
      cursor.triggerAutomation(issue, mode, runtime),
  };
}

export { normalizeWebhookSecret };
