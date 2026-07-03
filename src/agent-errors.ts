import { CursorAgentError, RateLimitError } from "@cursor/sdk";
import { ClaudeAgentError } from "./claude-controls.js";
import { CursorAgentRunError } from "./cursor-controls.js";

const LIMIT_ERROR_PATTERN =
  /session limit|rate limit|out of tokens|token limit|usage limit|maximum number of turns|max turns/i;

type ClaudeLimitPayload = {
  api_error_status?: number;
  result?: string;
};

export function shouldPreserveWorktreeOnError(
  userMessage: string,
  rawOutput = "",
): boolean {
  if (LIMIT_ERROR_PATTERN.test(userMessage)) {
    return true;
  }

  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return false;
  }

  try {
    const payload = JSON.parse(trimmed) as ClaudeLimitPayload;
    if (payload.api_error_status === 429) {
      return true;
    }
    if (payload.result && LIMIT_ERROR_PATTERN.test(payload.result)) {
      return true;
    }
  } catch {
    if (LIMIT_ERROR_PATTERN.test(trimmed)) {
      return true;
    }
  }

  return false;
}

export function shouldPreserveWorktree(error: unknown): boolean {
  if (error instanceof ClaudeAgentError) {
    return error.preserveWorktree;
  }

  if (error instanceof RateLimitError) {
    return true;
  }

  if (error instanceof CursorAgentError) {
    if (error.status === 429) {
      return true;
    }
    if (error.isRetryable && LIMIT_ERROR_PATTERN.test(error.message)) {
      return true;
    }
  }

  if (error instanceof Error) {
    return shouldPreserveWorktreeOnError(error.message);
  }

  return false;
}

export function getAgentSessionIdFromError(error: unknown): string | undefined {
  if (error instanceof ClaudeAgentError) {
    return error.sessionId;
  }
  if (error instanceof CursorAgentRunError) {
    return error.sessionId;
  }
  return undefined;
}
