/**
 * Writes an axe accessibility report to disk for the Playwright a11y gate
 * (playwright-a11y.spec.ts).
 *
 * Filesystem work lives here rather than in the spec for the same reason
 * scripts/e2e-route-contract.cjs does: the repo root has no @types/node, so the
 * .spec.ts files stay free of node builtins.
 *
 * Usage from the spec:
 *   writeA11yReport(testInfo.config.rootDir, slug, payload) -> absolute path
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPORT_DIR = path.join("test-results", "a11y-reports");

/**
 * @param {string} rootDir repository root (Playwright's config.rootDir)
 * @param {string} slug report-safe route slug, also the filename
 * @param {unknown} payload JSON-serialisable axe result
 * @returns {string} absolute path of the written report
 */
function writeA11yReport(rootDir, slug, payload) {
  if (!rootDir) throw new Error("writeA11yReport: rootDir is required");
  if (!slug) throw new Error("writeA11yReport: slug is required");

  // The slug is a literal from the route table, never user input, but a path
  // separator here would silently write outside REPORT_DIR.
  if (/[\\/]/.test(slug)) {
    throw new Error(`writeA11yReport: slug must not contain a path separator: ${slug}`);
  }

  const directory = path.join(rootDir, REPORT_DIR);
  fs.mkdirSync(directory, { recursive: true });

  const file = path.join(directory, `${slug}.json`);
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
  return file;
}

module.exports = { writeA11yReport };
