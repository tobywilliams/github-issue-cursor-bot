import fs from "node:fs/promises";
import path from "node:path";
import {
  getWorktreeBotDir,
  LINKED_REPOS_COPY_FILENAME,
} from "./worktree-context.js";

export type LinkedRepoEntry = {
  id: string;
  repo: string;
  purpose: string;
  whenToUse?: string;
};

export type LinkedReposConfig = {
  repos: LinkedRepoEntry[];
};

export function resolveLinkedReposConfigPath(
  repoRoot: string,
  overridePath?: string,
): string {
  const configured = overridePath?.trim();
  if (configured) {
    return path.isAbsolute(configured)
      ? configured
      : path.resolve(repoRoot, configured);
  }
  return path.join(repoRoot, "linked-repos.json");
}

export async function loadLinkedReposConfig(
  configPath: string,
): Promise<LinkedReposConfig | null> {
  try {
    const raw = await fs.readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LinkedReposConfig>;
    if (!Array.isArray(parsed.repos)) {
      throw new Error("linked repos config must include a repos array");
    }

    const repos = parsed.repos.map((entry, index) => {
      if (
        typeof entry?.id !== "string" ||
        typeof entry?.repo !== "string" ||
        typeof entry?.purpose !== "string"
      ) {
        throw new Error(
          `linked repos config entry ${index} requires id, repo, and purpose`,
        );
      }
      return {
        id: entry.id.trim(),
        repo: entry.repo.trim(),
        purpose: entry.purpose.trim(),
        whenToUse: entry.whenToUse?.trim(),
      };
    });

    return {
      repos,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function findLinkedRepo(
  config: LinkedReposConfig,
  repoIdOrName: string,
): LinkedRepoEntry | undefined {
  const normalized = repoIdOrName.trim().toLowerCase();
  return config.repos.find(
    (entry) =>
      entry.id.toLowerCase() === normalized ||
      entry.repo.toLowerCase() === normalized,
  );
}

export function formatLinkedReposForPrompt(
  config: LinkedReposConfig,
  createLinkedIssueScript: string,
): string {
  const lines = [
    "Linked repositories:",
    "When work belongs in another repository, create a sub-issue there instead of changing the wrong repo.",
    "Only use repository ids listed below.",
    "",
  ];

  for (const entry of config.repos) {
    lines.push(`- id: ${entry.id}`);
    lines.push(`  repo: ${entry.repo}`);
    lines.push(`  purpose: ${entry.purpose}`);
    if (entry.whenToUse) {
      lines.push(`  when to use: ${entry.whenToUse}`);
    }
    lines.push("");
  }

  lines.push(
    "Create linked sub-issues with this command from the worktree root:",
    `node ${createLinkedIssueScript} --repo <id> --title "<title>" --body "<markdown body>"`,
    "",
    "Rules:",
    "- Use --repo with the id field, not the full owner/name unless it matches an id.",
    "- The command links the new issue back to the parent issue automatically.",
    "- Create sub-issues when a change clearly belongs in another linked repository.",
    "- In plan mode, prefer creating sub-issues for cross-repo work instead of editing source files here.",
    "- In development mode, create sub-issues for out-of-repo work; keep in-repo fixes in this worktree.",
    "- Do not create issues in repositories that are not listed above.",
  );

  return lines.join("\n");
}

export async function writeLinkedReposToWorktree(
  worktreePath: string,
  config: LinkedReposConfig,
): Promise<void> {
  const botDir = getWorktreeBotDir(worktreePath);
  await fs.mkdir(botDir, { recursive: true });
  await fs.writeFile(
    path.join(botDir, LINKED_REPOS_COPY_FILENAME),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
}
