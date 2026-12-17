#!/usr/bin/env node
/**
 * Strict validator for .github/customer-emulator-harness.json (DEC-09).
 *
 * The root rules gate must test the PR's firestore.rules against an IMMUTABLE
 * pinned customer-harness commit. The manifest therefore holds exactly:
 *   { "repo": "<owner>/<name>", "commit": "<40 lowercase hex chars>" }
 * Moving refs (branches, tags, short SHAs, HEAD) are forbidden; anything else
 * (missing file, invalid JSON, wrong keys) fails CLOSED with the
 * NEEDS_FINAL_HARNESS_SHA guidance — the parent/coordinator must publish the
 * real final published customer SHA before root rules PRs can pass.
 *
 * W6-R7-F2 — two additional fail-closed guarantees:
 *   1. CANONICAL REPO. A PR-supplied manifest used to be able to point the
 *      gate at ANY public repository/commit and execute that repository's
 *      tests/emulator/run-lane.mjs on the runner. `repo` must now equal the
 *      canonical harness repo below. `--allow-repo <owner/name>` (repeatable)
 *      replaces the allowlist for an explicitly approved fork/mirror.
 *   2. NO PIN SMUGGLING IN A PR. For pull requests the workflow passes
 *      `--base-ref <base sha>`: the working-tree manifest must be byte-
 *      equivalent (canonical JSON) to the copy at the base ref. A pin bump is
 *      a reviewed coordinator change on the base branch, never part of a rules
 *      PR. `--base-ref` is absent for workflow_dispatch, where there is no PR
 *      to compare against; the canonical-repo check always runs.
 *
 * On success it prints `repo=…` / `commit=…` lines for GitHub Actions'
 * `>> "$GITHUB_OUTPUT"` capture. Exit codes: 0 valid, 2 fail-closed.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const NEEDS_FINAL_HARNESS_SHA =
  "NEEDS_FINAL_HARNESS_SHA: a final, immutable customer-harness commit SHA has not been " +
  "published yet. The coordinator must write the real 40-hex commit into " +
  ".github/customer-emulator-harness.json (repo + commit) before root rules PRs may pass " +
  "this gate. No moving ref, sibling checkout, or baseline/SHA-less fallback is permitted.";

/** The ONLY repository this gate may check out and execute a lane from. */
export const CANONICAL_HARNESS_REPO = "pandejesal/Burgonomics-App";
export const CANONICAL_HARNESS_REPOS = [CANONICAL_HARNESS_REPO];

/** Manifest path inside the root repository (also the git-show object path). */
export const MANIFEST_REL_PATH = ".github/customer-emulator-harness.json";

const HEX40 = /^[0-9a-f]{40}$/;
const OWNER_REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** Typical moving refs: branches, tags, HEAD, or a SHORT sha (7..39 hex). */
const MOVING_REF_PATTERNS = [/^(?:main|master|latest)$/i, /^refs\//i, /^head$/i, /^v?\d+(?:\.\d+)*$/, /^[0-9a-f]{7,39}$/];

/**
 * @param {unknown} parsed
 * @param {{ allowedRepos?: string[] }} [options] — defaults to the canonical
 *   harness repo; `--allow-repo` replaces it explicitly.
 */
export function validateHarnessPin(parsed, { allowedRepos = CANONICAL_HARNESS_REPOS } = {}) {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "manifest must be a JSON object with exactly the keys {commit, repo}" };
  }
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 2 || keys[0] !== "commit" || keys[1] !== "repo") {
    return { ok: false, reason: `manifest keys must be exactly ["commit","repo"] (sorted), got: [${keys.join(", ")}]` };
  }
  const repo = parsed.repo;
  const commit = parsed.commit;
  if (typeof repo !== "string" || !OWNER_REPO.test(repo)) {
    return { ok: false, reason: `manifest.repo must be a strict 'owner/name' pair, got: ${JSON.stringify(repo)}` };
  }
  const allowlist = Array.isArray(allowedRepos) && allowedRepos.length > 0 ? allowedRepos : CANONICAL_HARNESS_REPOS;
  if (!allowlist.includes(repo)) {
    return {
      ok: false,
      reason:
        `manifest.repo "${repo}" is not an allowed customer-harness repository ` +
        `(allowed: ${allowlist.join(", ")}). A PR may not point this gate at an arbitrary ` +
        "repository: its tests/emulator/run-lane.mjs would execute here. Use --allow-repo only " +
        "for an explicitly approved fork/mirror.",
    };
  }
  if (typeof commit !== "string") {
    return { ok: false, reason: "manifest.commit must be a string holding 40 lowercase hex chars" };
  }
  for (const pattern of MOVING_REF_PATTERNS) {
    if (pattern.test(commit)) {
      return {
        ok: false,
        reason: `manifest.commit "${commit}" looks like a moving ref (branch/tag/short sha); only an immutable 40-hex commit SHA is accepted`,
      };
    }
  }
  if (!HEX40.test(commit)) {
    return { ok: false, reason: `manifest.commit must be exactly 40 lowercase hex chars, got length ${commit.length}` };
  }
  return { ok: true, repo, commit };
}

export function validateHarnessPinText(jsonText, options) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    return { ok: false, reason: `manifest is not valid JSON: ${err.message}` };
  }
  return validateHarnessPin(parsed, options);
}

/** Canonical JSON for comparison: key order and whitespace are not a change. */
function canonicalManifest(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const sorted = {};
    for (const key of Object.keys(parsed).sort()) sorted[key] = parsed[key];
    return JSON.stringify(sorted);
  } catch {
    return null;
  }
}

/** `git show <ref>:<path>`; null when the object does not exist at that ref. */
function defaultGitShow(refAndPath, cwd) {
  const run = spawnSync("git", ["show", refAndPath], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  if (run.status !== 0 || typeof run.stdout !== "string") return null;
  return run.stdout;
}

/**
 * PR-only guard: the manifest must not differ from the base ref's copy.
 *
 * @param {{
 *   manifestText: string,
 *   baseRef: string,
 *   manifestPath?: string,
 *   cwd?: string,
 *   gitShow?: (refAndPath: string, cwd?: string) => string | null,
 * }} input
 * @returns {string[]} problems (empty means the manifest is unchanged)
 */
export function manifestDriftProblems({
  manifestText,
  baseRef,
  manifestPath = MANIFEST_REL_PATH,
  cwd = process.cwd(),
  gitShow = defaultGitShow,
}) {
  if (!baseRef) return [];
  const problems = [];
  let baseText = null;
  try {
    baseText = gitShow(`${baseRef}:${manifestPath}`, cwd);
  } catch {
    baseText = null;
  }
  if (baseText === null || baseText === undefined) {
    problems.push(
      `base ref ${baseRef} has no readable ${manifestPath}; a pull request may not introduce ` +
        "or delete the harness pin — publish it on the base branch first",
    );
    return problems;
  }
  const workingCanonical = canonicalManifest(manifestText);
  const baseCanonical = canonicalManifest(baseText);
  if (workingCanonical === null) {
    problems.push(`working-tree ${manifestPath} is not a JSON object; cannot prove it matches the base ref`);
    return problems;
  }
  if (baseCanonical === null) {
    problems.push(`base ref ${baseRef}'s ${manifestPath} is not a JSON object; refusing to compare`);
    return problems;
  }
  if (workingCanonical !== baseCanonical) {
    problems.push(
      `the pull request changes ${manifestPath} relative to ${baseRef} ` +
        `(base ${baseCanonical} vs PR ${workingCanonical}). The pinned customer harness is ` +
        "immutable inside a rules PR: land a pin bump as its own reviewed change on the base " +
        "branch, then rebase this PR.",
    );
  }
  return problems;
}

function parseArgs(argv) {
  const options = { file: null, allowedRepos: [], baseRef: null };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--allow-repo") {
      const value = argv[index + 1];
      if (!value) return { error: "--allow-repo requires an owner/name value" };
      options.allowedRepos.push(value);
      index += 1;
    } else if (arg.startsWith("--allow-repo=")) {
      options.allowedRepos.push(arg.slice("--allow-repo=".length));
    } else if (arg === "--base-ref") {
      const value = argv[index + 1];
      if (!value) return { error: "--base-ref requires a git ref/SHA value" };
      options.baseRef = value;
      index += 1;
    } else if (arg.startsWith("--base-ref=")) {
      options.baseRef = arg.slice("--base-ref=".length);
    } else if (arg.startsWith("--")) {
      return { error: `unknown flag: ${arg}` };
    } else if (options.file === null) {
      options.file = arg;
    } else {
      return { error: `unexpected extra argument: ${arg}` };
    }
  }
  return options;
}

export function main(argv) {
  const options = parseArgs(argv);
  if (options.error) {
    process.stderr.write(`usage: validate-customer-harness-pin.mjs [--allow-repo <owner/name>]... [--base-ref <ref>] <manifest-path>\n${options.error}\n`);
    return 2;
  }
  const { file, allowedRepos, baseRef } = options;
  if (!file) {
    process.stderr.write("usage: validate-customer-harness-pin.mjs [--allow-repo <owner/name>]... [--base-ref <ref>] <manifest-path>\n");
    return 2;
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    process.stderr.write(`FAIL (fail-closed): manifest not found at ${file}\n${NEEDS_FINAL_HARNESS_SHA}\n`);
    return 2;
  }
  const validateOptions = allowedRepos.length > 0 ? { allowedRepos } : {};
  const result = validateHarnessPinText(text, validateOptions);
  if (!result.ok) {
    process.stderr.write(`FAIL (fail-closed): ${result.reason}\npath: ${file}\n${NEEDS_FINAL_HARNESS_SHA}\n`);
    return 2;
  }
  const driftProblems = manifestDriftProblems({ manifestText: text, baseRef });
  if (driftProblems.length > 0) {
    process.stderr.write(
      `FAIL (fail-closed): ${driftProblems.join("\n")}\npath: ${file}\n` +
        "The pinned customer harness may only change through its own reviewed base-branch change.\n",
    );
    return 2;
  }
  process.stdout.write(`repo=${result.repo}\ncommit=${result.commit}\n`);
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("validate-customer-harness-pin.mjs")) {
  process.exit(main(process.argv));
}
