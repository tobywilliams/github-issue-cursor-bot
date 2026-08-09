import path from "node:path";
import express from "express";
import type Database from "better-sqlite3";
import {
  appendActivityLog,
  closeDatabase,
  createLinkedRepo,
  createMonitoredRepo,
  deleteLinkedRepo,
  deleteMonitoredRepo,
  listActivityLog,
  listLinkedRepos,
  listMonitoredRepos,
  openDatabase,
  updateLinkedRepo,
  updateMonitoredRepo,
} from "./db/database.js";
import {
  getSettingsForUi,
  loadAppConfig,
  seedDatabaseFromEnv,
  updateSettingsFromUi,
  validateAppConfig,
} from "./config-store.js";
import { BotRunner, getRepoRoot } from "./bot-runner.js";
import {
  buildActiveIssuesStatus,
  clearAllOrphanedIssues,
  clearOrphanedIssue,
} from "./active-issues-status.js";
import { validateLocalRepoPath } from "./repo-validation.js";
import { getClaudeStatus } from "./claude-billing.js";

function trackedIssueKeys(): Set<string> {
  if (!botRunner) {
    return new Set();
  }
  return new Set(
    botRunner
      .getStatus()
      .activeIssues.map(
        (issue) => `${issue.repo.toLowerCase()}#${issue.number}`,
      ),
  );
}

const repoRoot = getRepoRoot();
const publicDir = path.join(repoRoot, "public");

let botRunner: BotRunner | null = null;
type WebAppOptions = {
  shutdown?: () => void;
};

function serializeMonitoredRepo(row: {
  id: number;
  name: string;
  local_path: string;
  github_repo: string | null;
  base_branch: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}) {
  return {
    id: row.id,
    name: row.name,
    localPath: row.local_path,
    githubRepo: row.github_repo,
    baseBranch: row.base_branch,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function serializeLinkedRepo(row: {
  id: number;
  monitored_repo_id: number | null;
  repo_id: string;
  github_repo: string;
  purpose: string;
  when_to_use: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}) {
  return {
    id: row.id,
    monitoredRepoId: row.monitored_repo_id,
    repoId: row.repo_id,
    githubRepo: row.github_repo,
    purpose: row.purpose,
    whenToUse: row.when_to_use,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJsonBody<T>(body: unknown): T {
  return body as T;
}

export function createWebApp(
  db: Database.Database,
  options: WebAppOptions = {},
): express.Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(express.static(publicDir));

  app.get("/api/status", async (_req, res) => {
    const status = await buildActiveIssuesStatus(db, repoRoot, botRunner);

    res.json({
      ...status,
      claude: await getClaudeStatus(loadAppConfig(db, repoRoot)),
      activity: listActivityLog(db, 50).map((row) => ({
        id: row.id,
        level: row.level,
        message: row.message,
        repo: row.repo,
        details: row.details,
        createdAt: row.created_at,
      })),
    });
  });

  app.get("/api/repos", (_req, res) => {
    res.json(listMonitoredRepos(db).map(serializeMonitoredRepo));
  });

  app.post("/api/repos/validate", async (req, res) => {
    try {
      const body = parseJsonBody<{
        localPath?: string;
        githubRepo?: string;
      }>(req.body);

      if (!body.localPath?.trim()) {
        res.status(400).json({ error: "localPath is required" });
        return;
      }

      const result = await validateLocalRepoPath(
        body.localPath,
        body.githubRepo,
      );
      res.json(result);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post("/api/repos", async (req, res) => {
    try {
      const body = parseJsonBody<{
        name?: string;
        localPath?: string;
        githubRepo?: string;
        baseBranch?: string;
        enabled?: boolean;
      }>(req.body);

      if (!body.name?.trim() || !body.localPath?.trim()) {
        res.status(400).json({ error: "name and localPath are required" });
        return;
      }

      const validation = await validateLocalRepoPath(
        body.localPath,
        body.githubRepo,
      );
      if (!validation.isGitRepo) {
        res.status(400).json({ error: validation.error ?? "Not a git repository" });
        return;
      }

      const row = createMonitoredRepo(db, {
        name: body.name,
        localPath: validation.localPath,
        githubRepo: body.githubRepo?.trim() || validation.githubRepo,
        baseBranch:
          body.baseBranch?.trim() ||
          validation.defaultBranch ||
          "main",
        enabled: body.enabled,
      });

      appendActivityLog(
        db,
        "info",
        `Added monitored repository ${row.name}`,
        row.github_repo,
      );
      for (const warning of validation.warnings ?? []) {
        appendActivityLog(db, "warn", warning, row.github_repo);
      }
      botRunner?.reloadConfig();

      res.status(201).json(serializeMonitoredRepo(row));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("UNIQUE constraint failed")) {
        res.status(409).json({ error: "A repository with this path already exists" });
        return;
      }
      res.status(500).json({ error: message });
    }
  });

  app.put("/api/repos/:id", async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        res.status(400).json({ error: "Invalid repository id" });
        return;
      }

      const body = parseJsonBody<{
        name?: string;
        localPath?: string;
        githubRepo?: string | null;
        baseBranch?: string;
        enabled?: boolean;
      }>(req.body);

      if (body.localPath) {
        const validation = await validateLocalRepoPath(
          body.localPath,
          body.githubRepo ?? undefined,
        );
        if (!validation.isGitRepo) {
          res.status(400).json({
            error: validation.error ?? "Not a git repository",
          });
          return;
        }
      }

      const row = updateMonitoredRepo(db, id, {
        name: body.name,
        localPath: body.localPath,
        githubRepo: body.githubRepo,
        baseBranch: body.baseBranch,
        enabled: body.enabled,
      });

      if (!row) {
        res.status(404).json({ error: "Repository not found" });
        return;
      }

      appendActivityLog(
        db,
        "info",
        `Updated monitored repository ${row.name}`,
        row.github_repo,
      );
      botRunner?.reloadConfig();
      res.json(serializeMonitoredRepo(row));
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.patch("/api/repos/:id/toggle", (req, res) => {
    const id = Number(req.params.id);
    const body = parseJsonBody<{ enabled?: boolean }>(req.body);
    const existing = listMonitoredRepos(db).find((row) => row.id === id);
    if (!existing) {
      res.status(404).json({ error: "Repository not found" });
      return;
    }

    const row = updateMonitoredRepo(db, id, {
      enabled: body.enabled ?? existing.enabled !== 1,
    });
    if (!row) {
      res.status(404).json({ error: "Repository not found" });
      return;
    }

    appendActivityLog(
      db,
      "info",
      `${row.enabled ? "Enabled" : "Disabled"} monitored repository ${row.name}`,
      row.github_repo,
    );
    botRunner?.reloadConfig();
    res.json(serializeMonitoredRepo(row));
  });

  app.delete("/api/repos/:id", (req, res) => {
    const id = Number(req.params.id);
    const deleted = deleteMonitoredRepo(db, id);
    if (!deleted) {
      res.status(404).json({ error: "Repository not found" });
      return;
    }

    appendActivityLog(db, "info", `Removed monitored repository #${id}`);
    botRunner?.reloadConfig();
    res.status(204).send();
  });

  app.get("/api/linked-repos", (req, res) => {
    const monitoredRepoId = req.query.monitoredRepoId
      ? Number(req.query.monitoredRepoId)
      : undefined;
    const rows =
      monitoredRepoId !== undefined && Number.isFinite(monitoredRepoId)
        ? listLinkedRepos(db, monitoredRepoId)
        : listLinkedRepos(db);
    res.json(rows.map(serializeLinkedRepo));
  });

  app.post("/api/linked-repos", (req, res) => {
    try {
      const body = parseJsonBody<{
        repoId?: string;
        githubRepo?: string;
        purpose?: string;
        whenToUse?: string;
        monitoredRepoId?: number | null;
        enabled?: boolean;
      }>(req.body);

      if (!body.repoId?.trim() || !body.githubRepo?.trim() || !body.purpose?.trim()) {
        res.status(400).json({
          error: "repoId, githubRepo, and purpose are required",
        });
        return;
      }

      const row = createLinkedRepo(db, {
        repoId: body.repoId,
        githubRepo: body.githubRepo,
        purpose: body.purpose,
        whenToUse: body.whenToUse,
        monitoredRepoId: body.monitoredRepoId,
        enabled: body.enabled,
      });

      appendActivityLog(
        db,
        "info",
        `Added linked repository ${row.repo_id}`,
        row.github_repo,
      );
      botRunner?.reloadConfig();
      res.status(201).json(serializeLinkedRepo(row));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("UNIQUE constraint failed")) {
        res.status(409).json({ error: "Linked repo id already exists for this scope" });
        return;
      }
      res.status(500).json({ error: message });
    }
  });

  app.put("/api/linked-repos/:id", (req, res) => {
    try {
      const id = Number(req.params.id);
      const body = parseJsonBody<{
        repoId?: string;
        githubRepo?: string;
        purpose?: string;
        whenToUse?: string | null;
        monitoredRepoId?: number | null;
        enabled?: boolean;
      }>(req.body);

      const row = updateLinkedRepo(db, id, body);
      if (!row) {
        res.status(404).json({ error: "Linked repository not found" });
        return;
      }

      appendActivityLog(
        db,
        "info",
        `Updated linked repository ${row.repo_id}`,
        row.github_repo,
      );
      botRunner?.reloadConfig();
      res.json(serializeLinkedRepo(row));
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.delete("/api/linked-repos/:id", (req, res) => {
    const id = Number(req.params.id);
    const deleted = deleteLinkedRepo(db, id);
    if (!deleted) {
      res.status(404).json({ error: "Linked repository not found" });
      return;
    }

    appendActivityLog(db, "info", `Removed linked repository #${id}`);
    botRunner?.reloadConfig();
    res.status(204).send();
  });

  app.get("/api/settings", (_req, res) => {
    res.json(getSettingsForUi(db));
  });

  app.put("/api/settings", (req, res) => {
    try {
      const body = parseJsonBody<Record<string, string>>(req.body);
      updateSettingsFromUi(db, body);
      validateAppConfig(loadAppConfig(db, repoRoot));
      appendActivityLog(db, "info", "Updated application settings");
      botRunner?.reloadConfig();
      res.json(getSettingsForUi(db));
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post("/api/orphaned/clear", async (req, res) => {
    try {
      const body = parseJsonBody<{
        repo?: string;
        number?: number;
        removeWorktree?: boolean;
      }>(req.body);

      if (!body.repo?.trim() || body.number == null) {
        res.status(400).json({ error: "repo and number are required" });
        return;
      }

      const result = await clearOrphanedIssue(db, repoRoot, {
        repo: body.repo,
        number: Number(body.number),
        trackedKeys: trackedIssueKeys(),
        removeWorktree: body.removeWorktree,
      });

      appendActivityLog(
        db,
        "info",
        `Released orphaned processing lock on issue #${result.number}${
          result.worktreeRemoved ? " (worktree removed)" : ""
        }`,
        result.repo,
      );

      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post("/api/orphaned/clear-all", async (req, res) => {
    try {
      const body = parseJsonBody<{ removeWorktree?: boolean }>(req.body ?? {});
      const results = await clearAllOrphanedIssues(db, repoRoot, {
        trackedKeys: trackedIssueKeys(),
        removeWorktree: body.removeWorktree,
      });

      if (results.length > 0) {
        appendActivityLog(
          db,
          "info",
          `Released ${results.length} orphaned processing lock${
            results.length === 1 ? "" : "s"
          }`,
        );
      }

      res.json({ ok: true, cleared: results });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post("/api/bot/start", async (_req, res) => {
    try {
      if (botRunner?.getStatus().running) {
        res.json({ ok: true, message: "Bot already running" });
        return;
      }

      validateAppConfig(loadAppConfig(db, repoRoot));
      if (!botRunner) {
        botRunner = new BotRunner(db, repoRoot);
      }
      await botRunner.start();
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post("/api/bot/stop", (_req, res) => {
    botRunner?.stop();
    res.json({ ok: true });
  });

  app.post("/api/bot/reload", (_req, res) => {
    try {
      botRunner?.reloadConfig();
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post("/api/app/kill", (_req, res) => {
    res.json({ ok: true });
    setTimeout(() => {
      options.shutdown?.();
    }, 25);
  });

  app.use((req, res, next) => {
    if (req.path.startsWith("/api/")) {
      next();
      return;
    }
    res.sendFile(path.join(publicDir, "index.html"));
  });

  return app;
}

export async function startWebServer(): Promise<void> {
  const db = openDatabase(repoRoot);
  await seedDatabaseFromEnv(db, repoRoot);

  const config = loadAppConfig(db, repoRoot);
  let shutdownStarted = false;
  let server: ReturnType<express.Express["listen"]> | null = null;
  const shutdown = (): void => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    botRunner?.stop();
    if (server) {
      server.close(() => {
        closeDatabase();
        process.exit(0);
      });
      setTimeout(() => process.exit(0), 3000).unref();
      return;
    }
    closeDatabase();
    process.exit(0);
  };

  const app = createWebApp(db, { shutdown });

  server = app.listen(config.webPort, () => {
    console.log(`Web UI running at http://localhost:${config.webPort}`);
  });

  botRunner = new BotRunner(db, repoRoot);
  try {
    await botRunner.start();
  } catch (error) {
    console.warn(
      "Bot did not auto-start:",
      error instanceof Error ? error.message : String(error),
    );
    appendActivityLog(
      db,
      "warn",
      `Bot did not auto-start: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
