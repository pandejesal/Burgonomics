#!/usr/bin/env node
"use strict";

/**
 * validate-mobile-hosting.cjs — opt-in iOS/Android release preflight.
 *
 * WHAT THIS IS
 * ------------
 * A read-only gate you run by hand before a store release. It never builds,
 * never installs, never deploys, never touches the network, and never invents
 * an Apple Team ID. It only reads files and prints findings. Both deploy
 * configs are checked — `firebase.json` (production) and
 * `firebase.staging.json` when present — so the staging twin cannot drift.
 *
 * It is deliberately NOT wired into `firebase deploy` or `mac-build.sh`: a
 * local Xcode archive must stay possible on a borrowed Mac while the published
 * AASA still carries a `TEAMID.` placeholder (that local path passes
 * --allow-unresolved-teamid). It IS a required gate in the production hosting
 * lane: `.github/workflows/deploy-hosting.yml` runs it with no flag after the
 * mobile build and before `firebase deploy --only hosting`, so a placeholder
 * AASA or a missing assetlinks file cannot ship.
 *
 *   node scripts/validate-mobile-hosting.cjs
 *   node scripts/validate-mobile-hosting.cjs --allow-unresolved-teamid
 *
 * Exit code 0 = no FAIL findings, 1 = at least one FAIL.
 *
 * WHY IT EXISTS (the failure it prevents)
 * ---------------------------------------
 * 1. `firebase.json` hosting `ignore` lists used to carry the blanket dotfile
 *    pattern "double-star slash dot-star". `.well-known` is a *dot directory*,
 *    so any tooling that prunes dot-directories silently drops the Apple App
 *    Site Association
 *    and the Android Digital Asset Links file, and universal links / App Links
 *    verify against nothing. The validator refuses any blanket-dotfile ignore
 *    pattern outright, so the shape can never come back.
 * 2. `netlify.toml` / `public/_headers` set `Content-Type: application/json`
 *    for both `.well-known` files. The Firebase Hosting config set no such
 *    header, so the AASA (an extension-less filename) is served under the
 *    catch-all `X-Content-Type-Options: nosniff` with a non-JSON type. The
 *    validator requires an explicit JSON content-type rule per `.well-known`
 *    path per hosting site.
 * 3. `public/.well-known/apple-app-site-association` ships with the literal
 *    placeholder `TEAMID.com.burgonomics`. Until a human substitutes their real
 *    10-character Team ID, the published file authorizes nothing and every
 *    universal link fails verification. The validator fails on the unresolved
 *    placeholder — it will not guess a Team ID for you.
 *
 * DEPENDENCIES
 * ------------
 * Zero. Node standard library only, so it runs on the Mac, in CI, and on a bare
 * checkout. The glob matcher below covers exactly the pattern shapes used in
 * hosting `ignore` / header `source`; an unsupported shape is reported rather
 * than silently approximated.
 */

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * Every deploy config whose hosting shape must hold. firebase.json is
 * production; firebase.staging.json is its twin. Validating only the first let
 * the staging config drift (round-7 finding W2-R7-F7): a staging ignore/header
 * change could never turn this preflight red.
 */
const CONFIG_FILES = ["firebase.json", "firebase.staging.json"];

const WELL_KNOWN_FILES = [
  { hosting: "/.well-known/apple-app-site-association", disk: "apple-app-site-association" },
  { hosting: "/.well-known/assetlinks.json", disk: "assetlinks.json" },
];

const TEAMID_PLACEHOLDER = "TEAMID";

/**
 * Bundle ids of the apps that intentionally share the Firebase Hosting origins.
 * Both app repos generate the same AASA (`scripts/generate-aasa.mjs`) and it
 * authorizes BOTH apps, so a sibling id is legitimate on either site. Anything
 * outside this set is a stray id and fails closed. The owning app's own base
 * bundle id must still be covered: a sibling-only AASA authorizes the other app
 * and leaves this one's universal links dead.
 */
const SHARED_HOST_APP_BUNDLE_IDS = ["com.burgonomics", "com.burgonomics.partner"];

/** Dot-blanket patterns that swallow a `.well-known/` directory on some tools. */
const BLANKET_DOTFILE_PATTERN = /(^|\/)\.\*+(\/|\*|$)/;

/* ------------------------------------------------------------------ *
 * Glob matcher — the subset of glob syntax hosting ignore/header
 * `source` values actually use. Anything outside the subset throws, so a
 * new pattern shape surfaces as a loud "unsupported" finding instead of a
 * wrong yes/no answer.
 * ------------------------------------------------------------------ */

/** Translate one literal-ish segment. `*` = any chars but `/`; `?` = one char but `/`. */
function translateSegment(seg, pattern) {
  if (seg === "**") {
    throw new Error(`interior "**" is not modelled (pattern ${JSON.stringify(pattern)})`);
  }
  if (!/^[*?\w.@-]+$/.test(seg)) {
    throw new Error(`unsupported glob segment ${JSON.stringify(seg)} in ${JSON.stringify(pattern)}`);
  }
  return seg.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
}

/**
 * Supported shapes: a bare `**`, a leading `**/`, a trailing `/**`, and
 * literal segments with `*` / `?`. That is the whole grammar used by the
 * shipped hosting `ignore` lists and header `source` globs. Anything else
 * throws so the caller reports "unsupported" instead of guessing.
 */
function globToRegExp(pattern) {
  if (pattern === "**") return /^.*$/;

  const segs = pattern.split("/");
  let prefix = "";
  let start = 0;
  if (segs[0] === "**") {
    // zero or more whole leading segments
    prefix = "(?:[^/]+/)*";
    start = 1;
  }
  const hasTrailing = segs.length - 1 > start && segs[segs.length - 1] === "**";
  const bodySegs = hasTrailing ? segs.slice(start, -1) : segs.slice(start);
  const body = bodySegs.map((s) => translateSegment(s, pattern)).join("/");
  // trailing `/**` covers the directory itself and everything under it
  const suffix = hasTrailing ? "(?:/.*)?" : "";
  return new RegExp(`^${prefix}${body}${suffix}$`);
}

function matches(pattern, candidate) {
  return globToRegExp(pattern).test(candidate);
}

/** Header `source` globs and ignore globs both address files relative to the site root. */
function hostingPath(p) {
  return String(p || "").replace(/^\/+/, "");
}

/* ------------------------------------------------------------------ *
 * Findings
 * ------------------------------------------------------------------ */

function createReport() {
  const findings = [];
  return {
    findings,
    pass(site, check, detail) {
      findings.push({ level: "PASS", site, check, detail });
    },
    warn(site, check, detail) {
      findings.push({ level: "WARN", site, check, detail });
    },
    fail(site, check, detail) {
      findings.push({ level: "FAIL", site, check, detail });
    },
    skipped(site, check, detail) {
      findings.push({ level: "SKIP", site, check, detail });
    },
  };
}

/* ------------------------------------------------------------------ *
 * Individual checks
 * ------------------------------------------------------------------ */

function checkIgnoreList(report, target, ignore) {
  if (!Array.isArray(ignore)) {
    report.fail(target, "ignore-shape", "hosting.ignore must be an array");
    return;
  }
  let sawNegation = false;
  let sawBlanket = false;
  for (const raw of ignore) {
    const pattern = String(raw);
    if (pattern.startsWith("!")) {
      sawNegation = true;
      report.fail(
        target,
        "ignore-no-negation",
        `${pattern} — firebase-tools passes hosting "ignore" straight to glob's ` +
          `"ignore" option, where "!" is not a re-include: it is dead config that ` +
          `reads like a fix. Use an explicit ignorelist instead.`,
      );
    }
    if (BLANKET_DOTFILE_PATTERN.test(pattern)) {
      sawBlanket = true;
      report.fail(
        target,
        "ignore-no-dotfile-blanket",
        `${pattern} — excludes every dot-path. ".well-known" is a dot directory, so ` +
          `this is what silently drops apple-app-site-association / assetlinks.json ` +
          `from any deploy path that prunes matched dot-directories.`,
      );
    }
  }
  if (!sawNegation) report.pass(target, "ignore-no-negation", "no negation patterns");
  if (!sawBlanket) report.pass(target, "ignore-no-dotfile-blanket", "no blanket dotfile pattern");
}

function checkWellKnownNotIgnored(report, target, ignore, publishDir) {
  // Evaluate every pattern once. An unsupported glob shape used to WARN and
  // return, which skipped the existence checks entirely — a release-breaking
  // config could then pass with exit 0. It now FAILs and evaluation continues.
  let evaluationError = null;
  const matched = new Map();
  for (const pattern of ignore || []) {
    try {
      for (const file of WELL_KNOWN_FILES) {
        if (matches(String(pattern), hostingPath(file.hosting))) matched.set(file.hosting, String(pattern));
      }
    } catch (err) {
      evaluationError = `pattern ${pattern}: ${err.message}`;
      break;
    }
  }
  if (evaluationError) {
    report.fail(
      target,
      "ignore-unsupported",
      `hosting ignore contains a glob shape this preflight cannot model (${evaluationError}). ` +
        `It therefore cannot prove .well-known survives, so this is release-blocking until the ` +
        `pattern is simplified to a shape the validator models.`,
    );
  }
  for (const file of WELL_KNOWN_FILES) {
    const abs = path.join(publishDir, ".well-known", file.disk);
    if (!fs.existsSync(abs)) {
      report.fail(
        target,
        "well-known-present",
        `${file.hosting} is missing from the publish dir (${publishDir}). ` +
          `Nothing in the source tree copies it in, so the deployed site can only answer this ` +
          `path with the SPA fallback (index.html) and App/Universal link verification fails. ` +
          `Add it under <app>/public/.well-known/ and rebuild the publish dir.`,
      );
      continue;
    }
    const matchedBy = matched.get(file.hosting);
    if (matchedBy) {
      report.fail(
        target,
        "well-known-not-ignored",
        `${file.hosting} exists in the publish dir but hosting ignore pattern ${matchedBy} ` +
          `matches it — it would be uploaded, then served as the SPA fallback, and App/Universal ` +
          `link verification would read index.html instead of JSON.`,
      );
    } else if (evaluationError) {
      report.skipped(
        target,
        "well-known-not-ignored",
        `${file.hosting} existence checked, but ignore overlap is UNKNOWN because a pattern could not be modelled`,
      );
    } else {
      report.pass(target, "well-known-not-ignored", `${file.hosting} survives hosting ignore`);
    }
  }
}

/**
 * Effective Content-Type for a hosted path, following Firebase Hosting's
 * last-matching-rule-wins semantics: rules are applied in order, and inside a
 * rule its headers are applied in order, so the LAST matching Content-Type
 * header is the one the client receives. `null` when no covering rule sets one.
 */
function effectiveContentType(headers, hostingFile) {
  let effective = null;
  for (const rule of headers || []) {
    const source = rule?.source ?? rule?.glob;
    if (typeof source !== "string") continue;
    let covers = false;
    try {
      covers = matches(hostingPath(source), hostingPath(hostingFile));
    } catch {
      covers = false;
    }
    if (!covers) continue;
    for (const header of rule.headers || []) {
      if (String(header?.key ?? "").toLowerCase() !== "content-type") continue;
      effective = String(header?.value ?? "");
    }
  }
  return effective;
}

/** True only for the JSON media type, case-insensitively, allowing parameters. */
function isJsonContentType(value) {
  if (typeof value !== "string") return false;
  const mediaType = value.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

function checkJsonMimeHeader(report, target, headers) {
  for (const file of WELL_KNOWN_FILES) {
    const effective = effectiveContentType(headers, file.hosting);
    if (isJsonContentType(effective)) {
      report.pass(target, "json-content-type", `${file.hosting} -> ${effective}`);
    } else if (effective === null) {
      report.fail(
        target,
        "json-content-type",
        `no header rule sets Content-Type: application/json for ${file.hosting}. ` +
          `The AASA filename has no extension, so the catch-all "X-Content-Type-Options: nosniff" ` +
          `would apply to a non-JSON response type and iOS rejects it.`,
      );
    } else {
      report.fail(
        target,
        "json-content-type",
        `the effective Content-Type for ${file.hosting} is "${effective}", not application/json ` +
          `(Firebase applies matching header rules in order and the LAST matching header wins). ` +
          `The AASA filename has no extension, so a non-JSON response type is rejected by iOS.`,
      );
    }
  }
}

function checkAasa(report, target, publishDir, iosIdentity, allowUnresolvedTeamId) {
  const aasaPath = path.join(publishDir, ".well-known", "apple-app-site-association");
  if (!fs.existsSync(aasaPath)) return;
  let aasa;
  try {
    aasa = JSON.parse(fs.readFileSync(aasaPath, "utf8"));
    report.pass(target, "aasa-parses", aasaPath);
  } catch (err) {
    report.fail(target, "aasa-parses", `not valid JSON: ${err.message}`);
    return;
  }

  const appIds = [];
  for (const detail of aasa?.applinks?.details ?? []) {
    // modern shape: details[].appIDs[] + components[].{"/": path}
    for (const id of detail?.appIDs ?? []) appIds.push(id);
    // legacy shape: details[].appID (singular) + paths[] — still honoured by iOS
    if (typeof detail?.appID === "string") appIds.push(detail.appID);
  }
  for (const id of aasa?.webcredentials?.apps ?? []) appIds.push(id);

  if (appIds.length === 0) {
    report.fail(
      target,
      "aasa-appids",
      "no applinks.details[].appIDs / appID or webcredentials.apps entries — the file authorizes nothing",
    );
    return;
  }
  report.pass(target, "aasa-appids", `${appIds.length} app id entr(y|ies): ${appIds.join(", ")}`);

  const unresolved = appIds.filter((id) => id.includes(TEAMID_PLACEHOLDER));
  if (unresolved.length > 0 && !allowUnresolvedTeamId) {
    report.fail(
      target,
      "aasa-teamid-resolved",
      `unresolved ${TEAMID_PLACEHOLDER} placeholder in ${unresolved.join(", ")}. ` +
        `Replace it with your real 10-character Apple Team ID (Xcode > Settings > Accounts, or ` +
        `the Team shown in Signing & Capabilities). This script will not invent one. ` +
        `Pass --allow-unresolved-teamid to downgrade to a warning for local-only builds.`,
    );
  } else if (unresolved.length > 0) {
    report.warn(
      target,
      "aasa-teamid-resolved",
      `${unresolved.join(", ")} still carries the ${TEAMID_PLACEHOLDER} placeholder (allowed by flag)`,
    );
  } else {
    report.pass(target, "aasa-teamid-resolved", `${appIds.length} app id(s) fully qualified`);
  }

  // Optional owner-supplied pin: when APPLE_TEAM_ID is present, EVERY resolved
  // AASA app id must name that exact team (never a stale/rotated value). This
  // runs before the iOS-project presence checks so a checkout without `ios/`
  // still validates the file that would actually be deployed.
  const expectedTeam = String(process.env.APPLE_TEAM_ID || "").trim();
  if (/^[A-Za-z0-9]{10}$/.test(expectedTeam)) {
    const resolvedTeams = appIds
      .map((raw) => {
        const id = String(raw);
        const dot = id.indexOf(".");
        return dot === -1 ? "" : id.slice(0, dot);
      })
      .filter((team) => team && team !== TEAMID_PLACEHOLDER);
    const mismatched = resolvedTeams.filter((team) => team !== expectedTeam);
    if (mismatched.length > 0) {
      report.fail(
        target,
        "aasa-teamid-pin",
        `AASA team id(s) ${resolvedTeams.join(", ")} do not all match the configured APPLE_TEAM_ID ${expectedTeam} - universal links would be authorized for the wrong signing team`,
      );
    } else if (resolvedTeams.length > 0) {
      report.pass(target, "aasa-teamid-pin", `AASA team id matches APPLE_TEAM_ID ${expectedTeam}`);
    }
  }

  // A missing platform directory is a legitimate SKIP. An existing iOS
  // project whose pbxproj is missing/unreadable or has no
  // PRODUCT_BUNDLE_IDENTIFIER used to SKIP too, i.e. an AASA authorizing a
  // completely different app passed with exit 0. That must FAIL closed.
  if (iosIdentity.status === "absent") {
    report.skipped(
      target,
      "aasa-bundleid",
      `no iOS project directory at ${iosIdentity.source} (platform absent from this checkout)`,
    );
    return;
  }
  if (iosIdentity.status !== "ok") {
    report.fail(
      target,
      "aasa-bundleid",
      `the iOS project directory exists but ${describeIdentityProblem(iosIdentity)}. ` +
        `The AASA bundle id cannot be verified against this app, so this is release-blocking.`,
    );
    return;
  }
  const bundleIds = iosIdentity.ids;
  const expected = bundleIds.map((bundleId) => `.${bundleId}`).join(" or ");
  // Coverage, one-directional check is not enough: a project may ship several
  // bundle ids (app + NotificationService/extension), and an AASA that lists
  // ONLY an extension id authorizes no app at all. The base app id is the
  // shortest one, since extension ids extend it.
  const primaryBundleId = [...bundleIds].sort((a, b) => a.length - b.length)[0];
  const knownBundleIds = new Set([...bundleIds, ...SHARED_HOST_APP_BUNDLE_IDS]);
  const parsed = [...new Set(appIds)].map((raw) => {
    const id = String(raw);
    const dot = id.indexOf(".");
    const team = dot === -1 ? "" : id.slice(0, dot);
    const bundleId = dot === -1 ? "" : id.slice(dot + 1);
    const teamOk = team === TEAMID_PLACEHOLDER || /^[A-Za-z0-9]{10}$/.test(team);
    return { id, bundleId, wellFormed: teamOk && bundleId.length > 0 };
  });
  const malformed = parsed.filter((entry) => !entry.wellFormed);
  const unknown = parsed.filter((entry) => entry.wellFormed && !knownBundleIds.has(entry.bundleId));
  const siblings = parsed.filter(
    (entry) => entry.wellFormed && !bundleIds.includes(entry.bundleId),
  );
  const primaryCovered = parsed.some((entry) => entry.wellFormed && entry.bundleId === primaryBundleId);
  if (malformed.length > 0 || unknown.length > 0) {
    report.fail(
      target,
      "aasa-bundleid",
      `${[...malformed, ...unknown].map((entry) => entry.id).join(", ")} is not a well-formed ` +
        `<TeamID>.<bundle id> for a shipped app (expected ${expected}, or the shared-host sibling ` +
        `${SHARED_HOST_APP_BUNDLE_IDS.join(" / ")}) — iOS matches the AASA appID against the signed ` +
        `bundle id, so universal links stay dead.`,
    );
  } else if (!primaryCovered) {
    report.fail(
      target,
      "aasa-bundleid",
      `AASA authorizes ${appIds.join(", ")} but not the primary app bundle id ${primaryBundleId}. ` +
        `Only an extension/auxiliary target is authorized, so the app's own universal links stay dead.`,
    );
  } else {
    const siblingNote =
      siblings.length > 0
        ? ` (shared-host sibling also authorized: ${[...new Set(siblings.map((entry) => entry.bundleId))].join(", ")})`
        : "";
    report.pass(target, "aasa-bundleid", `all app ids end with ${expected}${siblingNote}`);
  }
}

/**
 * Normalise a certificate fingerprint to canonical uppercase hex, or return
 * undefined when it is not a 32-byte SHA-256 digest. Android accepts the
 * colon-separated byte form and a plain 64-hex string; anything else is not a
 * fingerprint Google can match, so it must never count as one.
 */
function normalizeSha256Fingerprint(value) {
  const normalized = String(value ?? "").replace(/:/g, "").toUpperCase();
  return /^[0-9A-F]{64}$/.test(normalized) ? normalized : undefined;
}

function checkAssetLinks(report, target, publishDir, androidIdentity) {
  const linksPath = path.join(publishDir, ".well-known", "assetlinks.json");
  if (!fs.existsSync(linksPath)) return;
  let links;
  try {
    links = JSON.parse(fs.readFileSync(linksPath, "utf8"));
    report.pass(target, "assetlinks-parses", linksPath);
  } catch (err) {
    report.fail(target, "assetlinks-parses", `not valid JSON: ${err.message}`);
    return;
  }
  const entries = (Array.isArray(links) ? links : [links]).filter(
    (entry) => entry && typeof entry === "object" && entry.target && typeof entry.target === "object",
  );
  const statements = entries.filter(
    (entry) => typeof entry.target.package_name === "string" && entry.target.package_name.length > 0,
  );
  if (statements.length === 0) {
    report.fail(target, "assetlinks-package", "no target.package_name entry");
    return;
  }
  // A missing platform directory is a legitimate SKIP. An existing one whose
  // identity file is missing/unreadable used to SKIP too, i.e. a broken native
  // project passed the gate with exit 0; that must FAIL closed instead.
  if (androidIdentity.status === "absent") {
    report.skipped(
      target,
      "assetlinks-package",
      `no Android project directory at ${androidIdentity.source} (platform absent from this checkout)`,
    );
    return;
  }
  if (androidIdentity.status !== "ok") {
    report.fail(
      target,
      "assetlinks-package",
      `the Android project directory exists but ${describeIdentityProblem(androidIdentity)}. ` +
        `The assetlinks package cannot be verified against this app, so this is release-blocking.`,
    );
    return;
  }

  const applicationId = androidIdentity.applicationId;
  // Both apps share the hosting origins, so a correct assetlinks.json lists
  // BOTH packages (customer + partner). Nothing else may appear, and every
  // allowed package that IS listed must be a complete App Links statement.
  const allowedPackages = new Set([applicationId, ...SHARED_HOST_APP_BUNDLE_IDS]);
  const problems = [];
  for (const entry of statements) {
    const pkg = entry.target.package_name;
    if (!allowedPackages.has(pkg)) {
      problems.push(`${pkg} is not a shipped app package (allowed: ${[...allowedPackages].join(", ")})`);
      continue;
    }
    if (entry.target.namespace !== "android_app") {
      problems.push(`${pkg}: target.namespace is ${entry.target.namespace ?? "(missing)"}, expected android_app`);
    }
    const relations = Array.isArray(entry.relation) ? entry.relation : [];
    if (!relations.includes("delegate_permission/common.handle_all_urls")) {
      problems.push(`${pkg}: relation does not include delegate_permission/common.handle_all_urls`);
    }
    const fingerprints = Array.isArray(entry.target.sha256_cert_fingerprints)
      ? entry.target.sha256_cert_fingerprints
      : [];
    if (!fingerprints.some((fingerprint) => normalizeSha256Fingerprint(fingerprint))) {
      problems.push(`${pkg}: no well-formed 32-byte SHA-256 certificate fingerprint`);
    }
    for (const fingerprint of fingerprints) {
      if (!normalizeSha256Fingerprint(fingerprint)) {
        problems.push(`${pkg}: malformed certificate fingerprint ${String(fingerprint).slice(0, 24)}`);
      }
    }
  }
  if (!statements.some((entry) => entry.target.package_name === applicationId)) {
    problems.push(`no statement for this app's android applicationId ${applicationId} — App Links will not verify.`);
  }
  if (problems.length > 0) {
    report.fail(target, "assetlinks-package", [...new Set(problems)].join("; "));
  } else {
    const listed = [...new Set(statements.map((entry) => entry.target.package_name))];
    report.pass(target, "assetlinks-package", `complete App Links statement(s) for ${listed.join(", ")}`);
  }
}

/* ------------------------------------------------------------------ *
 * Repo fact extraction (read-only, per hosting site)
 * ------------------------------------------------------------------ */

/**
 * The owning app root for a hosting site, taken from its publish dir
 * (e.g. `burgonomics-foundation-core/dist/mobile` -> `burgonomics-foundation-core`).
 * Keeps bundle-id / application-id checks scoped to the right app instead of
 * hardcoding one target name.
 */
function appRootFor(repoRoot, declaredPublic) {
  const segs = String(declaredPublic).split(/[\\/]+/).filter(Boolean);
  if (segs.length < 2) return repoRoot;
  const candidate = path.resolve(repoRoot, segs[0]);
  return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory() ? candidate : repoRoot;
}

function isDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/** Human-readable reason for a non-ok identity descriptor (never a bare SKIP). */
function describeIdentityProblem(identity) {
  const reason =
    identity.status === "missing"
      ? "is missing"
      : identity.status === "unreadable"
        ? `is unreadable (${identity.reason})`
        : identity.status === "no-identifier"
          ? identity.identifier === "bundle"
            ? "contains no PRODUCT_BUNDLE_IDENTIFIER"
            : "contains no applicationId"
          : `is in an unexpected state (${identity.status})`;
  return `${identity.source} ${reason}`;
}

/**
 * Native identities are descriptors, not bare values: "absent" (the platform
 * directory is not part of this checkout) is the ONLY case that may SKIP.
 * "missing" / "unreadable" / "no-identifier" mean the project exists but cannot
 * be verified, which must FAIL instead of silently passing the release gate.
 */
function readBundleIds(appRoot) {
  const iosRoot = path.join(appRoot, "ios");
  if (!isDirectory(iosRoot)) return { status: "absent", ids: [], source: iosRoot };
  const pbxproj = path.join(iosRoot, "App", "App.xcodeproj", "project.pbxproj");
  if (!fs.existsSync(pbxproj)) return { status: "missing", ids: [], source: pbxproj };
  let src;
  try {
    src = fs.readFileSync(pbxproj, "utf8");
  } catch (err) {
    return { status: "unreadable", ids: [], source: pbxproj, reason: err.message };
  }
  // Return EVERY distinct id, not just the singleton case. A project with a
  // Debug-suffix target or an extension target has several ids; returning null
  // there used to downgrade the AASA check to SKIP, i.e. it silently stopped
  // checking exactly the projects that need it most.
  const ids = [
    ...new Set(
      [...src.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*([^;]+);/g)]
        .map((match) => match[1].trim().replace(/^"|"$/g, ""))
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) return { status: "no-identifier", identifier: "bundle", ids: [], source: pbxproj };
  return { status: "ok", ids, source: pbxproj };
}

function readApplicationId(appRoot) {
  const androidRoot = path.join(appRoot, "android");
  if (!isDirectory(androidRoot)) return { status: "absent", applicationId: null, source: androidRoot };
  const gradle = path.join(androidRoot, "app", "build.gradle");
  if (!fs.existsSync(gradle)) return { status: "missing", applicationId: null, source: gradle };
  let src;
  try {
    src = fs.readFileSync(gradle, "utf8");
  } catch (err) {
    return { status: "unreadable", applicationId: null, source: gradle, reason: err.message };
  }
  const match = src.match(/applicationId\s+["']([^"']+)["']/);
  if (!match) return { status: "no-identifier", identifier: "application", applicationId: null, source: gradle };
  return { status: "ok", applicationId: match[1], source: gradle };
}

/* ------------------------------------------------------------------ *
 * Orchestration
 * ------------------------------------------------------------------ */

function validate({ repoRoot = REPO_ROOT, allowUnresolvedTeamId = false, configFiles = CONFIG_FILES } = {}) {
  const report = createReport();
  let readableConfigs = 0;

  for (const configName of configFiles) {
    const firebasePath = path.join(repoRoot, configName);
    // firebase.json is mandatory; further configs (the staging twin) are
    // validated when present. Reading only firebase.json let
    // firebase.staging.json drift its hosting ignore/header shape unnoticed.
    if (configName !== CONFIG_FILES[0] && !fs.existsSync(firebasePath)) continue;

    let config;
    try {
      config = JSON.parse(fs.readFileSync(firebasePath, "utf8"));
      report.pass("config", "firebase-json-parses", firebasePath);
    } catch (err) {
      report.fail("config", "firebase-json-parses", `${firebasePath}: ${err.message}`);
      continue;
    }
    readableConfigs += 1;

    const hosting = config.hosting;
    if (!Array.isArray(hosting) || hosting.length === 0) {
      report.fail("config", "hosting-present", `${configName} has no hosting[] entries`);
      continue;
    }

    for (const site of hosting) {
      // The label carries the config file so a staging-only FAIL cannot be
      // mistaken for the production site (or vice versa).
      const target = `${configName}:${site.target || "(unnamed)"}`;
      const ignore = site.ignore || [];

      checkIgnoreList(report, target, ignore);

      const declared = site.public;
      if (typeof declared !== "string" || declared.length === 0) {
        report.fail(target, "publish-dir-declared", "hosting.public is not set");
        continue;
      }
      const publishDir = path.resolve(repoRoot, declared);
      if (!fs.existsSync(publishDir) || !fs.statSync(publishDir).isDirectory()) {
        report.fail(
          target,
          "publish-dir-exists",
          `${declared} does not exist. Firebase would refuse the deploy with ` +
            `"Directory '${declared}' for Hosting does not exist." Build it first ` +
            `(the app that owns it, e.g. cd burgonomics-foundation-core && npm run build:mobile).`,
        );
        // Structural checks below need the dir; report what is knowable and move on.
        checkJsonMimeHeader(report, target, site.headers);
        continue;
      }
      report.pass(target, "publish-dir-exists", `${declared} -> ${publishDir}`);

      // bundle/application ids come from the app that owns this publish dir
      const appRoot = appRootFor(repoRoot, declared);

      checkWellKnownNotIgnored(report, target, ignore, publishDir);
      checkJsonMimeHeader(report, target, site.headers);
      checkAasa(report, target, publishDir, readBundleIds(appRoot), allowUnresolvedTeamId);
      checkAssetLinks(report, target, publishDir, readApplicationId(appRoot));
    }
  }

  if (readableConfigs === 0 && !fs.existsSync(path.join(repoRoot, CONFIG_FILES[0]))) {
    report.fail("config", "firebase-json-parses", `no readable deploy config under ${repoRoot}`);
  }

  report.findings.repoRoot = repoRoot;
  return report.findings;
}

const LEVEL_MARK = { PASS: "ok  ", WARN: "warn", FAIL: "FAIL", SKIP: "skip" };

function render(findings) {
  if (!Array.isArray(findings) || findings.length === 0) {
    return "validate-mobile-hosting — nothing to report";
  }
  const width = Math.max(...findings.map((f) => `${f.site}/${f.check}`.length), 10);
  const lines = [
    "validate-mobile-hosting — read-only iOS/Android release preflight",
    `repo root: ${findings.repoRoot ?? REPO_ROOT}`,
    "",
  ];
  let lastSite = null;
  for (const f of findings) {
    if (f.site !== lastSite) {
      lines.push(`[${f.site}]`);
      lastSite = f.site;
    }
    lines.push(`  ${LEVEL_MARK[f.level]}  ${`${f.site}/${f.check}`.padEnd(width)}  ${f.detail}`);
  }
  const count = (level) => findings.filter((f) => f.level === level).length;
  lines.push(
    "",
    `PASS ${count("PASS")}  WARN ${count("WARN")}  FAIL ${count("FAIL")}  SKIP ${count("SKIP")}`,
  );
  if (count("FAIL") > 0) {
    lines.push("Result: BLOCKED — fix the FAIL rows before a store release build.");
  } else {
    lines.push("Result: ok for hosting config. Signing / Team ID / device verification are out of scope here.");
  }
  return lines.join("\n");
}

function main(argv) {
  const allowUnresolvedTeamId = argv.includes("--allow-unresolved-teamid");
  const findings = validate({ allowUnresolvedTeamId });
  process.stdout.write(`${render(findings)}\n`);
  process.exit(findings.some((f) => f.level === "FAIL") ? 1 : 0);
}

if (require.main === module) {
  main(process.argv.slice(2));
}

module.exports = { validate, render, matches, globToRegExp };