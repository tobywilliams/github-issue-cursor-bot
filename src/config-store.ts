import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import {
  getAllSettings,
  getSetting,
  setSettings,
  type LinkedRepoRow,
  listLinkedRepos,
  listMonitoredRepos,
} from "./db/database.js";
import {
  loadLinkedReposConfig,
  resolveLinkedReposConfigPath,
} from "./linked-repos.js";
import {
  getWorktreeBotDir,
  LINKED_REPOS_COPY_FILENAME,
} from "./worktree-context.js";
import {
  parseLlmProvider,
  normalizeWebhookSecret,
  type LlmProvider,
} from "./agent-provider.js";
import type { LinkedReposConfig } from "./linked-repos.js";

export const SECRET_SETTING_KEYS = new Set([
  "CURSOR_API_KEY",
  "CURSOR_AUTOMATION_WEBHOOK_SECRET",
]);

export type SettingDefinition = {
  key: string;
  label: string;
  description: string;
  type: "text" | "number" | "boolean" | "select" | "secret";
  defaultValue: string;
  options?: string[];
  min?: number;
  group: "provider" | "github" | "claude" | "cursor" | "runtime";
};

export const SETTING_DEFINITIONS: SettingDefinition[] = [
  {
    key: "LLM_PROVIDER",
    label: "LLM provider",
    description: "Agent backend for plan and development runs.",
    type: "select",
    defaultValue: "cursor",
    options: ["cursor", "claude"],
    group: "provider",
  },
  {
    key: "CURSOR_API_KEY",
    label: "Cursor API key",
    description: "Required for local Cursor runs when no automation webhook is set.",
    type: "secret",
    defaultValue: "",
    group: "cursor",
  },
  {
    key: "CURSOR_MODEL",
    label: "Cursor model",
    description: "Model slug passed to the Cursor SDK.",
    type: "text",
    defaultValue: "composer-2.5",
    group: "cursor",
  },
  {
    key: "CURSOR_AUTOMATION_WEBHOOK_URL",
    label: "Automation webhook URL",
    description: "When set, issues are sent to Cursor Automations instead of local worktrees.",
    type: "text",
    defaultValue: "",
    group: "cursor",
  },
  {
    key: "CURSOR_AUTOMATION_WEBHOOK_SECRET",
    label: "Automation webhook secret",
    description: "Token from Automations → Webhook → Generate auth header.",
    type: "secret",
    defaultValue: "",
    group: "cursor",
  },
  {
    key: "CLAUDE_BIN",
    label: "Claude CLI path",
    description: "Path to the Claude Code executable.",
    type: "text",
    defaultValue: "claude",
    group: "claude",
  },
  {
    key: "CLAUDE_MAX_TURNS",
    label: "Claude max turns",
    description: "Maximum agent iterations per issue run.",
    type: "number",
    defaultValue: "25",
    min: 1,
    group: "claude",
  },
  {
    key: "CLAUDE_ALLOWED_TOOLS",
    label: "Claude allowed tools",
    description: "Comma-separated tools to auto-approve.",
    type: "text",
    defaultValue: "Bash,Read,Edit",
    group: "claude",
  },
  {
    key: "CLAUDE_PERMISSION_MODE",
    label: "Claude permission mode",
    description: "Permission mode for headless Claude runs.",
    type: "text",
    defaultValue: "acceptEdits",
    group: "claude",
  },
  {
    key: "CLAUDE_BARE_MODE",
    label: "Claude bare mode",
    description:
      "When true, pass --bare and use ANTHROPIC_API_KEY (pay-per-token CI). When false, use Claude Code subscription login / CLAUDE_CODE_OAUTH_TOKEN (required for Docker/NAS work plans).",
    type: "boolean",
    defaultValue: "false",
    group: "claude",
  },
  {
    key: "GITHUB_PLAN_ISSUE_LABEL",
    label: "Plan issue label",
    description: "Label that triggers plan mode.",
    type: "text",
    defaultValue: "cursor-plan",
    group: "github",
  },
  {
    key: "GITHUB_DEVELOPMENT_ISSUE_LABEL",
    label: "Development issue label",
    description: "Label that triggers development mode.",
    type: "text",
    defaultValue: "cursor-bot",
    group: "github",
  },
  {
    key: "GITHUB_PLAN_COMPLETED_LABEL",
    label: "Plan completed label",
    description: "Applied after plan mode posts a comment.",
    type: "text",
    defaultValue: "cursor-plan-completed",
    group: "github",
  },
  {
    key: "GITHUB_DEVELOPMENT_TRIGGERED_LABEL",
    label: "Development triggered label",
    description: "Applied after development mode starts.",
    type: "text",
    defaultValue: "cursor-bot-triggered",
    group: "github",
  },
  {
    key: "GITHUB_PROCESSING_LABEL",
    label: "Processing label",
    description: "Applied while an issue is being processed.",
    type: "text",
    defaultValue: "cursor-bot-processing",
    group: "github",
  },
  {
    key: "GITHUB_ERROR_LABEL",
    label: "Error label",
    description: "Applied when automation fails.",
    type: "text",
    defaultValue: "cursor-bot-error",
    group: "github",
  },
  {
    key: "GITHUB_NEEDS_INFO_LABEL",
    label: "Needs info label",
    description: "Applied when the agent posts questions and waits for maintainer replies.",
    type: "text",
    defaultValue: "cursor-bot-needs-info",
    group: "github",
  },
  {
    key: "GITHUB_BOT_USERNAME",
    label: "Bot mention alias",
    description:
      "Trigger name(s) for comments — no @. Use @alias or /alias in issues (does not need to be a real GitHub user). Comma-separated for multiple, e.g. cursor-bot,toby-bot. Empty falls back to gh auth login.",
    type: "text",
    defaultValue: "cursor-bot",
    group: "github",
  },
  {
    key: "GITHUB_MENTION_TRIGGER_ENABLED",
    label: "Mention triggers",
    description:
      "When enabled, @alias or /alias on an open issue or pull request triggers development mode.",
    type: "boolean",
    defaultValue: "true",
    group: "github",
  },
  {
    key: "GITHUB_POLL_INTERVAL_MS",
    label: "Poll interval (ms)",
    description: "How often to check GitHub for new issues.",
    type: "number",
    defaultValue: "30000",
    min: 5000,
    group: "runtime",
  },
  {
    key: "GITHUB_ISSUE_WORKTREE_ROOT",
    label: "Worktree root",
    description: "Directory for temporary git worktrees.",
    type: "text",
    defaultValue: "",
    group: "runtime",
  },
  {
    key: "WEB_PORT",
    label: "Web UI port",
    description: "Port for the browser control panel.",
    type: "number",
    defaultValue: "3847",
    min: 1024,
    group: "runtime",
  },
];

export type AppConfig = {
  llmProvider: LlmProvider;
  cursorApiKey: string;
  cursorModel: string;
  claudeBin: string;
  claudeMaxTurns: number;
  claudeAllowedTools: string;
  claudePermissionMode: string;
  claudeBareMode: boolean;
  planIssueLabel: string;
  developmentIssueLabel: string;
  planCompletedLabel: string;
  developmentTriggeredLabel: string;
  processingLabel: string;
  errorLabel: string;
  needsInfoLabel: string;
  botUsername: string;
  mentionTriggerEnabled: boolean;
  pollIntervalMs: number;
  automationWebhookUrl: string;
  automationWebhookSecret: string;
  worktreeRoot: string;
  webPort: number;
};

function envOrSetting(
  db: Database.Database | null,
  key: string,
  defaultValue: string,
): string {
  const envValue = process.env[key]?.trim();
  if (envValue) {
    return envValue;
  }
  if (db) {
    const stored = getSetting(db, key);
    if (stored !== undefined) {
      return stored;
    }
  }
  return defaultValue;
}

export function loadAppConfig(
  db: Database.Database | null,
  repoRoot: string,
): AppConfig {
  const llmProvider = parseLlmProvider(
    envOrSetting(db, "LLM_PROVIDER", "cursor"),
  );
  const automationWebhookUrl = envOrSetting(
    db,
    "CURSOR_AUTOMATION_WEBHOOK_URL",
    "",
  );

  const configuredWorktreeRoot = envOrSetting(
    db,
    "GITHUB_ISSUE_WORKTREE_ROOT",
    "",
  );

  return {
    llmProvider,
    cursorApiKey: envOrSetting(db, "CURSOR_API_KEY", ""),
    cursorModel: envOrSetting(db, "CURSOR_MODEL", "composer-2.5"),
    claudeBin: envOrSetting(db, "CLAUDE_BIN", "claude"),
    claudeMaxTurns: Number(envOrSetting(db, "CLAUDE_MAX_TURNS", "25")),
    claudeAllowedTools: envOrSetting(
      db,
      "CLAUDE_ALLOWED_TOOLS",
      "Bash,Read,Edit",
    ),
    claudePermissionMode: envOrSetting(
      db,
      "CLAUDE_PERMISSION_MODE",
      "acceptEdits",
    ),
    claudeBareMode:
      envOrSetting(db, "CLAUDE_BARE_MODE", "false").toLowerCase() === "true",
    planIssueLabel: envOrSetting(db, "GITHUB_PLAN_ISSUE_LABEL", "cursor-plan"),
    developmentIssueLabel: envOrSetting(
      db,
      "GITHUB_DEVELOPMENT_ISSUE_LABEL",
      "cursor-bot",
    ),
    planCompletedLabel: envOrSetting(
      db,
      "GITHUB_PLAN_COMPLETED_LABEL",
      "cursor-plan-completed",
    ),
    developmentTriggeredLabel: envOrSetting(
      db,
      "GITHUB_DEVELOPMENT_TRIGGERED_LABEL",
      "cursor-bot-triggered",
    ),
    processingLabel: envOrSetting(
      db,
      "GITHUB_PROCESSING_LABEL",
      "cursor-bot-processing",
    ),
    errorLabel: envOrSetting(db, "GITHUB_ERROR_LABEL", "cursor-bot-error"),
    needsInfoLabel: envOrSetting(
      db,
      "GITHUB_NEEDS_INFO_LABEL",
      "cursor-bot-needs-info",
    ),
    botUsername: envOrSetting(db, "GITHUB_BOT_USERNAME", "cursor-bot"),
    mentionTriggerEnabled:
      envOrSetting(db, "GITHUB_MENTION_TRIGGER_ENABLED", "true").toLowerCase() ===
      "true",
    pollIntervalMs: Number(
      envOrSetting(db, "GITHUB_POLL_INTERVAL_MS", "30000"),
    ),
    automationWebhookUrl,
    automationWebhookSecret: normalizeWebhookSecret(
      envOrSetting(db, "CURSOR_AUTOMATION_WEBHOOK_SECRET", ""),
    ),
    worktreeRoot:
      configuredWorktreeRoot ||
      path.join(os.tmpdir(), "cursor-github-issue-bot"),
    webPort: Number(envOrSetting(db, "WEB_PORT", "3847")),
  };
}

export function validateAppConfig(config: AppConfig): void {
  if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 5000) {
    throw new Error("Poll interval must be a number >= 5000");
  }

  if (
    config.llmProvider === "claude" &&
    (!Number.isFinite(config.claudeMaxTurns) || config.claudeMaxTurns < 1)
  ) {
    throw new Error("Claude max turns must be a number >= 1");
  }

  if (config.llmProvider === "cursor") {
    if (!config.automationWebhookUrl && !config.cursorApiKey) {
      throw new Error(
        "Cursor API key is required (or set an automation webhook URL)",
      );
    }
  } else if (config.automationWebhookUrl) {
    throw new Error("Automation webhook URL requires LLM provider cursor");
  }
}

export function maskSecret(value: string): string {
  if (!value) {
    return "";
  }
  return "••••••••";
}

export function getSettingsForUi(
  db: Database.Database,
): Array<SettingDefinition & { value: string; masked: boolean }> {
  const stored = getAllSettings(db);

  return SETTING_DEFINITIONS.map((definition) => {
    const value =
      stored[definition.key] ??
      process.env[definition.key]?.trim() ??
      definition.defaultValue;
    const isSecret = SECRET_SETTING_KEYS.has(definition.key);

    return {
      ...definition,
      value: isSecret ? maskSecret(value) : value,
      masked: isSecret && Boolean(value),
    };
  });
}

export function updateSettingsFromUi(
  db: Database.Database,
  updates: Record<string, string>,
): void {
  const toSave: Record<string, string> = {};
  const existing = getAllSettings(db);

  for (const definition of SETTING_DEFINITIONS) {
    const incoming = updates[definition.key];
    if (incoming === undefined) {
      continue;
    }

    if (SECRET_SETTING_KEYS.has(definition.key)) {
      if (!incoming || incoming === maskSecret(existing[definition.key] ?? "")) {
        continue;
      }
      toSave[definition.key] = incoming.trim();
      continue;
    }

    toSave[definition.key] = incoming.trim();
  }

  if (Object.keys(toSave).length > 0) {
    setSettings(db, toSave);
  }
}

export function linkedRepoRowsToConfig(
  rows: LinkedRepoRow[],
): LinkedReposConfig {
  return {
    repos: rows
      .filter((row) => row.enabled === 1)
      .map((row) => ({
        id: row.repo_id,
        repo: row.github_repo,
        purpose: row.purpose,
        whenToUse: row.when_to_use ?? undefined,
      })),
  };
}

export function loadLinkedReposFromDb(
  db: Database.Database,
  monitoredRepoId?: number | null,
): LinkedReposConfig | null {
  const rows = listLinkedRepos(db, monitoredRepoId).filter(
    (row) => row.enabled === 1,
  );
  if (rows.length === 0) {
    return null;
  }
  return linkedRepoRowsToConfig(rows);
}

function findMonitoredRepoIdForParent(
  db: Database.Database,
  parentRepo: string,
): number | null {
  const normalized = parentRepo.trim().toLowerCase();
  for (const row of listMonitoredRepos(db)) {
    if (
      row.github_repo?.trim().toLowerCase() === normalized ||
      row.name.trim().toLowerCase() === normalized
    ) {
      return row.id;
    }
  }
  return null;
}

export async function resolveLinkedReposConfig(options: {
  repoRoot: string;
  worktreePath: string;
  db: Database.Database;
  parentRepo?: string;
}): Promise<LinkedReposConfig | null> {
  const worktreeConfigPath = path.join(
    getWorktreeBotDir(options.worktreePath),
    LINKED_REPOS_COPY_FILENAME,
  );
  const worktreeConfig = await loadLinkedReposConfig(worktreeConfigPath);
  if (worktreeConfig && worktreeConfig.repos.length > 0) {
    return worktreeConfig;
  }

  const monitoredRepoId = options.parentRepo
    ? findMonitoredRepoIdForParent(options.db, options.parentRepo)
    : null;
  const dbConfig = loadLinkedReposFromDb(
    options.db,
    monitoredRepoId ?? undefined,
  );
  if (dbConfig && dbConfig.repos.length > 0) {
    return dbConfig;
  }

  const rootConfigPath = resolveLinkedReposConfigPath(options.repoRoot);
  return await loadLinkedReposConfig(rootConfigPath);
}

export async function seedDatabaseFromEnv(
  db: Database.Database,
  repoRoot: string,
): Promise<void> {
  const existingSettings = getAllSettings(db);
  const toSeed: Record<string, string> = {};

  for (const definition of SETTING_DEFINITIONS) {
    if (existingSettings[definition.key] !== undefined) {
      continue;
    }
    const envValue = process.env[definition.key]?.trim();
    if (envValue) {
      toSeed[definition.key] = envValue;
    }
  }

  if (Object.keys(toSeed).length > 0) {
    setSettings(db, toSeed);
  }

  const linkedReposPath = path.join(repoRoot, "linked-repos.json");
  try {
    const raw = await fs.readFile(linkedReposPath, "utf8");
    const parsed = JSON.parse(raw) as {
      repos?: Array<{
        id?: string;
        repo?: string;
        purpose?: string;
        whenToUse?: string;
      }>;
    };

    const existingLinked = listLinkedRepos(db);
    if (existingLinked.length === 0 && Array.isArray(parsed.repos)) {
      for (const entry of parsed.repos) {
        if (!entry.id || !entry.repo || !entry.purpose) {
          continue;
        }
        createLinkedRepoIfMissing(db, {
          repoId: entry.id,
          githubRepo: entry.repo,
          purpose: entry.purpose,
          whenToUse: entry.whenToUse,
        });
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const repoPath = process.env.GITHUB_REPO_PATH?.trim();
  const repoOverride = process.env.GITHUB_TARGET_REPO?.trim();
  const existingRepos = db
    .prepare("SELECT COUNT(*) as count FROM monitored_repos")
    .get() as { count: number };

  if (existingRepos.count === 0 && repoPath) {
    createMonitoredRepoIfMissing(db, {
      name: repoOverride || path.basename(repoPath),
      localPath: repoPath,
      githubRepo: repoOverride || null,
      baseBranch: process.env.GITHUB_BASE_BRANCH?.trim() || "main",
      enabled: true,
    });
  }
}

function createLinkedRepoIfMissing(
  db: Database.Database,
  input: {
    repoId: string;
    githubRepo: string;
    purpose: string;
    whenToUse?: string;
  },
): void {
  const existing = db
    .prepare(
      "SELECT id FROM linked_repos WHERE monitored_repo_id IS NULL AND repo_id = ?",
    )
    .get(input.repoId);
  if (existing) {
    return;
  }

  db.prepare(`
    INSERT INTO linked_repos (monitored_repo_id, repo_id, github_repo, purpose, when_to_use, enabled)
    VALUES (NULL, @repoId, @githubRepo, @purpose, @whenToUse, 1)
  `).run({
    repoId: input.repoId.trim(),
    githubRepo: input.githubRepo.trim(),
    purpose: input.purpose.trim(),
    whenToUse: input.whenToUse?.trim() || null,
  });
}

function createMonitoredRepoIfMissing(
  db: Database.Database,
  input: {
    name: string;
    localPath: string;
    githubRepo: string | null;
    baseBranch: string;
    enabled: boolean;
  },
): void {
  const existing = db
    .prepare("SELECT id FROM monitored_repos WHERE local_path = ?")
    .get(path.resolve(input.localPath));
  if (existing) {
    return;
  }

  db.prepare(`
    INSERT INTO monitored_repos (name, local_path, github_repo, base_branch, enabled)
    VALUES (@name, @localPath, @githubRepo, @baseBranch, @enabled)
  `).run({
    name: input.name.trim(),
    localPath: path.resolve(input.localPath.trim()),
    githubRepo: input.githubRepo,
    baseBranch: input.baseBranch.trim(),
    enabled: input.enabled ? 1 : 0,
  });
}
