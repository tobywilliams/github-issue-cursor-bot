import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  formatNeedsInfoComment,
  writeNeedsInfoRecord,
} from "./needs-info.js";
import { readWorktreeParentContext } from "./worktree-context.js";
import {
  appendActivityLog,
  closeDatabase,
  openDatabase,
} from "./db/database.js";

type IssueCommentsPayload = {
  comments?: Array<{ body?: string }>;
};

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

async function runGhJson<T>(args: string[], cwd: string): Promise<T> {
  const stdout = await runCommand("gh", args, cwd);
  return JSON.parse(stdout) as T;
}

function parseArgs(argv: string[]): {
  body: string;
  established?: string;
  worktreePath: string;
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

  if (!values.body) {
    throw new Error(
      'Usage: request-needs-info --body "<markdown questions>" [--established "<markdown>"]',
    );
  }

  return {
    body: values.body,
    established: values.established,
    worktreePath: values["worktree-path"]?.trim() || process.cwd(),
  };
}

export async function requestNeedsInfo(options: {
  body: string;
  established?: string;
  worktreePath: string;
}): Promise<{ commentCountAtPause: number }> {
  const parent = await readWorktreeParentContext(options.worktreePath);
  if (!parent) {
    throw new Error(
      "Parent issue context not found. Run request-needs-info from an active bot worktree.",
    );
  }

  const commentBody = formatNeedsInfoComment({
    established: options.established,
    questions: options.body,
  });
  const bodyFile = path.join(
    os.tmpdir(),
    `github-issue-bot-needs-info-${Date.now()}.md`,
  );
  await fs.writeFile(bodyFile, commentBody, "utf8");

  try {
    await runCommand(
      "gh",
      [
        "issue",
        "comment",
        String(parent.parentIssueNumber),
        "--repo",
        parent.parentRepo,
        "--body-file",
        bodyFile,
      ],
      options.worktreePath,
    );

    const payload = await runGhJson<IssueCommentsPayload>(
      [
        "issue",
        "view",
        String(parent.parentIssueNumber),
        "--repo",
        parent.parentRepo,
        "--json",
        "comments",
      ],
      options.worktreePath,
    );
    const commentCountAtPause = payload.comments?.length ?? 0;

    await writeNeedsInfoRecord(options.worktreePath, {
      postedAt: new Date().toISOString(),
      commentCountAtPause,
    });

    return { commentCountAtPause };
  } finally {
    await fs.rm(bodyFile, { force: true }).catch(() => {});
  }
}

export async function runRequestNeedsInfoCli(argv: string[]): Promise<void> {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, "..");
  dotenv.config();
  dotenv.config({ path: path.join(repoRoot, ".env"), override: false });

  const db = openDatabase(repoRoot);
  const parsed = parseArgs(argv);
  try {
    const result = await requestNeedsInfo(parsed);
    appendActivityLog(
      db,
      "info",
      "Posted needs-info questions on parent issue.",
      null,
      result,
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    closeDatabase();
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runRequestNeedsInfoCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
