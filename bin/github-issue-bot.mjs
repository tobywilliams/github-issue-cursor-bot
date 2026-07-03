#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "src", "github-issue-bot.ts");
const distEntry = path.join(root, "dist", "github-issue-bot.js");
const tsxBin = path.join(root, "node_modules", ".bin", "tsx");

function runNode(scriptPath) {
  const result = spawnSync(process.execPath, [scriptPath], {
    stdio: "inherit",
    env: process.env,
    cwd: process.cwd(),
  });
  process.exit(result.status ?? 1);
}

function runTsx() {
  const result = spawnSync(tsxBin, [entry], {
    stdio: "inherit",
    env: process.env,
    cwd: process.cwd(),
  });
  process.exit(result.status ?? 1);
}

if (existsSync(distEntry)) {
  runNode(distEntry);
} else if (existsSync(tsxBin)) {
  runTsx();
} else {
  console.error(
    "github-issue-bot is not ready to run. From the project directory, run:\n" +
      "  npm install\n" +
      "  npm run build   # optional, enables node dist/...\n" +
      "  npm run start:github-issues",
  );
  process.exit(1);
}
