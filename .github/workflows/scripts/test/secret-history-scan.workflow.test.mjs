/**
 * Static contract test for .github/workflows/secret-history-scan.yml and
 * .gitleaks.toml.
 *
 * The root repository had no active secret-scanning lane: the only gitleaks
 * job lived in functions/.github/workflows/ci.yml, which GitHub never executes.
 * This suite pins the replacement lane so a later edit cannot quietly weaken
 * it: weekly + manual triggers, a full-history checkout, least privilege, no
 * persisted credentials, SHA-pinned actions, and a numeric gitleaks pin that
 * supports |targetRules| allowlists under [extend] useDefault = true
 * (>= 8.29.0; 8.28.0 drops them). It also pins the config shape: the default
 * ruleset is extended, never replaced, and every allowlist is scoped with
 * |targetRules| so it cannot silence every rule for a path.
 *
 * Run: node --test .github/workflows/scripts/test/secret-history-scan.workflow.test.mjs
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..", "..");
const WORKFLOW_REL = ".github/workflows/secret-history-scan.yml";
/** LF-normalized: CI checks out LF, Windows dev checkouts use CRLF. */
const WORKFLOW = readFileSync(path.join(REPO_ROOT, WORKFLOW_REL), "utf8").replace(/\r\n?/g, "\n");
const CONFIG_REL = ".gitleaks.toml";
const CONFIG = readFileSync(path.join(REPO_ROOT, CONFIG_REL), "utf8").replace(/\r\n?/g, "\n");

/** Same pins as the rest of the root workflows (and burgonomics-partner). */
const CHECKOUT_SHA = "11d5960a326750d5838078e36cf38b85af677262"; // actions/checkout v4
const GITLEAKS_ACTION_SHA = "e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e"; // gitleaks/gitleaks-action v3
/** 8.25 adds |targetRules|; 8.28.0 drops targetRules allowlists under [extend]. */
const GITLEAKS_MIN_VERSION = [8, 29, 0];

function stripComments(text) {
  return text
    .split("\n")
    .filter((line) => line.trimStart()[0] !== "#")
    .join("\n");
}

const CODE = stripComments(WORKFLOW);

/** Problems with the GITLEAKS_VERSION pin of every gitleaks-action step (empty = clean). */
function gitleaksVersionProblems(text, minimum) {
  const problems = [];
  const steps = stripComments(text).split(/\n(?=\s*- (?:name|uses):)/);
  let stepsSeen = 0;
  for (const step of steps) {
    if (!/uses:\s*gitleaks\/gitleaks-action@/.test(step)) continue;
    stepsSeen += 1;
    const raw = /GITLEAKS_VERSION:\s*"?([^"\s]+)"?/.exec(step)?.[1] ?? "";
    if (!/^\d+\.\d+\.\d+$/.test(raw)) {
      problems.push(`GITLEAKS_VERSION is ${raw ? `"${raw}"` : "missing"} (need numeric X.Y.Z)`);
      continue;
    }
    const version = raw.split(".").map(Number);
    for (let i = 0; i < minimum.length; i += 1) {
      if (version[i] !== minimum[i]) {
        if (version[i] < minimum[i]) problems.push(`GITLEAKS_VERSION ${raw} < ${minimum.join(".")} cannot honor the targetRules allowlists`);
        break;
      }
    }
  }
  if (stepsSeen === 0) problems.push("no gitleaks/gitleaks-action step found");
  return problems;
}

test("triggers: weekly schedule + manual dispatch only", () => {
  assert.match(CODE, /^on:\n/m);
  assert.match(CODE, /  schedule:\n    - cron: '17 4 \* \* 1'/m);
  assert.match(CODE, /  workflow_dispatch:\n/m);
  // A push/PR trigger would make this lane a second, redundant event-range scan.
  assert.doesNotMatch(CODE, /^  (?:push|pull_request)(?:_target)?:/m);
});

test("least privilege: contents read, no write scope, no pull_request_target", () => {
  assert.match(CODE, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(CODE, /permissions:[\s\S]*?: write/m);
  assert.doesNotMatch(CODE, /pull_request_target/i);
});

test("full-history checkout with no persisted credentials", () => {
  const checkout = /- uses: actions\/checkout@([0-9a-f]{40})[^\n]*\n(?:[^\n]*\n)*?          fetch-depth: 0\n/.exec(CODE);
  assert.ok(checkout, "checkout must request fetch-depth: 0 (a shallow clone has nothing to scan)");
  assert.equal(checkout[1], CHECKOUT_SHA, "checkout must keep the gh-verified v4 commit pin");
  assert.match(CODE, /persist-credentials: false/);
});

test("gitleaks-action is SHA-pinned", () => {
  const pin = /uses:\s*gitleaks\/gitleaks-action@([0-9a-f]{40})/.exec(CODE);
  assert.ok(pin, "gitleaks action pin missing");
  assert.equal(pin[1], GITLEAKS_ACTION_SHA);
  assert.doesNotMatch(CODE, /uses:\s*gitleaks\/gitleaks-action@v\d+/);
});

test("gitleaks version is numeric and >= 8.29 (targetRules under extend)", () => {
  assert.deepEqual(gitleaksVersionProblems(WORKFLOW, GITLEAKS_MIN_VERSION), []);
  const raw = /GITLEAKS_VERSION:\s*"([^"]+)"/.exec(CODE)?.[1];
  assert.ok(raw, "GITLEAKS_VERSION must be pinned");
  assert.match(CONFIG, new RegExp(raw.replaceAll(".", "\\.")), ".gitleaks.toml must name the pinned effective version");
});

test("the version guard rejects missing, non-numeric, old and 8.28 pins", () => {
  const fixture = (raw) =>
    `      - uses: gitleaks/gitleaks-action@${GITLEAKS_ACTION_SHA}\n        env:\n${raw === undefined ? "" : `          GITLEAKS_VERSION: "${raw}"\n`}`;
  assert.ok(gitleaksVersionProblems(fixture(undefined), GITLEAKS_MIN_VERSION).length > 0, "a missing pin must fail");
  assert.ok(gitleaksVersionProblems(fixture("8.24.3"), GITLEAKS_MIN_VERSION).length > 0, "the action default must fail");
  assert.ok(gitleaksVersionProblems(fixture("8.25"), GITLEAKS_MIN_VERSION).length > 0, "a non-X.Y.Z pin must fail");
  assert.ok(gitleaksVersionProblems(fixture("8.28.0"), GITLEAKS_MIN_VERSION).length > 0, "8.28.0 drops targetRules under extend and must fail");
  assert.deepEqual(gitleaksVersionProblems(fixture("8.30.1"), GITLEAKS_MIN_VERSION), []);
});

test("no repository secret is referenced beyond the built-in GITHUB_TOKEN", () => {
  const referenced = [...CODE.matchAll(/secrets\.([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(referenced)], ["GITHUB_TOKEN"]);
  // No credential material is written to the workspace or the runner.
  assert.doesNotMatch(CODE, /(?:echo|printf|tee|Set-Content|Out-File)[^\n]*(?:secret|token|key)/i);
});

test(".gitleaks.toml extends the default ruleset instead of replacing it", () => {
  assert.match(CONFIG, /^\[extend\]$/m);
  assert.match(CONFIG, /^useDefault = true$/m);
  assert.doesNotMatch(CONFIG, /^useDefault = false$/m);
  assert.doesNotMatch(CONFIG, /^\s*disabledRules\s*=/m, "disabling a default rule would hide whole finding classes");
});

test("every allowlist is scoped with targetRules + description and no path is broad", () => {
  const blocks = CONFIG.split(/^\[\[allowlists\]\]$/m).slice(1);
  assert.ok(blocks.length > 0, "expected [[allowlists]] entries");
  for (const block of blocks) {
    assert.match(block, /^\s*targetRules = \[[^\]]+\]$/m, "a global allowlist would silence every rule for its paths");
    assert.match(block, /^\s*description = "[^"]+"$/m);
    for (const pathEntry of block.matchAll(/^\s*'''([^']+)''',$/gm)) {
      const pattern = pathEntry[1];
      assert.ok(pattern !== "" && !/^(?:\.\*|\.\*\$$|\^?\.\*)$/.test(pattern), `path allowlist ${pattern} is broad enough to hide real secrets`);
      assert.match(pattern, /\$$/, `path allowlist ${pattern} must be anchored to an exact path`);
    }
    // The legacy unscoped [allowlist] table is not used.
    assert.doesNotMatch(block, /^\s*\[allowlist\]$/m);
  }
  assert.doesNotMatch(CONFIG, /^\[allowlist\]$/m, "the legacy unscoped [allowlist] table hides every rule");
});
