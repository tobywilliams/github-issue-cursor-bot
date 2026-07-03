import { spawn } from "node:child_process";
import { shouldPreserveWorktreeOnError } from "./agent-errors.js";
import { buildAgentPrompt } from "./agent-prompt.js";
import type { GitHubIssue, IssueMode } from "./github-controls.js";
import type { RunAgentOptions } from "./agent-session.js";

type ClaudeResultPayload = {
  subtype?: string;
  is_error?: boolean;
  api_error_status?: number;
  result?: string;
  session_id?: string;
  num_turns?: number;
  stop_reason?: string;
  permission_denials?: Array<{ tool_name?: string; reason?: string }>;
};

export type ClaudeConfig = {
  claudeBin: string;
  maxTurns: number;
  allowedTools: string;
  permissionMode: string;
  bareMode: boolean;
};

function extractClaudeSessionId(output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const payload = JSON.parse(trimmed) as ClaudeResultPayload;
    return payload.session_id;
  } catch {
    return undefined;
  }
}

export function formatClaudeErrorMessage(payload: ClaudeResultPayload): string {
  const parts: string[] = [];

  const result = payload.result?.trim();
  if (result) {
    parts.push(result);
  }

  if (payload.api_error_status) {
    parts.push(`HTTP ${payload.api_error_status}`);
  }

  if (payload.num_turns !== undefined) {
    parts.push(`${payload.num_turns} turn${payload.num_turns === 1 ? "" : "s"} used`);
  }

  if (payload.stop_reason) {
    parts.push(`stopped: ${payload.stop_reason}`);
  }

  const denials = (payload.permission_denials ?? [])
    .map((denial) => `${denial.tool_name ?? "tool"}: ${denial.reason ?? "denied"}`)
    .join("; ");
  if (denials) {
    parts.push(`permission denials: ${denials}`);
  }

  if (parts.length > 0) {
    return parts.join(" · ");
  }

  return `Claude Code run failed (${payload.subtype ?? "unknown"})`;
}

export class ClaudeAgentError extends Error {
  readonly userMessage: string;
  readonly preserveWorktree: boolean;
  readonly sessionId?: string;

  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly rawOutput: string,
    userMessage?: string,
    sessionId?: string,
  ) {
    super(message);
    this.name = "ClaudeAgentError";
    this.userMessage = userMessage ?? message;
    this.sessionId = sessionId;
    this.preserveWorktree = shouldPreserveWorktreeOnError(
      this.userMessage,
      rawOutput,
    );
  }
}

export class ClaudeControls {
  constructor(private readonly config: ClaudeConfig) {}

  usesAutomationWebhook(): boolean {
    return false;
  }

  buildAgentPrompt(
    issue: GitHubIssue,
    repository: string,
    mode: IssueMode,
    options: {
      planOutputPath?: string;
      latestPlanComment?: string;
      linkedReposPrompt?: string;
    } = {},
  ): string {
    return buildAgentPrompt(issue, repository, mode, options);
  }

  async runAgent(
    prompt: string,
    worktreePath: string,
    options: RunAgentOptions = {},
  ): Promise<{ id: string }> {
    const args = [
      ...(this.config.bareMode ? ["--bare"] : []),
      ...(options.resumeSessionId
        ? ["--resume", options.resumeSessionId]
        : []),
      "-p",
      prompt,
      "--permission-mode",
      this.config.permissionMode,
      "--allowedTools",
      this.config.allowedTools,
      "--max-turns",
      String(this.config.maxTurns),
      "--output-format",
      "json",
    ];

    const { stdout, stderr, exitCode } = await this.runCommand(args, worktreePath);
    const rawOutput = stderr || stdout;
    const sessionId = extractClaudeSessionId(stdout) ?? extractClaudeSessionId(rawOutput);

    if (exitCode !== 0) {
      const userMessage = formatClaudeCliOutput(rawOutput) ??
        `Claude Code exited with code ${exitCode ?? "unknown"}`;
      throw new ClaudeAgentError(
        userMessage,
        exitCode,
        rawOutput,
        userMessage,
        sessionId,
      );
    }

    let payload: ClaudeResultPayload;
    try {
      payload = JSON.parse(stdout) as ClaudeResultPayload;
    } catch {
      const snippet = rawOutput.trim().slice(0, 200);
      const userMessage = snippet
        ? `Claude Code returned invalid JSON: ${snippet}`
        : "Claude Code returned invalid JSON";
      throw new ClaudeAgentError(
        userMessage,
        exitCode,
        rawOutput,
        userMessage,
        sessionId,
      );
    }

    if (payload.is_error || payload.subtype !== "success") {
      const userMessage = formatClaudeErrorMessage(payload);
      throw new ClaudeAgentError(
        userMessage,
        exitCode,
        rawOutput,
        userMessage,
        payload.session_id ?? sessionId,
      );
    }

    return { id: payload.session_id ?? "unknown" };
  }

  private async runCommand(
    args: string[],
    cwd: string,
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return await new Promise((resolve, reject) => {
      const proc = spawn(this.config.claudeBin, args, {
        cwd,
        env: process.env,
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

      proc.on("error", (error) => {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          reject(
            new ClaudeAgentError(
              `Claude Code CLI not found at "${this.config.claudeBin}". Install with: npm install -g @anthropic-ai/claude-code`,
              null,
              "",
            ),
          );
          return;
        }
        reject(error);
      });

      proc.on("close", (code) => {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode: code });
      });
    });
  }
}

function formatClaudeCliOutput(output: string): string | null {
  const trimmed = output.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const payload = JSON.parse(trimmed) as ClaudeResultPayload;
    if (payload.result || payload.is_error || payload.subtype) {
      return formatClaudeErrorMessage(payload);
    }
  } catch {
    // Not JSON — fall through to plain text.
  }

  return trimmed.length <= 300 ? trimmed : `${trimmed.slice(0, 300)}…`;
}
