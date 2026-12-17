#!/usr/bin/env node
/**
 * Cross-platform launcher for the compiled backfill scripts.
 *
 * The `functions` package scripts used to prepend
 * `set "NODE_PATH=node_modules" && ...`, which is cmd.exe-only: on macOS/Linux
 * (and in Git Bash) the `set` builtin does not exist and the backfill either
 * failed or resolved `firebase-admin` from the wrong tree. This wrapper sets
 * NODE_PATH with `path.delimiter` (the same value on every platform) and execs
 * the compiled entry with the current Node binary, forwarding every argument.
 *
 * Usage (from functions/, or via `npm --prefix functions run backfill:*`):
 *   node ../scripts/backfill/run.mjs backfillOrders.js [--apply]
 *   node ../scripts/backfill/run.mjs seedFirstAdmin.js
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [, , entry, ...rest] = process.argv;

if (!entry || entry === "--help") {
  console.error("Usage: node scripts/backfill/run.mjs <compiled-entry.js> [args...]");
  console.error("Compile first: cd functions && npx tsc -p ../scripts/backfill/tsconfig.json");
  process.exit(entry === "--help" ? 0 : 2);
}

const compiled = path.join(HERE, "dist", entry);
if (!existsSync(compiled)) {
  console.error(`::error::${path.relative(HERE, compiled)} is missing — compile the backfills first:`);
  console.error("  cd functions && npx tsc -p ../scripts/backfill/tsconfig.json");
  process.exit(2);
}

// functions/node_modules is where firebase-admin is installed; the compiled
// scripts live outside that package tree.
const functionsModules = path.resolve(HERE, "..", "..", "functions", "node_modules");
const nodePath = [functionsModules, process.env.NODE_PATH]
  .filter((value) => value && value.trim())
  .join(path.delimiter);

const result = spawnSync(process.execPath, [compiled, ...rest], {
  stdio: "inherit",
  env: { ...process.env, NODE_PATH: nodePath },
});

if (result.error) {
  console.error(`::error::failed to run ${entry}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
