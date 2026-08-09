import { Agent } from "@cursor/sdk";
import { buildAgentPrompt, type AgentPromptOptions } from "./agent-prompt.js";
import type { RunAgentOptions } from "./agent-session.js";
import type { GitHubIssue, IssueMode } from "./github-controls.js";

export type CursorConfig = {
  cursorApiKey: string;
  cursorModel: string;
  automationWebhookUrl: string;
  automationWebhookSecret: string;
};

export type AutomationRuntime = {
  repository: string;
  baseBranch: string;
  headBranch?: string;
  isPullRequest?: boolean;
  pullRequestUrl?: string;
};

export class CursorAgentRunError extends Error {
  constructor(
    message: string,
    readonly sessionId?: string,
  ) {
    super(message);
    this.name = "CursorAgentRunError";
  }
}

/** Accept raw token or full "Authorization: Bearer crsr_..." copied from Automations UI. */
export function normalizeWebhookSecret(raw: string): string {
  let value = raw.trim();
  if (!value) {
    return "";
  }
  if (/^authorization:\s*/i.test(value)) {
    value = value.replace(/^authorization:\s*/i, "");
  }
  if (/^bearer\s+/i.test(value)) {
    value = value.replace(/^bearer\s+/i, "");
  }
  return value.trim();
}

export class CursorControls {
  constructor(private readonly config: CursorConfig) {}

  usesAutomationWebhook(): boolean {
    return Boolean(this.config.automationWebhookUrl);
  }

  buildAgentPrompt(
    issue: GitHubIssue,
    repository: string,
    mode: IssueMode,
    options: AgentPromptOptions = {},
  ): string {
    return buildAgentPrompt(issue, repository, mode, options);
  }

  async triggerAutomation(
    issue: GitHubIssue,
    mode: IssueMode,
    runtime: AutomationRuntime,
  ): Promise<void> {
    if (!this.config.automationWebhookUrl) {
      throw new Error(
        "CURSOR_AUTOMATION_WEBHOOK_URL must be set to trigger automation mode",
      );
    }

    const payload = {
      source: "github-issue-bot",
      mode,
      repository: runtime.repository,
      baseBranch: runtime.baseBranch,
      ...(runtime.headBranch ? { headBranch: runtime.headBranch } : {}),
      ...(runtime.isPullRequest
        ? {
            isPullRequest: true,
            pullRequestUrl: runtime.pullRequestUrl ?? issue.html_url ?? "",
          }
        : {}),
      issue: {
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        url: issue.html_url ?? "",
        labels: (issue.labels ?? []).map((label) => label.name).filter(Boolean),
      },
      triggeredAt: new Date().toISOString(),
    };

    const response = await fetch(this.config.automationWebhookUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.config.automationWebhookSecret
          ? { authorization: `Bearer ${this.config.automationWebhookSecret}` }
          : {}),
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Cursor automation webhook failed with ${response.status} ${response.statusText}${
          body ? `: ${body}` : ""
        }`,
      );
    }
  }

  async runAgent(
    prompt: string,
    worktreePath: string,
    options: RunAgentOptions = {},
  ): Promise<{ id: string }> {
    const agentOptions = {
      apiKey: this.config.cursorApiKey,
      model: { id: this.config.cursorModel },
      local: { cwd: worktreePath },
    };

    let agentId: string | undefined;
    const agent = options.resumeSessionId
      ? await Agent.resume(options.resumeSessionId, agentOptions)
      : await Agent.create(agentOptions);

    agentId = agent.agentId;

    try {
      const run = await agent.send(prompt);
      const result = await run.wait();

      if (result.status === "error") {
        throw new CursorAgentRunError(
          `Cursor run returned error status for run id ${result.id}`,
          agentId,
        );
      }

      return { id: agent.agentId };
    } catch (error) {
      if (error instanceof CursorAgentRunError) {
        throw error;
      }
      throw new CursorAgentRunError(
        error instanceof Error ? error.message : String(error),
        agentId,
      );
    } finally {
      agent.close();
    }
  }
}
