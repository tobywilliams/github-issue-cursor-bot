import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
): Promise<string> {
  return await new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      cwd,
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
          `${command} ${args.join(" ")} failed with code ${code}: ${stderr || stdout}`,
        ),
      );
    });
  });
}

export type RepoValidationResult = {
  localPath: string;
  githubRepo: string | null;
  defaultBranch: string | null;
  isGitRepo: boolean;
  error?: string;
  warnings?: string[];
};

/** True when origin cannot use GH_TOKEN / HTTPS credential helpers. */
export function isSshGitRemote(remoteUrl: string): boolean {
  const value = remoteUrl.trim();
  if (value.startsWith("git@") || value.startsWith("ssh://")) {
    return true;
  }
  // scp-like host:path without a URL scheme (not https://...)
  return !value.includes("://") && /^[^/]+:[^/]/.test(value);
}

/**
 * SSH remotes are fine for local `gh auth` + SSH agent setups.
 * Only warn in Docker/NAS, where git push relies on GH_TOKEN over HTTPS.
 */
export function shouldWarnAboutSshRemotes(): boolean {
  const flag = process.env.RUNNING_IN_DOCKER?.trim().toLowerCase();
  if (flag === "1" || flag === "true") {
    return true;
  }
  try {
    return fs.existsSync("/.dockerenv");
  } catch {
    return false;
  }
}

export async function getOriginRemoteUrl(
  repoPath: string,
): Promise<string | null> {
  try {
    const url = await runCommand(
      "git",
      ["remote", "get-url", "origin"],
      repoPath,
    );
    return url.trim() || null;
  } catch {
    return null;
  }
}

export function sshRemoteWarning(repoPath: string, remoteUrl: string): string {
  return (
    `Origin for ${repoPath} is an SSH remote (${remoteUrl}). ` +
    "Docker/NAS deploys authenticate git with GH_TOKEN over HTTPS — " +
    "run: git remote set-url origin https://github.com/OWNER/REPO.git"
  );
}

export async function validateLocalRepoPath(
  localPath: string,
  githubRepoOverride?: string | null,
): Promise<RepoValidationResult> {
  const resolvedPath = path.resolve(localPath.trim());
  const warnings: string[] = [];

  try {
    await runCommand("git", ["rev-parse", "--is-inside-work-tree"], resolvedPath);
  } catch (error) {
    return {
      localPath: resolvedPath,
      githubRepo: githubRepoOverride?.trim() || null,
      defaultBranch: null,
      isGitRepo: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (shouldWarnAboutSshRemotes()) {
    const originUrl = await getOriginRemoteUrl(resolvedPath);
    if (originUrl && isSshGitRemote(originUrl)) {
      warnings.push(sshRemoteWarning(resolvedPath, originUrl));
    }
  }

  if (githubRepoOverride?.trim()) {
    return {
      localPath: resolvedPath,
      githubRepo: githubRepoOverride.trim(),
      defaultBranch: null,
      isGitRepo: true,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  try {
    const stdout = await runCommand(
      "gh",
      ["repo", "view", "--json", "nameWithOwner,defaultBranchRef"],
      resolvedPath,
    );
    const info = JSON.parse(stdout) as {
      nameWithOwner?: string;
      defaultBranchRef?: { name?: string };
    };

    return {
      localPath: resolvedPath,
      githubRepo: info.nameWithOwner ?? null,
      defaultBranch: info.defaultBranchRef?.name ?? null,
      isGitRepo: true,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (error) {
    return {
      localPath: resolvedPath,
      githubRepo: null,
      defaultBranch: null,
      isGitRepo: true,
      error: error instanceof Error ? error.message : String(error),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}
