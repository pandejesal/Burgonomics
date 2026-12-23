#!/usr/bin/env node
/**
 * Firestore rules three-copy drift guard.
 *
 * `firestore.rules` is canonical in THIS repository and is mirrored
 * byte-identically into two separate repositories, both gitignored here:
 *
 *   canonical  <monorepo>/firestore.rules
 *   customer   pandejesal/Burgonomics-App       firestore.rules
 *   partner    pandejesal/Burgonomics-Partner   firestore.rules
 *
 * Twice the canonical file changed and a mirror went stale. Once only a
 * customer-side CI hash test caught it; the partner repo has no rules CI at all.
 * Nothing compared the three copies. This script does, and exits non-zero
 * naming the copy that diverged.
 *
 * Comparison is SHA-256 over the file content with line endings normalised to
 * LF (CRLF and lone CR are folded to LF before hashing). Every other byte
 * difference still fails: the normalisation exists only so a CRLF checkout is
 * not reported as drift, because Firestore rules treat line endings as
 * insignificant. If a mirror matches after normalisation but not byte-for-byte,
 * the guard PASSES and prints a warning naming that copy, so the byte
 * difference is never hidden.
 *
 * Usage:
 *   node scripts/firestore-rules-drift.mjs
 *   node scripts/firestore-rules-drift.mjs --ref release/1.2
 *   node scripts/firestore-rules-drift.mjs --local-only
 *   node scripts/firestore-rules-drift.mjs --root C:\path\to\monorepo
 *
 *   RULES_REF          overrides the mirrored repositories' ref (default: main)
 *   RULES_SYNC_TOKEN   optional PAT with contents:read on both app repositories;
 *                      only needed if either repository becomes private.
 *
 * Exit codes: 0 every copy matches, 1 drift or unreadable copy, 2 usage/config.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RULES_PATH = "firestore.rules";
export const DEFAULT_REF = "main";
export const RAW_HOST = "https://raw.githubusercontent.com";

/** The mirrored copies. `checkoutDir` is where `--local-only` looks for them. */
export const MIRRORS = [
  { id: "customer", repository: "pandejesal/Burgonomics-App", checkoutDir: "burgonomics-foundation-core" },
  { id: "partner", repository: "pandejesal/Burgonomics-Partner", checkoutDir: "burgonomics-partner" },
];

const USAGE =
  "usage: node scripts/firestore-rules-drift.mjs [--ref <ref>] [--local-only] [--root <dir>]\n" +
  "  --ref <ref>   ref to fetch from the mirrored repositories (default: RULES_REF or 'main')\n" +
  "  --local-only  compare against sibling checkouts instead of the network; copies that are\n" +
  "                not checked out are reported as unverified, not as a pass for that copy\n" +
  "  --root <dir>  monorepo root holding firestore.rules (default: this repository)";

/** CRLF and lone CR both become LF. Nothing else is touched. */
export function normaliseLineEndings(text) {
  return text.replace(/\r\n?/g, "\n");
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Both hashes for one rules copy: the literal bytes and the LF-normalised
 * content. The normalised hash is what decides match/diverged.
 */
export function digestRules(text) {
  if (typeof text !== "string") {
    throw new TypeError(`digestRules expects text, received ${typeof text}`);
  }
  return {
    rawSha256: sha256Hex(Buffer.from(text, "utf8")),
    normalisedSha256: sha256Hex(Buffer.from(normaliseLineEndings(text), "utf8")),
  };
}

export function rawRulesUrl(repository, ref, filePath = RULES_PATH) {
  if (!repository || !ref) {
    throw new Error("rawRulesUrl needs a repository and a ref");
  }
  // A ref may contain slashes (`release/1.2`); encode each segment, keep the
  // separators GitHub's raw host expects.
  const encodedRef = ref.split("/").map(encodeURIComponent).join("/");
  return `${RAW_HOST}/${repository}/${encodedRef}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Pure comparator. No filesystem, no network: mirrors arrive already read.
 *
 * @param {{ canonical: { text: string, source: string },
 *           mirrors: Array<{ id: string, repository: string, source: string,
 *                            text?: string, error?: string, skipped?: boolean }> }} input
 * @returns {{ ok: boolean,
 *             entries: Array<{ id: string, source: string, status: string,
 *                              rawSha256: string|null, normalisedSha256: string|null }>,
 *             problems: string[], warnings: string[] }}
 */
export function compareRulesCopies({ canonical, mirrors }) {
  if (!canonical || typeof canonical.text !== "string") {
    throw new Error("compareRulesCopies needs canonical rules text");
  }
  const baseline = digestRules(canonical.text);
  const entries = [
    {
      id: "canonical",
      source: canonical.source,
      status: "baseline",
      ...baseline,
    },
  ];
  const problems = [];
  const warnings = [];

  for (const mirror of mirrors) {
    const identity = `${mirror.id} mirror (${mirror.repository})`;

    if (mirror.skipped) {
      entries.push({ id: mirror.id, source: mirror.source, status: "skipped", rawSha256: null, normalisedSha256: null });
      warnings.push(
        `${identity} was not compared: no checkout at ${mirror.source} — cross-repo drift for this copy is UNVERIFIED`,
      );
      continue;
    }

    if (typeof mirror.error === "string") {
      entries.push({ id: mirror.id, source: mirror.source, status: "unreadable", rawSha256: null, normalisedSha256: null });
      problems.push(`cannot read ${identity} at ${mirror.source}: ${mirror.error}`);
      continue;
    }

    const mirrorDigest = digestRules(mirror.text);
    const matches = mirrorDigest.normalisedSha256 === baseline.normalisedSha256;
    entries.push({
      id: mirror.id,
      source: mirror.source,
      status: matches ? "match" : "diverged",
      ...mirrorDigest,
    });

    if (!matches) {
      problems.push(
        `DRIFT: ${identity} at ${mirror.source} has sha256 ${mirrorDigest.normalisedSha256}, ` +
          `canonical ${RULES_PATH} has ${baseline.normalisedSha256}`,
      );
    } else if (mirrorDigest.rawSha256 !== baseline.rawSha256) {
      warnings.push(
        `${identity} differs from canonical only by line endings ` +
          `(raw ${mirrorDigest.rawSha256} vs ${baseline.rawSha256}); rules content is identical`,
      );
    }
  }

  return { ok: problems.length === 0, entries, problems, warnings };
}

/** Renders the human report; hashes are upper-case to match Get-FileHash output. */
export function formatReport(result) {
  const lines = [`firestore.rules drift guard — 1 canonical + ${result.entries.length - 1} mirror(s)`];
  for (const entry of result.entries) {
    const hash = entry.rawSha256 ? entry.rawSha256.toUpperCase() : "(unreadable)";
    lines.push(`  ${entry.id.padEnd(9)} ${hash}  ${entry.status.toUpperCase().padEnd(13)} ${entry.source}`);
  }
  for (const warning of result.warnings) lines.push(`WARNING: ${warning}`);
  for (const problem of result.problems) lines.push(`PROBLEM: ${problem}`);
  if (result.ok) {
    // A skipped mirror is UNVERIFIED, not a pass. The local-only mode runs
    // without sibling checkouts, and "PASS" there told a developer the drift
    // guard had checked copies it never read.
    const skipped = result.entries.filter((entry) => entry.status === "skipped").length;
    if (skipped > 0) {
      lines.push(
        `RESULT: INCOMPLETE - compared copies match, but ${skipped} mirror(s) were NOT checked`
      );
    } else {
      lines.push("RESULT: PASS - every compared copy of firestore.rules matches");
    }
  } else {
    lines.push("RESULT: FAIL — firestore.rules copies diverged or could not be read");
    for (const entry of result.entries) {
      if (entry.status !== "diverged") continue;
      const mirror = MIRRORS.find((candidate) => candidate.id === entry.id);
      const target = mirror ? `${mirror.checkoutDir}/firestore.rules in ${mirror.repository}` : "the stale copy";
      lines.push(`FIX: copy the canonical firestore.rules into ${target} and commit there`);
    }
  }
  return lines.join("\n");
}

/**
 * Fetches one raw rules file. Throws on anything but a 200 — never returns a
 * placeholder, because a placeholder would compare as drift at the wrong layer.
 */
export async function fetchRawRules(url, { token, timeoutMs = 20000, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("no fetch implementation available (Node 18+ is required)");
  }
  const headers = { "user-agent": "burgonomics-firestore-rules-drift-guard" };
  if (token) headers.authorization = `Bearer ${token}`;

  const response = await fetchImpl(url, {
    headers,
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (response.status === 404) {
    throw new Error(
      "HTTP 404 — the file is missing at that ref, or the repository is private and the request " +
        "was unauthenticated. GITHUB_TOKEN cannot read a different repository; a PAT with " +
        "contents:read on both app repositories must be supplied as RULES_SYNC_TOKEN",
    );
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
  }
  return await response.text();
}

/**
 * Reads the canonical file, resolves the mirrors (network by default, sibling
 * checkouts with `localOnly`), and returns the pure comparison result.
 */
export async function checkRulesDrift({
  root = REPO_ROOT,
  ref = DEFAULT_REF,
  localOnly = false,
  mirrors = MIRRORS,
  fetchText = fetchRawRules,
  token = process.env.RULES_SYNC_TOKEN,
  timeoutMs,
} = {}) {
  const canonicalPath = path.join(root, RULES_PATH);
  if (!existsSync(canonicalPath)) {
    throw new Error(`canonical rules file missing: ${canonicalPath}`);
  }
  const canonical = { text: readFileSync(canonicalPath, "utf8"), source: canonicalPath };

  const resolved = [];
  for (const mirror of mirrors) {
    if (localOnly) {
      const localPath = path.join(root, mirror.checkoutDir, RULES_PATH);
      resolved.push(
        existsSync(localPath)
          ? { ...mirror, source: localPath, text: readFileSync(localPath, "utf8") }
          : { ...mirror, source: localPath, skipped: true },
      );
      continue;
    }

    const url = rawRulesUrl(mirror.repository, ref, RULES_PATH);
    try {
      const text = await fetchText(url, { token, timeoutMs });
      resolved.push({ ...mirror, source: url, text });
    } catch (error) {
      resolved.push({ ...mirror, source: url, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const result = compareRulesCopies({ canonical, mirrors: resolved });
  if (localOnly) {
    result.warnings.unshift(
      "local-only mode: copies without a sibling checkout were NOT compared, so cross-repo drift is not fully checked",
    );
  }
  return result;
}

function parseArgs(argv) {
  const options = { root: REPO_ROOT, localOnly: false };
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--local-only") {
      options.localOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--ref" || arg === "--root") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} needs a value`);
      }
      options[arg.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export async function main(argv = process.argv, io = { stdout: process.stdout, stderr: process.stderr, fetchText: undefined }) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    io.stdout.write(`${USAGE}\n`);
    return 0;
  }

  try {
    const result = await checkRulesDrift({
      root: options.root,
      ref: options.ref || process.env.RULES_REF || DEFAULT_REF,
      localOnly: options.localOnly,
      fetchText: io.fetchText,
    });
    io.stdout.write(`${formatReport(result)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    io.stderr.write(`FAIL (cannot run the guard): ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

/** True when argv[1] names this script, regardless of symlink/case spelling. */
export function isMainEntry(argv1) {
  return typeof argv1 === "string" && argv1.toLowerCase().endsWith("firestore-rules-drift.mjs");
}

if (isMainEntry(process.argv[1])) {
  main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
