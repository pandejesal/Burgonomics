/**
 * Pure/static tests for .github/workflows/scripts/validate-customer-harness-pin.mjs
 * (DEC-09 root rules × customer-harness gate).
 *
 * Run: node --test .github/workflows/scripts/test/validate-customer-harness-pin.test.mjs
 * No installs, no network, no emulator.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateHarnessPin, validateHarnessPinText, manifestDriftProblems, main, CANONICAL_HARNESS_REPO } from "../validate-customer-harness-pin.mjs";

const SCRIPT = fileURLToPath(new URL("../validate-customer-harness-pin.mjs", import.meta.url));
const VALID = { repo: "pandejesal/Burgonomics-App", commit: "a".repeat(40) };

test("valid pin is accepted and echoed", () => {
  const result = validateHarnessPin({ repo: VALID.repo, commit: VALID.commit });
  assert.deepEqual(result, { ok: true, repo: VALID.repo, commit: VALID.commit });
  assert.equal(CANONICAL_HARNESS_REPO, "pandejesal/Burgonomics-App");
});

/**
 * W6-R7-F2: before the fix any public owner/name was accepted, so a PR could
 * make the gate clone an arbitrary repository and execute its run-lane.mjs.
 */
test("a well-formed non-canonical repo is rejected (arbitrary lane execution)", () => {
  for (const repo of ["attacker/evil-lane", "pandejesal/Burgonomics-App-Fork", "someone/Burgonomics-App"]) {
    const result = validateHarnessPin({ repo, commit: VALID.commit });
    assert.equal(result.ok, false, `repo ${repo} must be refused`);
    assert.match(result.reason, /not an allowed customer-harness repository/);
  }
  // An explicitly approved fork is allowed only through --allow-repo.
  const overridden = validateHarnessPin(
    { repo: "approved/mirror", commit: VALID.commit },
    { allowedRepos: ["approved/mirror"] },
  );
  assert.equal(overridden.ok, true);
  assert.equal(validateHarnessPinText(JSON.stringify({ repo: "approved/mirror", commit: VALID.commit })).ok, false);
  assert.equal(
    validateHarnessPinText(JSON.stringify({ repo: "approved/mirror", commit: VALID.commit }), {
      allowedRepos: ["approved/mirror"],
    }).ok,
    true,
  );
});

test("manifest drift against the base ref is refused (canonical JSON comparison)", () => {
  const baseText = JSON.stringify(VALID);
  const show = (text) => () => text;

  assert.deepEqual(
    manifestDriftProblems({ manifestText: baseText, baseRef: "base-sha", gitShow: show(baseText) }),
    [],
    "an unchanged manifest must pass",
  );
  // Reformatting/key order is not a pin change.
  assert.deepEqual(
    manifestDriftProblems({
      manifestText: `{ "commit": "${VALID.commit}", "repo": "${VALID.repo}" }\n`,
      baseRef: "base-sha",
      gitShow: show(baseText),
    }),
    [],
  );

  const changedCommit = JSON.stringify({ ...VALID, commit: "b".repeat(40) });
  const changed = manifestDriftProblems({ manifestText: changedCommit, baseRef: "base-sha", gitShow: show(baseText) });
  assert.equal(changed.length, 1);
  assert.match(changed[0], /changes \.github\/customer-emulator-harness\.json relative to base-sha/);

  const changedRepo = JSON.stringify({ ...VALID, repo: "attacker/evil-lane" });
  assert.equal(
    manifestDriftProblems({ manifestText: changedRepo, baseRef: "base-sha", gitShow: show(baseText) }).length,
    1,
  );

  // No base copy at all (manifest introduced by the PR) also fails closed.
  const missing = manifestDriftProblems({ manifestText: baseText, baseRef: "base-sha", gitShow: show(null) });
  assert.equal(missing.length, 1);
  assert.match(missing[0], /has no readable/);

  // Non-PR runs pass no base ref and skip the comparison.
  assert.deepEqual(manifestDriftProblems({ manifestText: changedCommit, baseRef: "" }), []);
});

test("invalid JSON text fails closed", () => {
  const result = validateHarnessPinText("{repo: broken");
  assert.equal(result.ok, false);
  assert.match(result.reason, /not valid JSON/);
});

test("missing/extra keys fail closed (exactly {commit, repo})", () => {
  assert.equal(validateHarnessPin({ commit: VALID.commit }).ok, false);
  assert.equal(validateHarnessPin({ repo: VALID.repo }).ok, false);
  assert.equal(validateHarnessPin({ repo: VALID.repo, commit: VALID.commit, pin: "extra" }).ok, false);
});

test("non-object manifests fail closed", () => {
  for (const bad of [null, "x", 17, [VALID]]) assert.equal(validateHarnessPin(bad).ok, false);
});

test("commit rejects moving refs: branches, tags, HEAD, short shas", () => {
  for (const commit of ["main", "master", "latest", "HEAD", "v1.2.3", "1.2.3", "refs/heads/main", "refs/tags/v1", "a".repeat(39), "a".repeat(7)]) {
    assert.equal(validateHarnessPin({ repo: VALID.repo, commit }).ok, false, commit);
  }
});

test("commit rejects uppercase/41-char/non-hex, accepts exactly 40 lowercase hex", () => {
  assert.equal(validateHarnessPin({ repo: VALID.repo, commit: "A".repeat(40) }).ok, false);
  assert.equal(validateHarnessPin({ repo: VALID.repo, commit: "a".repeat(41) }).ok, false);
  assert.equal(validateHarnessPin({ repo: VALID.repo, commit: "g".repeat(40) }).ok, false);
  assert.equal(validateHarnessPin({ repo: VALID.repo, commit: null }).ok, false);
  assert.equal(validateHarnessPin({ repo: VALID.repo, commit: "0123456789abcdef0123456789abcdef01234567" }).ok, true);
});

test("repo rejects malformed owner/name pairs", () => {
  for (const repo of ["pandejesal", "Burgonomics-App", "a b/c", "c/", "/d", "", "owner//name"]) {
    assert.equal(validateHarnessPin({ repo, commit: VALID.commit }).ok, false, `"${repo}" must be rejected`);
  }
  assert.equal(validateHarnessPin({ repo: "pandejesal/Burgonomics-App", commit: VALID.commit }).ok, true);
});

test("CLI: missing manifest file exits 2 with NEEDS_FINAL_HARNESS_SHA guidance", () => {
  const run = spawnSync(process.execPath, [SCRIPT, path.join(os.tmpdir(), "definitely-missing-pin.json")], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /NEEDS_FINAL_HARNESS_SHA/);
  assert.match(run.stderr, /not found/);
});

test("CLI: invalid pin exits 2; valid pin exits 0 with GITHUB_OUTPUT lines", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harness-pin-"));
  const invalidPath = path.join(dir, "invalid.json");
  writeFileSync(invalidPath, JSON.stringify({ repo: "pandejesal/Burgonomics-App", commit: "main" }));
  const invalidRun = spawnSync(process.execPath, [SCRIPT, invalidPath], { encoding: "utf8" });
  assert.equal(invalidRun.status, 2);
  assert.match(invalidRun.stderr, /moving ref/);

  const validPath = path.join(dir, "valid.json");
  writeFileSync(validPath, JSON.stringify(VALID));
  const validRun = spawnSync(process.execPath, [SCRIPT, validPath], { encoding: "utf8" });
  assert.equal(validRun.status, 0);
  assert.match(validRun.stdout, /^repo=pandejesal\/Burgonomics-App\ncommit=[0-9a-f]{40}\n$/);
});

test("CLI without arguments prints usage and exits 2", () => {
  const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /usage:/);
});

test("CLI: the canonical allowlist refuses an arbitrary repo; --allow-repo opts in", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "harness-fork-"));
  const manifest = path.join(dir, "fork.json");
  writeFileSync(manifest, JSON.stringify({ repo: "approved/mirror", commit: "b".repeat(40) }));

  const refused = spawnSync(process.execPath, [SCRIPT, manifest], { encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /not an allowed customer-harness repository/);

  const allowed = spawnSync(process.execPath, [SCRIPT, "--allow-repo", "approved/mirror", manifest], {
    encoding: "utf8",
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stdout, /^repo=approved\/mirror\ncommit=b{40}\n$/);
});

test("CLI: --base-ref refuses a pull request that changes the pinned manifest", (t) => {
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (git.status !== 0) {
    t.skip("git is not available");
    return;
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "harness-base-"));
  const repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, ".github"), { recursive: true });
  const manifest = path.join(repo, ".github", "customer-emulator-harness.json");
  const committed = JSON.stringify(VALID);
  writeFileSync(manifest, committed);
  const gitAt = (args) =>
    spawnSync(
      "git",
      ["-c", "user.email=gate@example.test", "-c", "user.name=gate", "-c", "commit.gpgsign=false", ...args],
      { cwd: repo, encoding: "utf8" },
    );
  assert.equal(gitAt(["init", "-q"]).status, 0);
  assert.equal(gitAt(["add", ".github/customer-emulator-harness.json"]).status, 0);
  assert.equal(gitAt(["commit", "-q", "-m", "pin"]).status, 0);

  const unchanged = spawnSync(process.execPath, [SCRIPT, "--base-ref", "HEAD", manifest], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /^repo=/);

  writeFileSync(manifest, JSON.stringify({ ...VALID, commit: "c".repeat(40) }));
  const drifted = spawnSync(process.execPath, [SCRIPT, "--base-ref", "HEAD", manifest], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(drifted.status, 2);
  assert.match(drifted.stderr, /changes \.github\/customer-emulator-harness\.json/);
  assert.equal(drifted.stdout, "", "a refused pin must not reach $GITHUB_OUTPUT");
});

test("main() is importable and returns the same contract (pure CLI parity)", () => {
  assert.equal(main(["node", "script", path.join(os.tmpdir(), "no-such-file.json")]), 2);
});
