import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  findLinkedRepo,
  loadLinkedReposConfig,
  resolveLinkedReposConfigPath,
  type LinkedReposConfig,
} from "./linked-repos.js";
import { resolveLinkedReposConfig } from "./config-store.js";
import {
  appendCreatedSubIssue,
  readWorktreeParentContext,
  type CreatedSubIssueRecord,
  type WorktreeParentContext,
} from "./worktree-context.js";
import {
  appendActivityLog,
  closeDatabase,
  openDatabase,
} from "./db/database.js";

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
): Promise<string> {
  return await new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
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

    proc.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(" ")} failed with code ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    });
  });
}

function parseArgs(argv: string[]): {
  repoId: string;
  title: string;
  body: string;
  worktreePath: string;
  configPath?: string;
} {
  const values: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Missing value for --${key}`);
    }
    values[key] = next;
    i += 1;
  }

  if (!values.repo || !values.title || !values.body) {
    throw new Error(
      "Usage: create-linked-issue --repo <id> --title <title> --body <markdown>",
    );
  }

  return {
    repoId: values.repo,
    title: values.title,
    body: values.body,
    worktreePath: values["worktree-path"]?.trim() || process.cwd(),
    configPath: values["config-path"]?.trim(),
  };
}

function buildIssueBody(
  body: string,
  parent: WorktreeParentContext,
): string {
  return [
    body.trim(),
    "",
    "---",
    "",
    "Linked parent issue:",
    `- Repository: ${parent.parentRepo}`,
    `- Issue: #${parent.parentIssueNumber}`,
    `- Title: ${parent.parentIssueTitle}`,
    `- URL: ${parent.parentIssueUrl}`,
    "",
    "Created by github-issue-bot as a cross-repository sub-issue.",
  ].join("\n");
}

export async function createLinkedIssue(options: {
  config: LinkedReposConfig;
  repoId: string;
  title: string;
  body: string;
  worktreePath: string;
  parent: WorktreeParentContext;
}): Promise<CreatedSubIssueRecord> {
  const entry = findLinkedRepo(options.config, options.repoId);
  if (!entry) {
    const allowed = options.config.repos.map((repo) => repo.id).join(", ");
    throw new Error(
      `Unknown linked repo "${options.repoId}". Allowed ids: ${allowed}`,
    );
  }

  const issueBody = buildIssueBody(options.body, options.parent);
  const bodyFile = path.join(
    os.tmpdir(),
    `github-issue-bot-linked-issue-${Date.now()}.md`,
  );
  await fs.writeFile(bodyFile, issueBody, "utf8");

  try {
    const args = [
      "issue",
      "create",
      "--repo",
      entry.repo,
      "--title",
      options.title,
      "--body-file",
      bodyFile,
    ];

    const stdout = await runCommand("gh", args, options.worktreePath);
    const urlMatch = stdout.match(/https:\/\/github\.com\/[^\s]+/);
    const numberMatch = stdout.match(/#(\d+)/);
    if (!urlMatch || !numberMatch) {
      throw new Error(`Could not parse created issue from gh output:\n${stdout}`);
    }

    const record: CreatedSubIssueRecord = {
      repo: entry.repo,
      repoId: entry.id,
      number: Number(numberMatch[1]),
      url: urlMatch[0],
      title: options.title,
      createdAt: new Date().toISOString(),
    };

    await appendCreatedSubIssue(options.worktreePath, record);
    return record;
  } finally {
    await fs.rm(bodyFile, { force: true }).catch(() => {});
  }
}

export async function runCreateLinkedIssueCli(argv: string[]): Promise<void> {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  dotenv.config();
  dotenv.config({ path: path.join(repoRoot, ".env"), override: false });

  const db = openDatabase(repoRoot);
  const parsed = parseArgs(argv);
  try {
    const parent = await readWorktreeParentContext(parsed.worktreePath);
    if (!parent) {
      throw new Error(
        "Parent issue context not found. Run create-linked-issue from an active bot worktree.",
      );
    }

    const configOverride =
      parsed.configPath ?? process.env.GITHUB_LINKED_REPOS_CONFIG;
    const config = configOverride?.trim()
      ? await loadLinkedReposConfig(
          resolveLinkedReposConfigPath(repoRoot, configOverride),
        )
      : await resolveLinkedReposConfig({
          repoRoot,
          worktreePath: parsed.worktreePath,
          db,
          parentRepo: parent.parentRepo,
        });
    if (!config || config.repos.length === 0) {
      throw new Error(
        "No linked repositories configured. Add linked repos in the web UI, or create linked-repos.json in the bot project root.",
      );
    }

    const record = await createLinkedIssue({
      config,
      repoId: parsed.repoId,
      title: parsed.title,
      body: parsed.body,
      worktreePath: parsed.worktreePath,
      parent,
    });

    appendActivityLog(
      db,
      "success",
      `Created linked issue #${record.number}.`,
      record.repo,
      {
        title: record.title,
        url: record.url,
        parentIssueNumber: parent.parentIssueNumber,
        parentIssueUrl: parent.parentIssueUrl,
      },
    );

    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  } finally {
    closeDatabase();
  }
}

const isMain = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runCreateLinkedIssueCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
