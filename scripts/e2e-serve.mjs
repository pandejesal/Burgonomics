// Preflight + static server launcher for the Playwright webview suite.
//
// Playwright's `webServer` only waits for the URL to answer, so a wrong build
// directory degrades into a 15s timeout, and a directory that exists but has no
// index.html degrades into an SPA fallback that answers 404 forever. Either way
// the failure is indistinguishable from a slow machine.
//
// This wrapper refuses to start unless the directory really is a vite build
// output (index.html at its root), then hands off to scripts/spa-server.mjs.
//
// Usage: node scripts/e2e-serve.mjs <buildDir> <port>
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [dirArgument, portArgument] = process.argv.slice(2);

function fail(message) {
  process.stderr.write(`\n[e2e-serve] ${message}\n\n`);
  process.exit(1);
}

if (!dirArgument || !portArgument) {
  fail("usage: node scripts/e2e-serve.mjs <buildDir> <port>");
}

const port = Number(portArgument);
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  fail(`invalid port: ${portArgument}`);
}

const root = path.resolve(dirArgument);

if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  fail(
    `build directory not found: ${root}\n` +
      "Build the app first — the webview suite only ever serves production output.",
  );
}

const indexPath = path.join(root, "index.html");
if (!fs.existsSync(indexPath)) {
  fail(
    `${indexPath} is missing.\n` +
      "The served directory must be the vite build output that contains index.html " +
      "(see the app's vite config `build.outDir`).",
  );
}

// index.html alone is not enough: the app *source* root also has one, wired to
// /src/*.tsx and unusable over plain HTTP. A real build references a hashed
// bundle under /assets/, so require that and require the files to exist.
const html = fs.readFileSync(indexPath, "utf8");
const assetRefs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
if (assetRefs.length === 0) {
  fail(
    `${indexPath} references no /assets/ bundle.\n` +
      `${root} looks like source, not a vite build output. Run the app's build first.`,
  );
}
const missingAssets = assetRefs.filter((ref) => !fs.existsSync(path.join(root, ref)));
if (missingAssets.length > 0) {
  fail(
    `${indexPath} references files that do not exist:\n` +
      missingAssets.map((ref) => `  ${path.join(root, ref)}`).join("\n") +
      "\nThe build output is incomplete — rebuild the app.",
  );
}

const here = path.dirname(fileURLToPath(import.meta.url));
const server = spawn(process.execPath, [path.join(here, "spa-server.mjs"), root, String(port)], {
  stdio: "inherit",
});

server.on("exit", (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.kill(signal));
}
