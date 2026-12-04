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
 *    at `main` — not at a 40-hex release SHA — into the sibling paths that test
 *    resolves, before the test step. Hardcoded pins went months stale once and
 *    the contract silently described old clients; nothing here may pin a SHA
 *    again.
 * 3. Client drift arrives with no backend push, so a weekly `schedule` trigger
 *    must re-run the contract against the apps' current `main`.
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
  return [...block![1].matchAll(/ {6}- (.+)\n/g)].map((m) =>
    m[1].trim().replace(/^["']|["']$/g, ""),
  );
}

/** The job's steps, one string per `- ` entry. */
function steps(yml: string): string[] {
  const start = yml.indexOf("\n    steps:\n");
  expect(start, "steps: block").toBeGreaterThan(-1);
  return yml
    .slice(start)
    .split(/\n {6}- /)
    .slice(1);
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
    it(`checks out ${repository} at main into ${dir}`, () => {
      const step = steps(yml).find(
        (s) => field(s, "repository") === repository,
      );
      expect(step, `${repository} checkout step`).toBeTruthy();
      expect(field(step!, "uses")).toMatch(/^actions\/checkout@/);
      expect(field(step!, "path")).toBe(dir);
      // `main`, not a release SHA: the shipped client is the contract.
      expect(field(step!, "ref")).toBe("main");
      expect(field(step!, "persist-credentials")).toBe("false");
    });
  }

  it("pins no hardcoded commit id in either app checkout step", () => {
    const appSteps = steps(yml).filter((s) =>
      APP_SOURCES.some(([repository]) => field(s, "repository") === repository),
    );
    // Exactly one checkout per app repo: a second, pinned one would shadow this.
    expect(appSteps.length).toBe(APP_SOURCES.length);
    for (const step of appSteps) {
      // The 40-hex pin went stale once and the contract kept passing against
      // clients nobody shipped. Never let one come back.
      expect(step).not.toMatch(/\b[0-9a-f]{40}\b/);
    }
  });

  it("sweeps the app contract weekly, so client drift needs no backend push", () => {
    const schedule = yml.match(/\n {2}schedule:\n((?: {4}- cron: .+\n)+)/);
    expect(schedule, "on.schedule block").toBeTruthy();
    // Mondays 03:00 UTC.
    expect(schedule![1]).toContain("0 3 * * 1");
    // The schedule joins the existing triggers rather than replacing them.
    expect(yml).toMatch(/\n {2}pull_request:/);
    // Scheduled runs need the read-only token only; no extra permission block.
    expect(yml).toMatch(/\npermissions:\n {2}contents: read\n/);
  });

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

/**
 * The nine Firestore-rules emulator suites are the only proof that the shipped
 * `firestore.rules` / `storage.rules` enforce what the app assumes. Until this
 * job existed they ran on one machine and in no CI at all (round-1 finding G1:
 * five of nine had no npm script). The runner gets a JDK because the emulator
 * requires one, and the job must stay credential-free: the emulator runs against
 * a demo project id, never a real one.
 */
describe("Functions CI emulator job", () => {
  const yml = readWorkflow();

  it("runs the combined rules emulator lane in its own job", () => {
    expect(yml).toMatch(/\n {2}firestore-rules-emulator:\n/);
    expect(yml).toContain("run: npm run test:firestore-rules:all");
  });

  it("installs a JDK for the emulator and passes no secrets", () => {
    expect(yml).toMatch(/uses: actions\/setup-java@/);
    // firebase-tools 15 refuses anything below 21 ("no longer supports Java
    // version before 21"); the local JBR is 21, which is why the suites ran here.
    expect(yml).toContain('java-version: "21"');
    const job = yml.slice(yml.indexOf("firestore-rules-emulator:"));
    expect(job).not.toContain("secrets.");
  });

  it("installs the firebase CLI at a pinned version (it is not a dependency)", () => {
    const job = yml.slice(yml.indexOf("firestore-rules-emulator:"));
    const install = job.match(/run: npm install --global firebase-tools@(\d+\.\d+\.\d+)/);
    expect(install, "pinned firebase-tools install").toBeTruthy();
    // The CLI must be present before any emulator script runs.
    expect(job.indexOf("firebase-tools@")).toBeLessThan(
      job.indexOf("npm run test:firestore-rules:all"),
    );
  });
});

/**
 * `tests/storage.rules.test.ts` is the ONLY proof that the shipped
 * `storage.rules` grants what the customer app needs (owner-only create, images
 * only, <= 5 MB, no overwrite, no client delete). vitest.config.ts excludes it
 * from `npm test` unless `STORAGE_EMULATOR_HOST` is set, which only
 * `npm run test:storage-rules` does — and until this job existed no CI lane ran
 * that script, so the suite ran on one machine and nowhere else. The workflow
 * header even claimed the Firestore lane covered storage.rules; it never did.
 */
describe("Functions CI storage-rules job", () => {
  const yml = readWorkflow();
  const job = () => {
    const at = yml.indexOf("\n  storage-rules-emulator:\n");
    expect(at, "storage-rules-emulator job").toBeGreaterThan(-1);
    return yml.slice(at);
  };

  it("runs the storage rules suite in its own job and cannot be skipped quietly", () => {
    expect(job()).toContain("run: npm run test:storage-rules");
    expect(job()).not.toContain("continue-on-error");
  });

  it("gives the emulator a JDK and installs the CLI first, at the sibling lane's pin", () => {
    const j = job();
    expect(j).toMatch(/uses: actions\/setup-java@/);
    expect(j).toContain('java-version: "21"');
    // One pin for both emulator lanes: two versions drift, one config does not.
    const pinned = yml.match(/firebase-tools@(\d+\.\d+\.\d+)/);
    expect(pinned, "pinned firebase-tools").toBeTruthy();
    expect(j).toContain(`firebase-tools@${pinned![1]}`);
    expect(j.indexOf("firebase-tools@")).toBeLessThan(
      j.indexOf("npm run test:storage-rules"),
    );
    expect(j.indexOf("run: npm ci")).toBeLessThan(
      j.indexOf("npm run test:storage-rules"),
    );
  });

  it("stays credential-free: the emulator runs a demo project only", () => {
    expect(job()).not.toContain("secrets.");
  });
});
