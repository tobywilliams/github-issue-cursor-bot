#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..");
const distEntry = path.join(projectRoot, "dist", "web-ui.js");
const srcEntry = path.join(projectRoot, "src", "web-ui.ts");

const useDist = spawnSync("node", ["--input-type=module", "-e", "import fs from 'fs'; process.exit(fs.existsSync(process.argv[1]) ? 0 : 1)", distEntry], {
  stdio: "ignore",
}).status === 0;

const entry = useDist ? distEntry : srcEntry;
const runner = useDist ? "node" : "npx";
const args = useDist ? [entry] : ["tsx", entry];

process.exit(
  spawnSync(runner, args, {
    cwd: projectRoot,
    stdio: "inherit",
    env: process.env,
  }).status ?? 1,
);
