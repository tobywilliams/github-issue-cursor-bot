#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "src", "create-linked-issue.ts");
const distEntry = path.join(root, "dist", "create-linked-issue.js");
const tsxBin = path.join(root, "node_modules", ".bin", "tsx");

function runNode(scriptPath, args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    stdio: "inherit",
    env: process.env,
    cwd: process.cwd(),
  });
  process.exit(result.status ?? 1);
}

function runTsx(args) {
  const result = spawnSync(tsxBin, [entry, ...args], {
    stdio: "inherit",
    env: process.env,
    cwd: process.cwd(),
  });
  process.exit(result.status ?? 1);
}

const args = process.argv.slice(2);

if (existsSync(distEntry)) {
  runNode(distEntry, args);
} else if (existsSync(tsxBin)) {
  runTsx(args);
} else {
  console.error(
    "create-linked-issue is not ready to run. From the project directory, run:\n" +
      "  npm install\n" +
      "  npm run build",
  );
  process.exit(1);
}
