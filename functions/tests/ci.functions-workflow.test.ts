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

/** Extract one top-level job block (stops before the next job at 2-space indent). */
function jobBlock(yml: string, name: string): string {
  const marker = `\n  ${name}:\n`;
  const start = yml.indexOf(marker);
  expect(start, `${name} job`).toBeGreaterThan(-1);
  const rest = yml.slice(start + 1);
  const next = rest.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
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
      // clients nobody shipped. Never let one come back in the checkout REF.
      // The `uses:` line is excluded: ACTION refs are pinned to reviewed SHAs
      // (see the "Root workflow action pins" contract below), which is a
      // different thing from pinning the client sources under test.
      expect(step.replace(/^\s*uses:.*\n/gm, "")).not.toMatch(/\b[0-9a-f]{40}\b/);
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

  it("points that test step at the real customer src for the composition suite", () => {
    const step = steps(yml).find((s) => /\brun: npm run test\b/.test(s));
    expect(step, "npm run test step").toBeTruthy();
    // Absolute: the step runs from functions/, so a bare relative path would
    // resolve inside the functions package and the real HttpClient would be
    // "not found" — exactly the failure this contract exists to prevent.
    expect(step!).toMatch(
      /CHECKOUT_CUSTOMER_SRC:\s*\$\{\{\s*github\.workspace\s*\}\}\/burgonomics-foundation-core\/src/,
    );
  });

  it("makes a missing customer source a CI failure, not a silent skip", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "checkout.wire-real-client.route.test.ts"),
      "utf8",
    );
    expect(source).toMatch(/process\.env\.CI\s*===\s*"true"|GITHUB_ACTIONS/);
    expect(source).toMatch(/skipped suite is not proof/);
  });
});

/**
 * The Firestore-rules emulator suites named in `test:firestore-rules:all` are
 * the only proof that the shipped `firestore.rules` / `storage.rules` enforce
 * what the app assumes. Until this job existed they ran on one machine and in
 * no CI at all (round-1 finding G1: five had no npm script). The runner gets a
 * JDK because the emulator requires one, and the job must stay credential-free:
 * the emulator runs against a demo project id, never a real one.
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
    const job = jobBlock(yml, "firestore-rules-emulator");
    expect(job).not.toContain("secrets.");
  });

  it("installs the firebase CLI at a pinned version (it is not a dependency)", () => {
    const job = jobBlock(yml, "firestore-rules-emulator");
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
  const job = () => jobBlock(yml, "storage-rules-emulator");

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

/**
 * A proving suite that exists on disk but is in no npm script is dead weight:
 * `npm test` excludes emulator suites (no emulator on a bare machine), so the
 * only way it ever runs is an explicit `:all` entry or a dedicated script.
 * Enumerate from disk, not from a hand-maintained list — a NEW suite cannot be
 * orphaned, and a deleted suite cannot leave a stale script entry behind.
 */
describe("Emulator suite coverage", () => {
  const scripts = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"),
  ).scripts as Record<string, string>;
  const allScript = scripts["test:firestore-rules:all"] ?? "";
  const dedicated = Object.entries(scripts)
    .filter(([name]) => name.startsWith("test:firestore-rules:") && name !== "test:firestore-rules:all")
    .map(([, command]) => command);
  const onDisk = fs
    .readdirSync(__dirname)
    .filter((file) => file.endsWith(".emulator.test.ts"))
    .sort();

  it("includes every emulator suite from disk in :all or a dedicated script", () => {
    expect(onDisk.length, "emulator suites on disk").toBeGreaterThan(0);
    for (const suite of onDisk) {
      const needle = `tests/${suite}`;
      expect(
        allScript.includes(needle) || dedicated.some((command) => command.includes(needle)),
        `${suite} is orphaned: add it to test:firestore-rules:all or a dedicated script`,
      ).toBe(true);
    }
  });

  it("names no missing suite in :all", () => {
    const named = [...allScript.matchAll(/tests\/([\w.-]+\.emulator\.test\.ts)/g)].map((m) => m[1]);
    // A suite may live in a dedicated script only; :all must simply name none
    // that no longer exist.
    expect(named.length, "suites named in :all").toBeLessThanOrEqual(onDisk.length);
    for (const suite of named) {
      expect(onDisk, `${suite} named in :all but missing on disk`).toContain(suite);
    }
  });

  it("keeps a dedicated chat-create-channel lane alongside the combined lane", () => {
    const dedicatedChatCreate = Object.entries(scripts).find(
      ([name]) => name === "test:firestore-rules:chat-create",
    );
    expect(dedicatedChatCreate, "test:firestore-rules:chat-create script").toBeTruthy();
    expect(dedicatedChatCreate![1]).toContain("tests/rules.chat-create-channel.emulator.test.ts");
    expect(allScript).toContain("tests/rules.chat-create-channel.emulator.test.ts");
  });

  it("excludes every emulator suite on disk from vitest.config.ts when FIRESTORE_EMULATOR_HOST is unset", () => {
    const vitestConfig = fs
      .readFileSync(path.resolve(process.cwd(), "vitest.config.ts"), "utf8")
      .replace(/\/\/.*$/gm, "");
    const firestoreBranch = vitestConfig.match(
      /process\.env\.FIRESTORE_EMULATOR_HOST\s*\?\s*\[\s*\]\s*:\s*\[([\s\S]*?)\]/,
    );
    expect(firestoreBranch, "FIRESTORE_EMULATOR_HOST exclude branch in vitest.config.ts").toBeTruthy();
    const excluded = [
      ...new Set(
        [...firestoreBranch![1].matchAll(/["'](tests\/[\w.-]+\.emulator\.test\.ts)["']/g)].map(
          (m) => m[1],
        ),
      ),
    ].sort();
    const expected = onDisk.map((suite) => `tests/${suite}`).sort();
    expect(
      expected.filter((suite) => !excluded.includes(suite)),
      "emulator suites missing from functions/vitest.config.ts exclude list (M13 regression)",
    ).toEqual([]);
    expect(
      excluded.filter((suite) => !expected.includes(suite)),
      "stale emulator suites listed in functions/vitest.config.ts exclude list",
    ).toEqual([]);
  });

  it("excludes storage.rules.test.ts from vitest.config.ts when STORAGE_EMULATOR_HOST is unset", () => {
    const vitestConfig = fs
      .readFileSync(path.resolve(process.cwd(), "vitest.config.ts"), "utf8")
      .replace(/\/\/.*$/gm, "");
    const storageBranch = vitestConfig.match(
      /process\.env\.STORAGE_EMULATOR_HOST\s*\?\s*\[\s*\]\s*:\s*\[([\s\S]*?)\]/,
    );
    expect(storageBranch, "STORAGE_EMULATOR_HOST exclude branch in vitest.config.ts").toBeTruthy();
    expect(storageBranch![1]).toContain('"tests/storage.rules.test.ts"');
    expect(scripts["test:storage-rules"] ?? "").toContain("tests/storage.rules.test.ts");
  });
});

/** Two root workflows installing two different CLIs is how "works on my lane" starts. */
describe("Firebase CLI pin parity", () => {
  const pinnedIn = (workflow: string): string[] => {
    const yml = fs.readFileSync(
      path.resolve(process.cwd(), "..", ".github", "workflows", workflow),
      "utf8",
    );
    return [...yml.matchAll(/firebase-tools@(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  };

  it("uses the same pinned version in both root workflows", () => {
    const all = [...pinnedIn("functions-ci.yml"), ...pinnedIn("customer-emulator-harness-gate.yml")];
    expect(all.length).toBeGreaterThan(0);
    expect(new Set(all).size, `pins found: ${all.join(", ")}`).toBe(1);
    expect(all[0]).toBe("15.34.2");
  });
});

/**
 * Supply chain: a mutable `@v4` ref floats to whatever that tag points at when
 * the job runs. Every root workflow must pin each official action it uses to
 * the SAME reviewed 40-hex commit, with a leading `# vN` comment so a reader
 * still knows the version. The pins were verified against the live v4 tags
 * (git ls-remote + GitHub commits API, 2026-12-08); all workflows must match.
 * Only the emulator lanes need actions/setup-java - web-e2e must not inherit a
 * requirement for it just because the tuple now covers a third workflow.
 */
describe("Root workflow action pins", () => {
  const workflows = [
    "functions-ci.yml",
    "customer-emulator-harness-gate.yml",
    "web-e2e.yml",
    "root-guards.yml",
  ] as const;
  type WorkflowName = (typeof workflows)[number];

  /** The emulator is the only reason a root workflow needs a JDK. */
  const emulatorWorkflows = new Set<WorkflowName>([
    "functions-ci.yml",
    "customer-emulator-harness-gate.yml",
  ]);

  const vettedPins: Record<string, { sha: string; version: string }> = {
    "actions/checkout": {
      sha: "11d5960a326750d5838078e36cf38b85af677262",
      version: "v4",
    },
    "actions/setup-node": {
      sha: "49933ea5288caeca8642d1e84afbd3f7d6820020",
      version: "v4",
    },
    "actions/setup-java": {
      sha: "cf277c60eb25467037889841efdb72551f06f6c3",
      version: "v4",
    },
    "actions/upload-artifact": {
      sha: "ea165f8d65b6e75b540449e92b4886f43607fa02",
      version: "v4",
    },
  };

  interface ActionUse {
    workflow: WorkflowName;
    action: string;
    sha: string;
    comment: string;
  }

  const readRawWorkflow = (workflow: WorkflowName): string => {
    for (const file of [
      path.resolve(process.cwd(), "..", ".github", "workflows", workflow),
      path.resolve(__dirname, "..", "..", ".github", "workflows", workflow),
    ]) {
      if (fs.existsSync(file)) {
        return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      }
    }
    throw new Error(`${workflow} not found from the functions test cwd`);
  };

  const actionUses = (workflow: WorkflowName): ActionUse[] =>
    [
      ...readRawWorkflow(workflow).matchAll(
        /^[ \t]*(?:-[ \t]+)?uses:[ \t]*(\S+)[ \t]*(?:#[ \t]*(.*?))?[ \t]*$/gm,
      ),
    ].map((match) => {
      const at = match[1].lastIndexOf("@");
      return {
        workflow,
        action: match[1].slice(0, at),
        sha: match[1].slice(at + 1),
        comment: (match[2] ?? "").trim(),
      };
    });

  const allUses = workflows.flatMap(actionUses);
  const officialUses = allUses.filter((use) => use.action.startsWith("actions/"));

  it("pins every actions/* ref to a 40-hex commit, never a mutable tag", () => {
    expect(officialUses.length, "official action uses").toBeGreaterThan(0);
    for (const use of officialUses) {
      expect(use.sha, `${use.workflow}: ${use.action} ref`).toMatch(
        /^[0-9a-f]{40}$/,
      );
      expect(use.sha, `${use.workflow}: ${use.action} mutable tag`).not.toMatch(
        /^v\d+$/,
      );
    }
    for (const workflow of workflows) {
      expect(
        readRawWorkflow(workflow),
        `${workflow} still has a mutable action tag`,
      ).not.toMatch(/uses:\s*actions\/[^\s#]+@v\d+/);
    }
  });

  it("uses one reviewed SHA per action across all root workflows", () => {
    for (const [action, expected] of Object.entries(vettedPins)) {
      const found = allUses.filter((use) => use.action === action);
      // setup-java and upload-artifact are only required where they belong;
      // checkout and setup-node are required in every root workflow.
      expect(found.length, `${action} uses in root workflows`).toBeGreaterThan(0);
      for (const use of found) {
        expect(use.sha, `${use.workflow}: ${action}`).toBe(expected.sha);
      }
    }
    for (const action of new Set(officialUses.map((use) => use.action))) {
      const shas = new Set(
        officialUses.filter((use) => use.action === action).map((use) => use.sha),
      );
      expect(shas.size, `${action} pinned differently across root workflows`).toBe(1);
    }
    for (const workflow of workflows) {
      const required = ["actions/checkout", "actions/setup-node"];
      if (emulatorWorkflows.has(workflow)) required.push("actions/setup-java");
      for (const action of required) {
        expect(
          actionUses(workflow).some((use) => use.action === action),
          `${workflow} is missing ${action}`,
        ).toBe(true);
      }
      // No JDK in the browser lane: a needless setup-java would be an unused
      // action pin rather than a reviewed requirement.
      if (!emulatorWorkflows.has(workflow)) {
        expect(
          actionUses(workflow).some((use) => use.action === "actions/setup-java"),
          `${workflow} unexpectedly requires a JDK`,
        ).toBe(false);
      }
    }
  });

  it("labels each SHA with a readable # vN comment matching the reviewed version", () => {
    for (const use of officialUses) {
      const version = use.comment.match(/^v(\d+)\b/);
      expect(
        version,
        `${use.workflow}: ${use.action} needs a leading "# vN" comment`,
      ).toBeTruthy();
      const expected = vettedPins[use.action];
      expect(expected, `${use.action} is not a reviewed action`).toBeTruthy();
      expect(`v${version![1]}`, `${use.workflow}: ${use.action}`).toBe(
        expected!.version,
      );
    }
  });
});

/**
 * Deploy lanes (deploy-production.yml / deploy-staging.yml): manual +
 * approval-gated, preceded by a credential-free `test` job the deploy job
 * needs, with a petpooja_only profile that skips the Razorpay/OTP gates,
 * writes PETPOOJA_ONLY=true, propagates the Petpooja runtime knobs, mirrors
 * the runtime PETPOOJA_ENABLED spellings, and ships an explicit Petpooja
 * function list. Action refs must stay on the reviewed SHAs pinned above.
 */
describe("Deploy workflow contracts (production + staging)", () => {
  const deployWorkflows = ["deploy-production.yml", "deploy-staging.yml"] as const;

  const readDeployWorkflow = (name: (typeof deployWorkflows)[number]): string => {
    for (const file of [
      path.resolve(process.cwd(), "..", ".github", "workflows", name),
      path.resolve(__dirname, "..", "..", ".github", "workflows", name),
    ]) {
      if (fs.existsSync(file)) {
        return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
      }
    }
    throw new Error(`${name} not found from the functions test cwd`);
  };

  const vettedDeployPins: Record<string, string> = {
    "actions/checkout": "11d5960a326750d5838078e36cf38b85af677262",
    "actions/setup-node": "49933ea5288caeca8642d1e84afbd3f7d6820020",
    "actions/setup-java": "cf277c60eb25467037889841efdb72551f06f6c3",
  };

  for (const name of deployWorkflows) {
    const yml = readDeployWorkflow(name);

    it(`${name} offers the petpooja_only profile input`, () => {
      expect(yml).toMatch(/\n {6}petpooja_only:\n/);
      expect(yml).toContain("PETPOOJA_ONLY=true");
    });

    it(`${name} gates the deploy job behind a credential-free test job`, () => {
      expect(yml).toMatch(/\n {2}test:\n/);
      expect(yml).toMatch(/\n {4}needs: test\n/);
      const testJob = yml.slice(yml.indexOf("\n  test:\n"), yml.indexOf("\n  deploy-"));
      expect(testJob).not.toContain("${{ secrets.");
      expect(testJob).toContain("tests/env.deploy-guards.test.ts");
    });

    it(`${name} proves storage.rules in the emulator for storage/both scopes`, () => {
      const testJob = yml.slice(yml.indexOf("\n  test:\n"), yml.indexOf("\n  deploy-"));
      expect(testJob).toMatch(
        /uses: actions\/setup-java@cf277c60eb25467037889841efdb72551f06f6c3 # v4/,
      );
      expect(testJob).toMatch(/Storage rules suite \(emulator\)/);
      expect(testJob).toContain("run: npm run test:storage-rules");
      const scopeCondition =
        /if:\s*\$\{\{\s*inputs\.deploy_scope == 'storage' \|\| inputs\.deploy_scope == 'both'\s*\}\}/g;
      expect((testJob.match(scopeCondition) ?? []).length).toBeGreaterThanOrEqual(3);
      expect(testJob).not.toContain("continue-on-error");
      const depsAt = testJob.indexOf("npm ci --ignore-scripts");
      const cliAt = testJob.indexOf("firebase-tools@15.34.2");
      const suiteAt = testJob.indexOf("npm run test:storage-rules");
      expect(depsAt, `${name}: functions npm ci in test job`).toBeGreaterThan(-1);
      expect(cliAt, `${name}: pinned Firebase CLI install`).toBeGreaterThan(depsAt);
      expect(suiteAt, `${name}: storage rules emulator suite`).toBeGreaterThan(cliAt);
    });

    it(`${name} propagates the Petpooja runtime knobs + alert webhooks into functions/.env`, () => {
      for (const knob of [
        "PETPOOJA_WEBHOOK_TOKENS",
        "PETPOOJA_STOCK_PUSH_ENABLED",
        "PETPOOJA_REQUIRE_REPLAY_HEADERS",
        "SLACK_DEV_WEBHOOK_URL",
        "DISCORD_DEV_WEBHOOK_URL",
      ]) {
        expect(yml, knob).toContain(knob);
      }
    });

    it(`${name} accepts the runtime PETPOOJA_ENABLED spellings`, () => {
      expect(yml).toContain("true|1|yes|on)");
      expect(yml).toContain("false|0|no|off");
    });

    /**
     * Round-7 finding W4-R7-F7: the stock-push gate accepted only the literal
     * `true` while its own refusal message advertised true/1/yes/on — so an
     * operator who set PETPOOJA_STOCK_PUSH_ENABLED=1 got a deploy failure that
     * contradicted the message. The gate now mirrors the normalized spellings.
     */
    it(`${name} accepts true|1|yes|on for PETPOOJA_STOCK_PUSH_ENABLED`, () => {
      const start = yml.indexOf("stock_push_enabled=false");
      expect(start, `${name}: stock-push gate`).toBeGreaterThan(-1);
      const end = yml.indexOf("esac", start);
      expect(end, `${name}: stock-push gate end`).toBeGreaterThan(start);
      const gate = yml.slice(start, end);
      expect(gate).toContain("true|1|yes|on) stock_push_enabled=true");
      expect(gate).toContain("false|0|no|off");
      // Non-vacuity: the old literal-only arm must not return.
      expect(gate).not.toMatch(/^\s{12}true\) stock_push_enabled=true$/m);
    });

    it(`${name} petpooja_only deploy ships the explicit Petpooja function list only`, () => {
      for (const fn of [
        "functions:api",
        "functions:retryPetpoojaOrders",
        "functions:retryPetpoojaOrderCancels",
        "functions:alertPendingPetpoojaOrders",
        "functions:restoreSoldOutItems",
      ]) {
        expect(yml, fn).toContain(fn);
      }
      // The hourly vendor-pull menu sync is pending a vendor decision and
      // must never ride the petpooja_only list.
      expect(yml).not.toContain("functions:hourlyPetpoojaMenuSync");
    });

    it(`${name} pins every actions/* ref to the reviewed SHAs`, () => {
      const uses = [
        ...yml.matchAll(
          /^[ \t]*(?:-[ \t]+)?uses:[ \t]*(\S+)[ \t]*(?:#[ \t]*(.*?))?[ \t]*$/gm,
        ),
      ].map((m) => ({ ref: m[1], comment: (m[2] ?? "").trim() }));
      expect(uses.length, `${name} official action uses`).toBeGreaterThan(0);
      for (const use of uses) {
        const at = use.ref.lastIndexOf("@");
        const action = use.ref.slice(0, at);
        const sha = use.ref.slice(at + 1);
        expect(sha, `${name}: ${action} ref`).toMatch(/^[0-9a-f]{40}$/);
        expect(use.comment, `${name}: ${action} needs a leading "# vN" comment`).toMatch(
          /^v\d+\b/,
        );
        const vetted = vettedDeployPins[action];
        if (vetted) {
          expect(sha, `${name}: ${action}`).toBe(vetted);
        }
      }
    });
  }

  it("production skips the live Razorpay gate only under petpooja_only", () => {
    const yml = readDeployWorkflow("deploy-production.yml");
    expect(yml).toContain("!inputs.petpooja_only");
  });

  /**
   * Round-7 finding W3-R7-F4: production's petpooja_only guard refused only
   * `firestore`, so `deploy_scope=storage` + `petpooja_only` passed a check that
   * exists to stop a Petpooja-only run from going anywhere but the functions
   * lane. Staging already refused both. The guard is enumerated from each
   * workflow's own deploy_scope choice list, so a newly offered scope cannot
   * slip past the refusal.
   */
  it("both lanes refuse petpooja_only for every scope that is not functions/both", () => {
    for (const name of deployWorkflows) {
      const yml = readDeployWorkflow(name);
      const scopeBlock = yml.slice(
        yml.indexOf("\n      deploy_scope:\n"),
        yml.indexOf("\n      petpooja_only:\n"),
      );
      const options = [...scopeBlock.matchAll(/^\s{10}- (\w+)$/gm)].map((m) => m[1]);
      expect(options, `${name}: deploy_scope options`).toContain("functions");
      expect(options, `${name}: deploy_scope options`).toContain("both");
      expect(options, `${name}: deploy_scope options`).toContain("storage");

      const guardAt = yml.indexOf('\n          if [ "$petpooja_only" = "true" ] &&');
      expect(guardAt, `${name}: petpooja_only scope guard`).toBeGreaterThan(-1);
      const guardEnd = yml.indexOf("\n          fi", guardAt);
      expect(guardEnd, `${name}: petpooja_only scope guard end`).toBeGreaterThan(guardAt);
      const guard = yml.slice(guardAt, guardEnd);

      for (const scope of options.filter((option) => option !== "functions" && option !== "both")) {
        expect(guard, `${name}: petpooja_only accepts deploy_scope=${scope}`).toContain(
          `"${scope}"`,
        );
      }
    }
  });

  /**
   * Round-7 finding W1-R7-F8: the staging writer accepted
   * PETPOOJA_ENABLED=true with no endpoint URLs, while production failed closed.
   * An enabled bridge with no menu/order/cancel URL only fails later, per call.
   */
  it("both lanes fail closed when an enabled Petpooja bridge has no endpoint URLs", () => {
    for (const name of deployWorkflows) {
      const yml = readDeployWorkflow(name);
      expect(yml, `${name}: missing-urls accumulator`).toContain('missing_urls=""');
      for (const url of [
        "PETPOOJA_MENU_URL",
        "PETPOOJA_ORDER_URL",
        "PETPOOJA_CANCEL_URL",
        "PETPOOJA_STOCK_URL",
      ]) {
        expect(yml, `${name}: ${url} not in the missing-urls gate`).toContain(url);
      }
      expect(yml, `${name}: no refusal message`).toMatch(
        /URL secret\(s\) absent|live URL secret\(s\) absent/,
      );
    }
  });

  /**
   * Round-7 finding W1-R7-F13: storage.rules was in firebase.json but not
   * reachable from the production lane's deploy_scope.
   */
  it("production offers an explicit storage scope that deploys only storage", () => {
    const yml = readDeployWorkflow("deploy-production.yml");
    expect(yml).toMatch(/\n {10}- storage\n/);
    expect(yml).toContain(
      "firebase deploy --config firebase.json --project burgonomics-prod --only storage",
    );
  });

  /**
   * Round-7 finding W2-R7-F6: production gained an explicit storage scope but
   * staging did not, so storage.rules could never ship to staging.
   */
  it("staging offers the same explicit storage scope (staging config + project)", () => {
    const yml = readDeployWorkflow("deploy-staging.yml");
    expect(yml).toMatch(/\n {10}- storage\n/);
    expect(yml).toContain(
      "firebase deploy --config firebase.staging.json --project burgonomics-7faa8 --only storage",
    );
  });

  /**
   * Round-7 finding W2-R7-F1: `npm --prefix functions run deploy` invoked a bare
   * `firebase deploy --only functions`, which follows the `.firebaserc` default
   * (staging) instead of production.
   */
  it("the functions npm deploy script names the production config and project", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"),
    ) as { scripts: Record<string, string> };
    const deploy = pkg.scripts.deploy;
    expect(deploy).toContain("--config ../firebase.json");
    expect(deploy).toContain("--project burgonomics-prod");
    expect(deploy).toContain("--only functions");
    expect(deploy).not.toMatch(/firebase deploy --only/);
  });
});

/**
 * Round-7 finding W1-R7-F4: the root guard suites (deploy-config contract,
 * rollout preflight, hosting validator, store-listing/privacy parity, staff
 * audit, shared pricing parity) ran nowhere in CI. `root-guards.yml` is the
 * credential-free lane; it must stay read-only, run `npm test`, and check the
 * app repos out at `main` for the parity suites that read them.
 */
describe("Root guard suites workflow", () => {
  const yml = fs
    .readFileSync(
      path.resolve(process.cwd(), "..", ".github", "workflows", "root-guards.yml"),
      "utf8",
    )
    .replace(/\r\n/g, "\n");

  it("exists as a credential-free job with no deploy steps", () => {
    expect(yml).toMatch(/\n {2}guard-suites:\n/);
    expect(yml).not.toContain("${{ secrets.");
    expect(yml).not.toMatch(/firebase deploy/);
  });

  it("runs the root aggregate and the shared parity suite", () => {
    expect(yml).toContain("run: npm test");
    expect(yml).toContain("npm test --prefix shared");
  });

  it("checks both app repos out at main for the parity suites", () => {
    for (const [repository, dir] of APP_SOURCES) {
      const at = yml.indexOf(`repository: ${repository}`);
      expect(at, `${repository} checkout`).toBeGreaterThan(-1);
      const block = yml.slice(at, at + 400);
      expect(block, `${repository} ref`).toContain("ref: main");
      expect(block, `${repository} path`).toContain(`path: ${dir}`);
      expect(block, `${repository} credentials`).toContain("persist-credentials: false");
    }
  });
});

/** Deploy-bundle hygiene: transient probes must not ride along with the bundle. */
describe("Functions deploy bundle config", () => {
  const config = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), "..", "firebase.json"), "utf8"),
  ) as { functions: Array<{ ignore: string[] }> };
  const ignore = config.functions[0].ignore;

  it("ignores tmp/debug artifacts without dotfile blankets or negations", () => {
    for (const pattern of ["tmp-*", "tmp/**", "**/*.tmp", "Temp/", "firestore-debug.log"]) {
      expect(ignore, `${pattern} missing from functions.ignore`).toContain(pattern);
    }
    expect(ignore).not.toContain("**/.*");
    expect(ignore.some((pattern) => pattern.startsWith("!"))).toBe(false);
  });

  /**
   * Round-7 finding W1-R7-F11: `functions.ignore` keeps the dotenv file out of
   * the uploaded source bundle; the CLI reads it locally and injects the values.
   * Deleting these entries to "make the deploy see the env" would ship secrets.
   */
  it("keeps the dotenv ignore entries (env is CLI-injected, never uploaded)", () => {
    for (const pattern of [".env*", "**/.env*"]) {
      expect(ignore, `${pattern} was removed from functions.ignore`).toContain(pattern);
    }
    expect(config.functions[0]).toHaveProperty("//env-ignore");
  });
});
