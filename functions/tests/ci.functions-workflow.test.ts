import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";

/**
 * Functions CI contract.
 *
 * 1. The repository's only branch is `main` (`master` was renamed on
 *    2026-11-28). A push filter without `main` means backend CI never runs on
 *    the branch that ships.
 * 2. tests/appcheck.enrollment.test.ts (SEC-11) pins the App Check enrollment
 *    list against what the shipped clients send by READING the two app repos'
 *    sources. A backend-only checkout has neither, so the whole suite failed at
 *    import on every push since 2bd56d0 ("could not locate
 *    burgonomics-foundation-core"). The workflow must check both app repos out,
 *    at pinned commits, into the sibling paths that test resolves, before the
 *    test step.
 */
function readWorkflow(): string {
  const candidates = [
    path.resolve(process.cwd(), "../.github/workflows/functions-ci.yml"),
    path.resolve(process.cwd(), ".github/workflows/functions-ci.yml"),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      // Normalise line endings and drop full-line comments, which carry no meaning.
      return fs
        .readFileSync(file, "utf8")
        .replace(/\r\n/g, "\n")
        .replace(/^[ \t]*#.*\n/gm, "");
    }
  }
  throw new Error("functions-ci.yml not found from the functions test cwd");
}

/** The `branches:` list under `on.push`. */
function pushBranches(yml: string): string[] {
  const block = yml.match(/\n {2}push:\n {4}branches:\n((?: {6}- .+\n)+)/);
  expect(block, "on.push.branches block").toBeTruthy();
  return [...block![1].matchAll(/ {6}- (.+)\n/g)].map((m) => m[1].trim().replace(/^["']|["']$/g, ""));
}

/** The job's steps, one string per `- ` entry. */
function steps(yml: string): string[] {
  const start = yml.indexOf("\n    steps:\n");
  expect(start, "steps: block").toBeGreaterThan(-1);
  return yml.slice(start).split(/\n {6}- /).slice(1);
}

function field(step: string, key: string): string | undefined {
  const m = step.match(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, "m"));
  return m ? m[1].replace(/^["']|["']$/g, "") : undefined;
}

const APP_SOURCES = [
  ["pandejesal/Burgonomics-App", "burgonomics-foundation-core"],
  ["pandejesal/Burgonomics-Partner", "burgonomics-partner"],
] as const;

describe("Functions CI workflow contract", () => {
  const yml = readWorkflow();

  it("runs on pushes to main, the repository's only branch", () => {
    expect(pushBranches(yml)).toContain("main");
  });

  for (const [repository, dir] of APP_SOURCES) {
    it(`checks out ${repository} at a pinned commit into ${dir}`, () => {
      const step = steps(yml).find((s) => field(s, "repository") === repository);
      expect(step, `${repository} checkout step`).toBeTruthy();
      expect(field(step!, "uses")).toMatch(/^actions\/checkout@/);
      expect(field(step!, "path")).toBe(dir);
      expect(field(step!, "ref")).toMatch(/^[0-9a-f]{40}$/);
      expect(field(step!, "persist-credentials")).toBe("false");
    });
  }

  it("checks both app sources out before the unit tests run", () => {
    const all = steps(yml);
    const testStep = all.findIndex((s) => /\brun: npm run test\b/.test(s));
    expect(testStep, "npm run test step").toBeGreaterThan(-1);
    for (const [repository] of APP_SOURCES) {
      const at = all.findIndex((s) => field(s, "repository") === repository);
      expect(at, `${repository} checkout step`).toBeGreaterThan(-1);
      expect(at).toBeLessThan(testStep);
    }
  });
});
