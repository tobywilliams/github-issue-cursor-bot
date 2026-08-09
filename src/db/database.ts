import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export type MonitoredRepoRow = {
  id: number;
  name: string;
  local_path: string;
  github_repo: string | null;
  base_branch: string;
  enabled: number;
  created_at: string;
  updated_at: string;
};

export type LinkedRepoRow = {
  id: number;
  monitored_repo_id: number | null;
  repo_id: string;
  github_repo: string;
  purpose: string;
  when_to_use: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
};

export type ActivityLogRow = {
  id: number;
  level: string;
  message: string;
  repo: string | null;
  details: string | null;
  created_at: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS monitored_repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  local_path TEXT NOT NULL UNIQUE,
  github_repo TEXT,
  base_branch TEXT NOT NULL DEFAULT 'main',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS linked_repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  monitored_repo_id INTEGER,
  repo_id TEXT NOT NULL,
  github_repo TEXT NOT NULL,
  purpose TEXT NOT NULL,
  when_to_use TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (monitored_repo_id) REFERENCES monitored_repos(id) ON DELETE CASCADE,
  UNIQUE(monitored_repo_id, repo_id)
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  repo TEXT,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS processed_mention_comments (
  repo TEXT NOT NULL,
  comment_id INTEGER NOT NULL,
  issue_number INTEGER NOT NULL,
  processed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo, comment_id)
);

CREATE INDEX IF NOT EXISTS idx_activity_log_created_at ON activity_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_linked_repos_monitored_repo ON linked_repos(monitored_repo_id);
CREATE INDEX IF NOT EXISTS idx_processed_mention_comments_repo_issue
  ON processed_mention_comments(repo, issue_number);
`;

let dbInstance: Database.Database | null = null;

export function resolveDatabasePath(repoRoot: string): string {
  const configured = process.env.BOT_DATABASE_PATH?.trim();
  if (configured) {
    return path.isAbsolute(configured)
      ? configured
      : path.resolve(repoRoot, configured);
  }
  return path.join(repoRoot, "data", "bot.db");
}

export function openDatabase(repoRoot: string): Database.Database {
  if (dbInstance) {
    return dbInstance;
  }

  const dbPath = resolveDatabasePath(repoRoot);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA);

  // Backfill new activity_log columns for existing installs.
  // `CREATE TABLE IF NOT EXISTS ...` doesn't add missing columns.
  try {
    db.exec("ALTER TABLE activity_log ADD COLUMN details TEXT");
  } catch {
    // Column likely already exists; safe to ignore.
  }

  dbInstance = db;
  return db;
}

export function closeDatabase(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

export function listMonitoredRepos(
  db: Database.Database,
  options: { enabledOnly?: boolean } = {},
): MonitoredRepoRow[] {
  const query = options.enabledOnly
    ? "SELECT * FROM monitored_repos WHERE enabled = 1 ORDER BY name ASC"
    : "SELECT * FROM monitored_repos ORDER BY name ASC";
  return db.prepare(query).all() as MonitoredRepoRow[];
}

export function getMonitoredRepo(
  db: Database.Database,
  id: number,
): MonitoredRepoRow | undefined {
  return db
    .prepare("SELECT * FROM monitored_repos WHERE id = ?")
    .get(id) as MonitoredRepoRow | undefined;
}

export function createMonitoredRepo(
  db: Database.Database,
  input: {
    name: string;
    localPath: string;
    githubRepo?: string | null;
    baseBranch?: string;
    enabled?: boolean;
  },
): MonitoredRepoRow {
  const stmt = db.prepare(`
    INSERT INTO monitored_repos (name, local_path, github_repo, base_branch, enabled)
    VALUES (@name, @localPath, @githubRepo, @baseBranch, @enabled)
    RETURNING *
  `);

  return stmt.get({
    name: input.name.trim(),
    localPath: path.resolve(input.localPath.trim()),
    githubRepo: input.githubRepo?.trim() || null,
    baseBranch: input.baseBranch?.trim() || "main",
    enabled: input.enabled === false ? 0 : 1,
  }) as MonitoredRepoRow;
}

export function updateMonitoredRepo(
  db: Database.Database,
  id: number,
  input: {
    name?: string;
    localPath?: string;
    githubRepo?: string | null;
    baseBranch?: string;
    enabled?: boolean;
  },
): MonitoredRepoRow | undefined {
  const existing = getMonitoredRepo(db, id);
  if (!existing) {
    return undefined;
  }

  const stmt = db.prepare(`
    UPDATE monitored_repos
    SET
      name = @name,
      local_path = @localPath,
      github_repo = @githubRepo,
      base_branch = @baseBranch,
      enabled = @enabled,
      updated_at = datetime('now')
    WHERE id = @id
    RETURNING *
  `);

  return stmt.get({
    id,
    name: input.name?.trim() ?? existing.name,
    localPath: input.localPath
      ? path.resolve(input.localPath.trim())
      : existing.local_path,
    githubRepo:
      input.githubRepo !== undefined
        ? input.githubRepo?.trim() || null
        : existing.github_repo,
    baseBranch: input.baseBranch?.trim() ?? existing.base_branch,
    enabled:
      input.enabled !== undefined
        ? input.enabled
          ? 1
          : 0
        : existing.enabled,
  }) as MonitoredRepoRow;
}

export function deleteMonitoredRepo(db: Database.Database, id: number): boolean {
  const result = db.prepare("DELETE FROM monitored_repos WHERE id = ?").run(id);
  return result.changes > 0;
}

export function listLinkedRepos(
  db: Database.Database,
  monitoredRepoId?: number | null,
): LinkedRepoRow[] {
  if (monitoredRepoId === undefined) {
    return db
      .prepare(
        "SELECT * FROM linked_repos ORDER BY repo_id ASC, monitored_repo_id ASC",
      )
      .all() as LinkedRepoRow[];
  }

  return db
    .prepare(
      `SELECT * FROM linked_repos
       WHERE monitored_repo_id IS NULL OR monitored_repo_id = ?
       ORDER BY repo_id ASC`,
    )
    .all(monitoredRepoId) as LinkedRepoRow[];
}

export function createLinkedRepo(
  db: Database.Database,
  input: {
    repoId: string;
    githubRepo: string;
    purpose: string;
    whenToUse?: string | null;
    monitoredRepoId?: number | null;
    enabled?: boolean;
  },
): LinkedRepoRow {
  const stmt = db.prepare(`
    INSERT INTO linked_repos (
      monitored_repo_id, repo_id, github_repo, purpose, when_to_use, enabled
    )
    VALUES (@monitoredRepoId, @repoId, @githubRepo, @purpose, @whenToUse, @enabled)
    RETURNING *
  `);

  return stmt.get({
    monitoredRepoId: input.monitoredRepoId ?? null,
    repoId: input.repoId.trim(),
    githubRepo: input.githubRepo.trim(),
    purpose: input.purpose.trim(),
    whenToUse: input.whenToUse?.trim() || null,
    enabled: input.enabled === false ? 0 : 1,
  }) as LinkedRepoRow;
}

export function updateLinkedRepo(
  db: Database.Database,
  id: number,
  input: {
    repoId?: string;
    githubRepo?: string;
    purpose?: string;
    whenToUse?: string | null;
    monitoredRepoId?: number | null;
    enabled?: boolean;
  },
): LinkedRepoRow | undefined {
  const existing = db
    .prepare("SELECT * FROM linked_repos WHERE id = ?")
    .get(id) as LinkedRepoRow | undefined;
  if (!existing) {
    return undefined;
  }

  const stmt = db.prepare(`
    UPDATE linked_repos
    SET
      monitored_repo_id = @monitoredRepoId,
      repo_id = @repoId,
      github_repo = @githubRepo,
      purpose = @purpose,
      when_to_use = @whenToUse,
      enabled = @enabled,
      updated_at = datetime('now')
    WHERE id = @id
    RETURNING *
  `);

  return stmt.get({
    id,
    monitoredRepoId:
      input.monitoredRepoId !== undefined
        ? input.monitoredRepoId
        : existing.monitored_repo_id,
    repoId: input.repoId?.trim() ?? existing.repo_id,
    githubRepo: input.githubRepo?.trim() ?? existing.github_repo,
    purpose: input.purpose?.trim() ?? existing.purpose,
    whenToUse:
      input.whenToUse !== undefined
        ? input.whenToUse?.trim() || null
        : existing.when_to_use,
    enabled:
      input.enabled !== undefined
        ? input.enabled
          ? 1
          : 0
        : existing.enabled,
  }) as LinkedRepoRow;
}

export function deleteLinkedRepo(db: Database.Database, id: number): boolean {
  const result = db.prepare("DELETE FROM linked_repos WHERE id = ?").run(id);
  return result.changes > 0;
}

export function getSetting(
  db: Database.Database,
  key: string,
): string | undefined {
  const row = db
    .prepare("SELECT value FROM app_settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  return row?.value;
}

export function getAllSettings(
  db: Database.Database,
): Record<string, string> {
  const rows = db
    .prepare("SELECT key, value FROM app_settings")
    .all() as Array<{ key: string; value: string }>;

  const settings: Record<string, string> = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  return settings;
}

export function setSetting(
  db: Database.Database,
  key: string,
  value: string,
): void {
  db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (@key, @value, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = datetime('now')
  `).run({ key, value });
}

export function setSettings(
  db: Database.Database,
  settings: Record<string, string>,
): void {
  const stmt = db.prepare(`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (@key, @value, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = datetime('now')
  `);

  const tx = db.transaction((entries: Array<[string, string]>) => {
    for (const [key, value] of entries) {
      stmt.run({ key, value });
    }
  });

  tx(Object.entries(settings));
}

export function appendActivityLog(
  db: Database.Database,
  level: string,
  message: string,
  repo?: string | null,
  details?: unknown,
): void {
  let detailsText: string | null = null;
  if (details !== undefined) {
    try {
      const text =
        typeof details === "string"
          ? details
          : JSON.stringify(details, (_k, v) =>
              typeof v === "bigint" ? String(v) : v,
            );
      // Keep DB entries bounded even if callers pass huge stacks.
      detailsText = text.length > 100_000 ? text.slice(0, 100_000) : text;
    } catch {
      const text = typeof details === "string" ? details : String(details);
      detailsText = text.length > 100_000 ? text.slice(0, 100_000) : text;
    }
  }

  db.prepare(`
    INSERT INTO activity_log (level, message, repo, details)
    VALUES (@level, @message, @repo, @details)
  `).run({ level, message, repo: repo ?? null, details: detailsText });

  db.prepare(`
    DELETE FROM activity_log
    WHERE id NOT IN (
      SELECT id FROM activity_log ORDER BY id DESC LIMIT 500
    )
  `).run();
}

export function listActivityLog(
  db: Database.Database,
  limit = 100,
): ActivityLogRow[] {
  return db
    .prepare(
      "SELECT * FROM activity_log ORDER BY id DESC LIMIT ?",
    )
    .all(limit) as ActivityLogRow[];
}

export function isMentionCommentProcessed(
  db: Database.Database,
  repo: string,
  commentId: number,
): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM processed_mention_comments WHERE repo = ? AND comment_id = ?",
    )
    .get(repo, commentId) as { ok: number } | undefined;
  return Boolean(row);
}

export function markMentionCommentProcessed(
  db: Database.Database,
  repo: string,
  commentId: number,
  issueNumber: number,
): void {
  db.prepare(`
    INSERT INTO processed_mention_comments (repo, comment_id, issue_number)
    VALUES (@repo, @commentId, @issueNumber)
    ON CONFLICT(repo, comment_id) DO NOTHING
  `).run({
    repo,
    commentId,
    issueNumber,
  });
}

export function markMentionCommentsProcessed(
  db: Database.Database,
  repo: string,
  commentIds: number[],
  issueNumber: number,
): void {
  const tx = db.transaction(() => {
    for (const commentId of commentIds) {
      markMentionCommentProcessed(db, repo, commentId, issueNumber);
    }
  });
  tx();
}
