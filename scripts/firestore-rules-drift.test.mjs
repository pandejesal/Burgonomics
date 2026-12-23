/**
 * Hermetic tests for scripts/firestore-rules-drift.mjs — the three-copy
 * firestore.rules drift guard.
 *
 *   node --test scripts/firestore-rules-drift.test.mjs
 *
 * Zero dependencies, zero network, zero installs: the comparator is pure and
 * the orchestrator takes an injected fetcher, so every case builds a throwaway
 * fixture under os.tmpdir(). The real rules files are never modified.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  MIRRORS,
  checkRulesDrift,
  compareRulesCopies,
  digestRules,
  formatReport,
  isMainEntry,
  normaliseLineEndings,
  rawRulesUrl,
  sha256Hex,
} from "./firestore-rules-drift.mjs";

const SCRIPT = fileURLToPath(new URL("./firestore-rules-drift.mjs", import.meta.url));
const RULES = [
  "rules_version = '2';",
  "service cloud.firestore {",
  "  match /databases/{database}/documents {",
  "    allow read: if false;",
  "  }",
  "}",
  "",
].join("\n");
const RULES_CHANGED = RULES.replace("if false", "if true");

function mirror(id, overrides = {}) {
  const definition = MIRRORS.find((candidate) => candidate.id === id);
  return { ...definition, source: `fixture://${id}`, text: RULES, ...overrides };
}

/** A throwaway monorepo root: canonical rules + the two sibling checkouts. */
function makeRoot({ canonical = RULES, customer = RULES, partner = RULES, omit = [] } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "rules-drift-"));
  writeFileSync(path.join(root, "firestore.rules"), canonical);
  const copies = [
    ["burgonomics-foundation-core", customer],
    ["burgonomics-partner", partner],
  ];
  for (const [dir, content] of copies) {
    if (omit.includes(dir)) continue;
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, "firestore.rules"), content);
  }
  return root;
}

// --- hashing and normalisation ---------------------------------------------

test("sha256Hex matches the published vectors", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("normaliseLineEndings folds CRLF and lone CR to LF and changes nothing else", () => {
  assert.equal(normaliseLineEndings("a\r\nb\rc\nd"), "a\nb\nc\nd");
  assert.equal(normaliseLineEndings("  allow read: if true;  \n"), "  allow read: if true;  \n");
});

test("digestRules reports byte and LF-normalised hashes separately", () => {
  const lf = digestRules(RULES);
  const crlf = digestRules(RULES.replace(/\n/g, "\r\n"));
  assert.equal(lf.rawSha256, lf.normalisedSha256);
  assert.notEqual(crlf.rawSha256, lf.rawSha256);
  assert.equal(crlf.normalisedSha256, lf.normalisedSha256);
});

// --- pure comparator --------------------------------------------------------

test("all copies identical: passes and reports three equal hashes", () => {
  const result = compareRulesCopies({
    canonical: { text: RULES, source: "canonical" },
    mirrors: [mirror("customer"), mirror("partner")],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.entries.length, 3);
  assert.deepEqual(
    result.entries.map((entry) => entry.status),
    ["baseline", "match", "match"],
  );
  const hashes = new Set(result.entries.map((entry) => entry.normalisedSha256));
  assert.equal(hashes.size, 1);
});

test("one mirror diverges: fails naming that mirror, its repository and both hashes", () => {
  const result = compareRulesCopies({
    canonical: { text: RULES, source: "canonical" },
    mirrors: [mirror("customer"), mirror("partner", { text: RULES_CHANGED })],
  });
  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 1);
  const [problem] = result.problems;
  assert.match(problem, /^DRIFT: partner mirror \(pandejesal\/Burgonomics-Partner\)/);
  assert.match(problem, new RegExp(digestRules(RULES).normalisedSha256));
  assert.match(problem, new RegExp(digestRules(RULES_CHANGED).normalisedSha256));
  assert.equal(result.entries[1].status, "match", "the untouched customer mirror stays green");
  assert.equal(result.entries[2].status, "diverged");
});

test("a missing or private mirror (fetch error) fails with the copy named", () => {
  const result = compareRulesCopies({
    canonical: { text: RULES, source: "canonical" },
    mirrors: [
      mirror("customer", { text: undefined, error: "HTTP 404 — file missing at that ref, or repo private" }),
      mirror("partner"),
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /cannot read customer mirror \(pandejesal\/Burgonomics-App\) at fixture:\/\/customer/);
  assert.match(result.problems[0], /HTTP 404/);
  assert.equal(result.entries[1].status, "unreadable");
});

test("an unchecked-out copy is a warning, never a silent pass", () => {
  const result = compareRulesCopies({
    canonical: { text: RULES, source: "canonical" },
    mirrors: [mirror("customer", { text: undefined, skipped: true }), mirror("partner")],
  });
  assert.equal(result.ok, true);
  assert.equal(result.entries[1].status, "skipped");
  assert.match(result.warnings.join("\n"), /customer mirror .* UNVERIFIED/);
});

test("CRLF vs LF is not a false positive, and the byte difference is still reported", () => {
  const result = compareRulesCopies({
    canonical: { text: RULES, source: "canonical" },
    mirrors: [mirror("customer"), mirror("partner", { text: RULES.replace(/\n/g, "\r\n") })],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.match(result.warnings.join("\n"), /partner mirror .* differs from canonical only by line endings/);
  assert.notEqual(result.entries[2].rawSha256, result.entries[0].rawSha256);
  assert.equal(result.entries[2].normalisedSha256, result.entries[0].normalisedSha256);
});

test("line-ending normalisation does not mask a real content change", () => {
  const result = compareRulesCopies({
    canonical: { text: RULES, source: "canonical" },
    mirrors: [mirror("customer"), mirror("partner", { text: RULES_CHANGED.replace(/\n/g, "\r\n") })],
  });
  assert.equal(result.ok, false);
  assert.match(result.problems[0], /partner mirror/);
});

// --- URL construction and orchestration ------------------------------------

test("rawRulesUrl targets the raw host and keeps slashed refs addressable", () => {
  assert.equal(
    rawRulesUrl("pandejesal/Burgonomics-App", "main"),
    "https://raw.githubusercontent.com/pandejesal/Burgonomics-App/main/firestore.rules",
  );
  assert.equal(
    rawRulesUrl("pandejesal/Burgonomics-Partner", "release/1.2"),
    "https://raw.githubusercontent.com/pandejesal/Burgonomics-Partner/release/1.2/firestore.rules",
  );
});

test("checkRulesDrift fetches both mirrors at the requested ref and passes when identical", async () => {
  const root = makeRoot();
  const calls = [];
  const result = await checkRulesDrift({
    root,
    ref: "release/1.2",
    fetchText: async (url) => {
      calls.push(url);
      return RULES;
    },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    "https://raw.githubusercontent.com/pandejesal/Burgonomics-App/release/1.2/firestore.rules",
    "https://raw.githubusercontent.com/pandejesal/Burgonomics-Partner/release/1.2/firestore.rules",
  ]);
});

test("checkRulesDrift turns a fetch rejection into a named problem instead of throwing", async () => {
  const root = makeRoot();
  const result = await checkRulesDrift({
    root,
    fetchText: async (url) => {
      if (url.includes("Burgonomics-Partner")) throw new Error("HTTP 500 Internal Server Error");
      return RULES;
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /partner mirror/);
  assert.match(result.problems[0], /HTTP 500/);
});

test("checkRulesDrift fails closed when the canonical file is absent", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "rules-drift-empty-"));
  await assert.rejects(() => checkRulesDrift({ root, fetchText: async () => RULES }), /canonical rules file missing/);
});

test("formatReport prints every hash upper-case and the failing copy", () => {
  const report = formatReport({
    ok: false,
    entries: [
      { id: "canonical", source: "canonical", status: "baseline", ...digestRules(RULES) },
      { id: "customer", source: "fixture://customer", status: "match", ...digestRules(RULES) },
      { id: "partner", source: "fixture://partner", status: "diverged", ...digestRules(RULES_CHANGED) },
    ],
    problems: ["DRIFT: partner mirror (pandejesal/Burgonomics-Partner) ..."],
    warnings: [],
  });
  assert.match(report, new RegExp(digestRules(RULES).rawSha256.toUpperCase()));
  assert.match(report, /partner\s+[0-9A-F]{64}\s+DIVERGED/);
  assert.match(report, /FIX: copy the canonical firestore\.rules into burgonomics-partner\/firestore\.rules/);
  assert.match(report, /RESULT: FAIL/);
});

// --- CLI -------------------------------------------------------------------

test("CLI: --help exits 0, unknown flags and valueless --ref exit 2", () => {
  const help = spawnSync(process.execPath, [SCRIPT, "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout.toString(), /usage: node scripts\/firestore-rules-drift\.mjs/);

  const unknown = spawnSync(process.execPath, [SCRIPT, "--bogus"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr.toString(), /unknown argument: --bogus/);

  const valueless = spawnSync(process.execPath, [SCRIPT, "--ref"]);
  assert.equal(valueless.status, 2);
  assert.match(valueless.stderr.toString(), /--ref needs a value/);
});

test("CLI --local-only: three matching checkouts exit 0 and print the shared hash", () => {
  const root = makeRoot();
  const run = spawnSync(process.execPath, [SCRIPT, "--local-only", "--root", root]);

  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const stdout = run.stdout.toString();
  assert.match(stdout, /RESULT: PASS/);
  assert.equal(stdout.split(digestRules(RULES).rawSha256.toUpperCase()).length - 1, 3, "one hash per copy");
});

test("CLI --local-only: a stale mirror exits 1 and names it", () => {
  const root = makeRoot({ partner: RULES_CHANGED });
  const run = spawnSync(process.execPath, [SCRIPT, "--local-only", "--root", root]);

  assert.equal(run.status, 1, `stdout: ${run.stdout}`);
  const stdout = run.stdout.toString();
  assert.match(stdout, /partner\s+[0-9A-F]{64}\s+DIVERGED/);
  assert.match(stdout, /PROBLEM: DRIFT: partner mirror \(pandejesal\/Burgonomics-Partner\)/);
  assert.match(stdout, /RESULT: FAIL/);
  assert.equal(readFileSync(path.join(root, "burgonomics-partner", "firestore.rules"), "utf8"), RULES_CHANGED);
});

test("CLI --local-only: an absent checkout exits 0 with an explicit UNVERIFIED warning", () => {
  const root = makeRoot({ omit: ["burgonomics-partner"] });
  const run = spawnSync(process.execPath, [SCRIPT, "--local-only", "--root", root]);

  assert.equal(run.status, 0, `stderr: ${run.stderr}`);
  const stdout = run.stdout.toString();
  assert.match(stdout, /local-only mode: copies without a sibling checkout were NOT compared/);
  assert.match(stdout, /partner mirror .* UNVERIFIED/);
  // Not "PASS": a skipped mirror was never read, so the run is INCOMPLETE.
  assert.match(stdout, /RESULT: INCOMPLETE - compared copies match, but 1 mirror\(s\) were NOT checked/);
  assert.doesNotMatch(stdout, /RESULT: PASS/);
});

test("CLI: a missing canonical file exits 2 with a fail-closed message", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "rules-drift-empty-"));
  const run = spawnSync(process.execPath, [SCRIPT, "--local-only", "--root", root]);

  assert.equal(run.status, 2);
  assert.match(run.stderr.toString(), /canonical rules file missing/);
});

test("clear-text: the entry guard is case-insensitive (Windows file system)", () => {
  // On a case-insensitive file system `node scripts\FIRESTORE-RULES-DRIFT.MJS`
  // executes the file; a case-sensitive endsWith guard would print nothing and
  // exit 0, so the operator believes the drift check ran and passed.
  assert.equal(isMainEntry("C:/repo/scripts/firestore-rules-drift.mjs"), true);
  assert.equal(isMainEntry("C:\\repo\\scripts\\FIRESTORE-RULES-DRIFT.MJS"), true);
  assert.equal(isMainEntry("/repo/scripts/other.mjs"), false);
  assert.equal(isMainEntry(undefined), false);
});
