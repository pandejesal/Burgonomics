/**
 * Contract tests for the production/staging Firebase deploy configs.
 *
 *   node --test scripts/firebase-deploy-config.test.mjs
 *   npm run test:deploy-config
 *
 * Zero dependencies, zero network, zero deploys. The real configs are only ever
 * read; every mutation case uses a throwaway fixture under os.tmpdir().
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCTION_PROJECT = "burgonomics-prod";
const PRODUCTION_CONNECTOR = `projects/${PRODUCTION_PROJECT}/locations/asia-south1/connectors/burgonomics-conn`;
const RESOURCE_PROJECT = /projects\/([A-Za-z0-9_-]+)/g;

function readConfig(root, name) {
  const raw = readFileSync(path.join(root, name), "utf8");
  return { raw, parsed: JSON.parse(raw) };
}

function writeConfig(root, name, parsed) {
  writeFileSync(path.join(root, name), `${JSON.stringify(parsed, null, 2)}\n`);
}

/** Hosting sites keyed by target, so the two configs can be compared per site. */
function hostingByTarget(config) {
  const map = new Map();
  for (const site of config.hosting ?? []) map.set(site.target, site);
  return map;
}

/** Index of the first header rule whose `source` equals `source`, or -1. */
function ruleIndex(site, source) {
  return (site.headers ?? []).findIndex((rule) => rule.source === source);
}

/** Value of the first header named `key` inside a header rule, or undefined. */
function headerValue(rule, key) {
  const lowered = String(key).toLowerCase();
  return (rule?.headers ?? []).find((header) => String(header.key).toLowerCase() === lowered)?.value;
}

/**
 * R4-1: the SPA shell must always be revalidated. `/index.html` alone is not
 * enough: `/` and every extensionless route match the catch-all, which falls
 * back to the Hosting default max-age=3600 without a Cache-Control there. The
 * content-hashed /assets/** rule must stay AFTER the catch-all so it wins.
 */
function hostingShellCacheProblems(name, site) {
  const problems = [];
  const catchAll = ruleIndex(site, "**");
  const assets = ruleIndex(site, "/assets/**");
  const catchAllCache = headerValue((site.headers ?? [])[catchAll], "Cache-Control");
  if (!catchAllCache || !/\bno-cache\b/i.test(catchAllCache)) {
    problems.push(
      `${name}: hosting[${site.target}] "**" rule must carry Cache-Control no-cache (got ${catchAllCache ?? "none"})`,
    );
  }
  const assetsCache = headerValue((site.headers ?? [])[assets], "Cache-Control");
  if (!assetsCache || !/\bimmutable\b/i.test(assetsCache)) {
    problems.push(
      `${name}: hosting[${site.target}] /assets/** rule must carry the immutable Cache-Control (got ${assetsCache ?? "none"})`,
    );
  }
  return problems;
}

/** Directive tokens from a CSP string, e.g. connect-src -> [...]. */
function cspDirective(csp, directive) {
  const match = new RegExp(`(?:^|;)\\s*${directive}\\s+([^;]+)`, "i").exec(String(csp ?? ""));
  return match ? match[1].trim().split(/\s+/) : [];
}

/**
 * Every CSP header a hosting site ships, with the rule that carries it.
 * Firebase applies every matching header rule, so this can legitimately be
 * longer than one even though "a site has one policy" is the reviewed shape.
 */
function hostingCspHeaders(site) {
  return (site?.headers ?? []).flatMap((rule) =>
    (rule.headers ?? [])
      .filter((header) => String(header.key).toLowerCase() === "content-security-policy")
      .map((header) => ({ source: rule.source, value: header.value })),
  );
}

/**
 * The site's single CSP value. Two CSP headers are two enforced policies (the
 * browser intersects them), never "first wins": fail closed instead of
 * auditing only the first one.
 */
function hostingCsp(site) {
  const headers = hostingCspHeaders(site);
  if (headers.length > 1) {
    throw new Error(
      `${site?.target ?? "site"}: ${headers.length} CSP headers are enforced (${headers.map((entry) => entry.source).join(", ")})`,
    );
  }
  return headers[0]?.value;
}

/** Pure auditor — used for the real files and for mutated fixtures. */
function auditDeployConfigs(root) {
  const problems = [];
  const prodPath = path.join(root, "firebase.json");
  const stagingPath = path.join(root, "firebase.staging.json");

  for (const file of [prodPath, stagingPath]) {
    if (!existsSync(file)) problems.push(`missing config: ${path.basename(file)}`);
  }
  if (problems.length) return { problems };

  const productionRaw = readFileSync(prodPath, "utf8");
  const stagingRaw = readFileSync(stagingPath, "utf8");
  let production;
  let staging;
  try {
    production = JSON.parse(productionRaw);
  } catch (error) {
    problems.push(`firebase.json does not parse: ${error.message}`);
  }
  try {
    staging = JSON.parse(stagingRaw);
  } catch (error) {
    problems.push(`firebase.staging.json does not parse: ${error.message}`);
  }
  if (!production || !staging) return { problems };

  // Production: every project-scoped resource is prod, and the connector must
  // still be present so the "only prod" check cannot pass vacuously.
  const prodRefs = [...productionRaw.matchAll(RESOURCE_PROJECT)].map((match) => match[1]);
  if (prodRefs.length === 0) problems.push("production: no project-scoped resource reference (vacuous guard)");
  for (const project of new Set(prodRefs)) {
    if (project !== PRODUCTION_PROJECT) problems.push(`production: resource references project ${project}`);
  }
  const prodFn = production.functions?.[0];
  if (
    !prodFn ||
    prodFn.vpcConnector !== PRODUCTION_CONNECTOR ||
    prodFn.vpcConnectorEgressSettings !== "ALL_TRAFFIC"
  ) {
    problems.push("production: expected prod VPC connector with ALL_TRAFFIC egress");
  }

  // Staging: no production reference anywhere — including comments — and no
  // connector of its own (staging has no connector to reference).
  if (stagingRaw.toLowerCase().includes(PRODUCTION_PROJECT)) problems.push("staging: references burgonomics-prod");
  const stagingFn = staging.functions?.[0];
  if (!stagingFn) problems.push("staging: no functions config");
  if (stagingFn && ("vpcConnector" in stagingFn || "vpcConnectorEgressSettings" in stagingFn)) {
    problems.push("staging: has vpcConnector/vpcConnectorEgressSettings");
  }
  if ([...stagingRaw.matchAll(RESOURCE_PROJECT)].length > 0) {
    problems.push("staging: has a project-scoped resource reference");
  }

  // The two configs describe the same deploy surface apart from the connector.
  if (prodFn && stagingFn) {
    if (!isDeepStrictEqual(stagingFn.source, prodFn.source) || !isDeepStrictEqual(stagingFn.codebase, prodFn.codebase)) {
      problems.push("staging: functions source/codebase drift from production");
    }
    if (!isDeepStrictEqual(stagingFn.ignore, prodFn.ignore)) {
      problems.push("staging: functions ignore list drift from production");
    }
    if (!isDeepStrictEqual(stagingFn.predeploy, prodFn.predeploy)) {
      problems.push("staging: predeploy build drift from production");
    }
  }
  if (staging.functions?.length !== 1) problems.push("staging: expected exactly one functions config");

  const stagingRules = staging.firestore?.rules;
  const stagingIndexes = staging.firestore?.indexes;
  const stagingStorageRules = staging.storage?.rules;
  if (!stagingRules || !stagingIndexes || !stagingStorageRules) {
    problems.push("staging: missing firestore rules/indexes or storage rules");
  }
  if (!isDeepStrictEqual(staging.firestore, production.firestore)) {
    problems.push("staging: firestore section drift from production");
  }
  if (!isDeepStrictEqual(staging.storage, production.storage)) {
    problems.push("staging: storage section drift from production");
  }
  if (!isDeepStrictEqual(staging.emulators, production.emulators)) {
    problems.push("staging: emulator section drift from production");
  }
  const targets = (config) => (config.hosting ?? []).map((entry) => entry.target).join(",");
  if (!staging.hosting?.length || targets(staging) !== targets(production)) {
    problems.push("staging: hosting targets drift from production");
  }
  // Parity is not just the target list: a staging site that ignores or headers
  // a different file set would validate/deploy something other than what
  // production ships (the hosting validator read only firebase.json, so this
  // drift was invisible).
  const prodHosting = hostingByTarget(production);
  const stagingHosting = hostingByTarget(staging);
  for (const [target, prodSite] of prodHosting) {
    const stagingSite = stagingHosting.get(target);
    if (!stagingSite) continue;
    // `public` belongs here: a staging site pointing at another existing
    // directory would validate and deploy different bytes than production
    // while every other parity assertion stayed green.
    for (const key of ["public", "ignore", "headers", "rewrites"]) {
      if (!isDeepStrictEqual(stagingSite[key], prodSite[key])) {
        problems.push(`staging: hosting[${target}].${key} drift from production`);
      }
    }
  }

  // Firebase applies matching header rules in order and the LAST one wins for a
  // given key, so an /assets/** immutable rule placed BEFORE the `**` rule is
  // dead config: the catch-all wins.
  for (const [name, config] of [
    ["production", production],
    ["staging", staging],
  ]) {
    for (const site of config.hosting ?? []) {
      const catchAll = ruleIndex(site, "**");
      const assets = ruleIndex(site, "/assets/**");
      if (assets !== -1 && catchAll !== -1 && assets < catchAll) {
        problems.push(
          `${name}: hosting[${site.target}] /assets/** rule precedes "**" — the immutable cache would be overridden`,
        );
      }
      problems.push(...hostingShellCacheProblems(name, site));

      // W24-R4-F02: every matching header rule is enforced, so two CSP headers
      // are two intersecting policies (auditing only the first hides the
      // second), and a repeated directive inside one policy is first-wins in
      // the browser (auditing the last hides the effective one).
      const cspHeaders = hostingCspHeaders(site);
      if (cspHeaders.length > 1) {
        problems.push(
          `${name}: hosting[${site.target}] ships ${cspHeaders.length} CSP headers (${cspHeaders.map((entry) => entry.source).join(", ")}) — every matching rule is enforced, so the policies intersect`,
        );
      }
      for (const { source, value } of cspHeaders) {
        const duplicates = duplicateCspDirectives(value);
        if (duplicates.length) {
          problems.push(
            `${name}: hosting[${site.target}] CSP (${source}) repeats ${duplicates.join(", ")}; a browser keeps only the first occurrence`,
          );
        }
      }
    }
  }

  return { problems, production, staging };
}

function makeFixture(mutate) {
  const root = mkdtempSync(path.join(os.tmpdir(), "deploy-config-"));
  for (const name of ["firebase.json", "firebase.staging.json"]) {
    copyFileSync(path.join(ROOT, name), path.join(root, name));
  }
  if (mutate) mutate(root);
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// --- the checked-in configs -------------------------------------------------

test("production and staging configs pass every deploy-config guard", () => {
  const { problems } = auditDeployConfigs(ROOT);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("production connector is unchanged and explicitly marked production-only", () => {
  const { raw, parsed } = readConfig(ROOT, "firebase.json");
  assert.equal(parsed.functions[0].vpcConnector, PRODUCTION_CONNECTOR);
  assert.equal(parsed.functions[0].vpcConnectorEgressSettings, "ALL_TRAFFIC");
  assert.match(raw, /PRODUCTION ONLY/);
  assert.match(raw, /firebase\.staging\.json/);
});

test("staging config has no production reference and no VPC settings", () => {
  const { raw, parsed } = readConfig(ROOT, "firebase.staging.json");
  assert.doesNotMatch(raw, /burgonomics-prod/i);
  assert.doesNotMatch(raw, /projects\//);
  assert.equal("vpcConnector" in parsed.functions[0], false);
  assert.equal("vpcConnectorEgressSettings" in parsed.functions[0], false);
});

test("staging config parses and points at rule files that exist", () => {
  const { parsed } = readConfig(ROOT, "firebase.staging.json");
  assert.equal(parsed.firestore.rules, "firestore.rules");
  assert.equal(parsed.firestore.indexes, "firestore.indexes.json");
  assert.equal(parsed.storage.rules, "storage.rules");
  for (const file of [parsed.firestore.rules, parsed.firestore.indexes, parsed.storage.rules]) {
    assert.equal(existsSync(path.join(ROOT, file)), true, `missing ${file}`);
  }
  assert.ok(parsed.emulators && typeof parsed.emulators === "object");
});

// --- non-vacuity: each guard must actually fail on a broken config -----------

test("REGRESSION: a production connector in staging fails, even without a prod string elsewhere", () => {
  const fixture = makeFixture((root) => {
    const { parsed } = readConfig(root, "firebase.staging.json");
    parsed.functions[0].vpcConnector = PRODUCTION_CONNECTOR;
    parsed.functions[0].vpcConnectorEgressSettings = "ALL_TRAFFIC";
    writeConfig(root, "firebase.staging.json", parsed);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(problems.some((p) => /references burgonomics-prod/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /vpcConnector/.test(p)), problems.join("\n"));
  } finally {
    fixture.cleanup();
  }
});

test("REGRESSION: a prod reference hidden in a staging comment still fails", () => {
  const fixture = makeFixture((root) => {
    const file = path.join(root, "firebase.staging.json");
    const raw = readFileSync(file, "utf8").replace('"functions": [', `"//leak": "${PRODUCTION_CONNECTOR}",\n  "functions": [`);
    writeFileSync(file, raw);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(problems.some((p) => /references burgonomics-prod/.test(p)), problems.join("\n"));
  } finally {
    fixture.cleanup();
  }
});

test("REGRESSION: functions ignore/predeploy drift fails", () => {
  const fixture = makeFixture((root) => {
    const { parsed } = readConfig(root, "firebase.staging.json");
    parsed.functions[0].ignore.pop();
    parsed.functions[0].predeploy = ["echo nope"];
    writeConfig(root, "firebase.staging.json", parsed);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(problems.some((p) => /ignore list drift/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /predeploy build drift/.test(p)), problems.join("\n"));
  } finally {
    fixture.cleanup();
  }
});

test("REGRESSION: missing firestore/storage sections fail", () => {
  const fixture = makeFixture((root) => {
    const { parsed } = readConfig(root, "firebase.staging.json");
    delete parsed.firestore;
    delete parsed.storage;
    writeConfig(root, "firebase.staging.json", parsed);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(problems.some((p) => /missing firestore rules/.test(p)), problems.join("\n"));
  } finally {
    fixture.cleanup();
  }
});

test("REGRESSION: a production config with no resource reference fails (vacuous guard)", () => {
  const fixture = makeFixture((root) => {
    const { parsed } = readConfig(root, "firebase.json");
    delete parsed.functions[0].vpcConnector;
    delete parsed.functions[0].vpcConnectorEgressSettings;
    writeConfig(root, "firebase.json", parsed);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(problems.some((p) => /vacuous guard/.test(p)), problems.join("\n"));
  } finally {
    fixture.cleanup();
  }
});

test("a malformed staging config fails closed instead of passing", () => {
  const fixture = makeFixture((root) => writeFileSync(path.join(root, "firebase.staging.json"), "{ not json"));
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(problems.some((p) => /does not parse/.test(p)), problems.join("\n"));
  } finally {
    fixture.cleanup();
  }
});

// --- hosting header/CSP parity (round-7 findings W2-R7-F4/F5/F7) -------------

test("customer hosting CSP allows the Razorpay lumberjack beacon in both configs", () => {
  for (const name of ["firebase.json", "firebase.staging.json"]) {
    const { parsed } = readConfig(ROOT, name);
    const site = hostingByTarget(parsed).get("burgonomics-app");
    assert.ok(site, `${name}: burgonomics-app site`);
    const connectSrc = cspDirective(hostingCsp(site), "connect-src");
    assert.ok(
      connectSrc.includes("https://lumberjack.razorpay.com"),
      `${name}: connect-src must keep https://lumberjack.razorpay.com (the app shell's meta CSP allows it)`,
    );
  }
});

test("customer index.html connect-src origins are a subset of the hosting CSP", () => {
  const indexHtml = path.join(ROOT, "burgonomics-foundation-core/index.html");
  assert.ok(existsSync(indexHtml), "customer app checkout missing; cannot prove CSP parity");
  const html = readFileSync(indexHtml, "utf8");
  const meta = /http-equiv="Content-Security-Policy"[\s\S]*?content="([^"]+)"/i.exec(html);
  assert.ok(meta, "customer index.html has no meta Content-Security-Policy");
  const metaOrigins = cspDirective(meta[1], "connect-src").filter((token) => token.startsWith("https://"));
  assert.ok(metaOrigins.length > 0, "meta CSP declares no https connect-src origins");

  for (const name of ["firebase.json", "firebase.staging.json"]) {
    const { parsed } = readConfig(ROOT, name);
    const connectSrc = cspDirective(hostingCsp(hostingByTarget(parsed).get("burgonomics-app")), "connect-src");
    for (const origin of metaOrigins) {
      assert.ok(
        connectSrc.includes(origin),
        `${name}: hosting connect-src is missing ${origin} that the app shell's meta CSP allows`,
      );
    }
  }
});

/**
 * W21-R4-01: on the Partner web deployment the effective policy is the
 * INTERSECTION of the root firebase.json partner hosting header and the partner
 * app's index.html meta CSP. The partner repo guards that contract itself, but
 * its cross-repo branch skips unless ../firebase.json exists, and root CI never
 * ran it. This root-side check reads the partner checkout when present, so a
 * header edit (or a meta origin added without the header) turns `npm test` red.
 */
const PARTNER_RECAPTCHA_META_ORIGINS = Object.freeze({
  "script-src": ["https://www.google.com", "https://www.gstatic.com", "https://recaptcha.google.com"],
  "frame-src": ["https://www.google.com", "https://recaptcha.google.com"],
  "connect-src": ["https://www.google.com", "https://*.gstatic.com"],
});

/** CSP of the partner app shell's single meta tag (attribute order-insensitive). */
function partnerMetaCsp(html) {
  const tags = [...html.matchAll(/<meta\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)].map((match) => match[1]);
  const policies = tags
    .map((attrs) => ({ attrs, httpEquiv: /http-equiv\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] }))
    .filter((entry) => entry.httpEquiv?.toLowerCase() === "content-security-policy");
  assert.equal(policies.length, 1, "partner index.html must ship exactly one CSP meta tag");
  const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(policies[0].attrs);
  const policy = content?.[1] ?? content?.[2];
  assert.ok(policy, "partner CSP meta tag must carry a content attribute");
  return policy;
}

/** Problems where the root partner hosting header lacks a reCAPTCHA origin the partner meta sponsors. */
function partnerRecaptchaHeaderProblems(headerCsp, metaCsp) {
  const problems = [];
  for (const [directive, origins] of Object.entries(PARTNER_RECAPTCHA_META_ORIGINS)) {
    const metaSources = cspDirective(metaCsp, directive);
    const headerSources = cspDirective(headerCsp, directive);
    for (const origin of origins) {
      if (!metaSources.includes(origin)) {
        problems.push(`partner meta ${directive} no longer sponsors ${origin}; update this guard deliberately`);
      }
      if (!headerSources.includes(origin)) {
        problems.push(
          `root partner hosting ${directive} lacks ${origin}; the deployed policy is the header/meta intersection`,
        );
      }
    }
  }
  const headerConnect = cspDirective(headerCsp, "connect-src");
  for (const origin of PARTNER_RECAPTCHA_META_ORIGINS["connect-src"]) {
    if (!headerConnect.includes(origin)) {
      problems.push(`root partner hosting connect-src lacks ${origin}; the deployed policy is header ∩ meta`);
    }
  }
  return problems;
}

test("the root partner hosting CSP allows every reCAPTCHA origin the partner meta sponsors", (t) => {
  const partnerIndex = path.join(ROOT, "burgonomics-partner/index.html");
  if (!existsSync(partnerIndex)) {
    // A skip here silently retires the only guard that compares the deployed
    // root header with the partner shell's meta policy. CI checks the repo out,
    // so its absence is a broken lane, not an acceptable state.
    assert.fail(
      "partner checkout missing: the root partner hosting CSP cannot be compared (root CI checks the partner repo out)",
    );
  }
  const { parsed } = readConfig(ROOT, "firebase.json");
  const header = hostingCsp(hostingByTarget(parsed).get("burgonomics-partner"));
  const meta = partnerMetaCsp(readFileSync(partnerIndex, "utf8"));
  assert.deepEqual(partnerRecaptchaHeaderProblems(header, meta), []);

  // Negative fixtures: either side dropping an origin must fail.
  assert.ok(
    partnerRecaptchaHeaderProblems(header.replace("https://*.gstatic.com", ""), meta).length > 0,
    "dropping https://*.gstatic.com from the root header must be detected",
  );
  assert.ok(
    partnerRecaptchaHeaderProblems(header, meta.replace("https://www.google.com", "")).length > 0,
    "dropping an origin from the partner meta must be detected",
  );
});

/**
 * W23-R4-01: the partner guard's cross-repo test pins the complete meta-only
 * difference, but the root header was only checked for the reCAPTCHA subset
 * above. A header-only addition (a source the meta never names) or the removal
 * of a reviewed source could therefore ship green. This map is the reviewed
 * production header, directive by directive: changing it is a deliberate edit
 * to this guard, never a side effect.
 */
const PARTNER_HOSTING_CSP = Object.freeze({
  "default-src": ["'self'"],
  "script-src": [
    "'self'",
    "https://www.google.com",
    "https://recaptcha.google.com",
    "https://www.gstatic.com",
    "https://apis.google.com",
  ],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "https:"],
  "font-src": ["'self'", "data:"],
  "connect-src": [
    "'self'",
    "https://*.googleapis.com",
    "https://*.gstatic.com",
    "https://*.firebaseio.com",
    "wss://*.firebaseio.com",
    "https://*.cloudfunctions.net",
    "https://www.google.com",
  ],
  "frame-src": [
    "'self'",
    "https://www.google.com",
    "https://recaptcha.google.com",
    "https://*.firebaseapp.com",
  ],
  "frame-ancestors": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
});

/** Directive -> source tokens for a whole CSP string, keeping the FIRST occurrence (browser semantics). */
function cspDirectives(csp) {
  const map = new Map();
  for (const part of String(csp ?? "").split(";")) {
    const [directive, ...tokens] = part.trim().split(/\s+/).filter(Boolean);
    if (!directive) continue;
    const key = directive.toLowerCase();
    // A browser ignores a repeated directive after the first one; `Map.set`
    // would keep the last and audit a policy the browser never applies.
    if (!map.has(key)) map.set(key, tokens);
  }
  return map;
}

/** Directives repeated inside one policy, in order of their second occurrence. */
function duplicateCspDirectives(csp) {
  const seen = new Set();
  const duplicates = [];
  for (const part of String(csp ?? "").split(";")) {
    const directive = part.trim().split(/\s+/).filter(Boolean)[0]?.toLowerCase();
    if (!directive) continue;
    if (seen.has(directive)) duplicates.push(directive);
    seen.add(directive);
  }
  return duplicates;
}

/** Exact-map problems: a missing directive/source or an unreviewed addition. */
function partnerHostingCspProblems(csp, reviewed = PARTNER_HOSTING_CSP) {
  const actual = cspDirectives(csp);
  const problems = [];
  for (const directive of duplicateCspDirectives(csp)) {
    problems.push(`partner hosting CSP repeats ${directive}; a browser keeps only the first occurrence`);
  }
  for (const [directive, sources] of Object.entries(reviewed)) {
    const seen = actual.get(directive);
    if (!seen) {
      problems.push(`partner hosting CSP is missing ${directive}`);
      continue;
    }
    for (const source of sources) {
      if (!seen.includes(source)) problems.push(`partner hosting CSP ${directive} lost reviewed source ${source}`);
    }
    for (const source of seen) {
      if (!sources.includes(source)) problems.push(`partner hosting CSP ${directive} gained unreviewed source ${source}`);
    }
  }
  for (const directive of actual.keys()) {
    if (!(directive in reviewed)) problems.push(`partner hosting CSP gained unreviewed directive ${directive}`);
  }
  return problems;
}

test("the root partner hosting CSP is exactly the reviewed directive→source map", () => {
  const { parsed } = readConfig(ROOT, "firebase.json");
  const header = hostingCsp(hostingByTarget(parsed).get("burgonomics-partner"));
  assert.ok(header, "the partner hosting target must set a CSP header");
  assert.deepEqual(partnerHostingCspProblems(header), []);

  // Negative fixtures: a header-only addition (never in the partner meta), a
  // removed reviewed source, a dropped directive and an added directive.
  const added = header.replace("connect-src", "connect-src https://evil.example");
  assert.ok(
    partnerHostingCspProblems(added).some((p) => /connect-src gained unreviewed source https:\/\/evil\.example/.test(p)),
    partnerHostingCspProblems(added).join("\n"),
  );
  const removed = header.replace("https://*.gstatic.com", "");
  assert.ok(
    partnerHostingCspProblems(removed).some((p) => /connect-src lost reviewed source https:\/\/\*\.gstatic\.com/.test(p)),
    partnerHostingCspProblems(removed).join("\n"),
  );
  const droppedDirective = header.replace("frame-ancestors 'self'; ", "");
  assert.ok(
    partnerHostingCspProblems(droppedDirective).some((p) => /missing frame-ancestors/.test(p)),
    partnerHostingCspProblems(droppedDirective).join("\n"),
  );
  const extraDirective = `${header}; report-uri https://evil.example`;
  assert.ok(
    partnerHostingCspProblems(extraDirective).some((p) => /gained unreviewed directive report-uri/.test(p)),
    partnerHostingCspProblems(extraDirective).join("\n"),
  );

  // W24-R4-F02: a repeated directive is first-wins in the browser. The weak
  // first copy must be the one audited (and the repetition itself reported),
  // never the reviewed second copy.
  const duplicated = header.replace("connect-src", "connect-src https://evil.example; connect-src");
  assert.ok(
    partnerHostingCspProblems(duplicated).some((p) => /repeats connect-src/.test(p)),
    partnerHostingCspProblems(duplicated).join("\n"),
  );
  assert.ok(
    partnerHostingCspProblems(duplicated).some((p) => /connect-src gained unreviewed source https:\/\/evil\.example/.test(p)),
    partnerHostingCspProblems(duplicated).join("\n"),
  );
  assert.ok(
    partnerHostingCspProblems(duplicated).some((p) => /connect-src lost reviewed source 'self'/.test(p)),
    partnerHostingCspProblems(duplicated).join("\n"),
  );

  // The staging partner header is the same reviewed policy (the deploy-config
  // parity audit also requires prod/staging header equality).
  const staging = readConfig(ROOT, "firebase.staging.json").parsed;
  assert.deepEqual(partnerHostingCspProblems(hostingCsp(hostingByTarget(staging).get("burgonomics-partner"))), []);
});

test("cspDirectives keeps the first occurrence of a repeated directive, like a browser", () => {
  const csp = "connect-src https://evil.example; connect-src https://reviewed.example";
  assert.deepEqual(cspDirectives(csp).get("connect-src"), ["https://evil.example"]);
  assert.deepEqual(duplicateCspDirectives(csp), ["connect-src"]);
  assert.deepEqual(duplicateCspDirectives("connect-src https://a.example; img-src https://b.example"), []);
});

test("REGRESSION: a second CSP header on a hosting site is rejected, not silently ignored", () => {
  const fixture = makeFixture((root) => {
    for (const name of ["firebase.json", "firebase.staging.json"]) {
      const { parsed } = readConfig(root, name);
      const site = parsed.hosting.find((entry) => entry.target === "burgonomics-app");
      const rule = site.headers.find((entry) => entry.source === "/index.html");
      rule.headers.push({ key: "Content-Security-Policy", value: "default-src 'self'" });
      writeConfig(root, name, parsed);
    }
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(
      problems.some((p) => /hosting\[burgonomics-app\] ships 2 CSP headers/.test(p)),
      problems.join("\n"),
    );
    const { parsed } = readConfig(fixture.root, "firebase.json");
    assert.throws(
      () => hostingCsp(hostingByTarget(parsed).get("burgonomics-app")),
      /2 CSP headers are enforced/,
      "the single-value accessor must fail closed instead of auditing the first header",
    );
  } finally {
    fixture.cleanup();
  }
});

test("the assets immutable rule follows the catch-all so it is not dead config", () => {
  for (const name of ["firebase.json", "firebase.staging.json"]) {
    const { parsed } = readConfig(ROOT, name);
    for (const site of parsed.hosting ?? []) {
      const catchAll = ruleIndex(site, "**");
      const assets = ruleIndex(site, "/assets/**");
      assert.notEqual(catchAll, -1, `${name}: hosting[${site.target}] has no "**" header rule`);
      assert.notEqual(assets, -1, `${name}: hosting[${site.target}] has no /assets/** header rule`);
      assert.ok(
        assets > catchAll,
        `${name}: hosting[${site.target}] /assets/** must come AFTER "**" (last match wins)`,
      );
    }
  }
});

test("every hosting target revalidates its SPA shell and keeps /assets/** immutable", () => {
  for (const name of ["firebase.json", "firebase.staging.json"]) {
    const { parsed } = readConfig(ROOT, name);
    for (const site of parsed.hosting ?? []) {
      assert.deepEqual(hostingShellCacheProblems(name, site), [], hostingShellCacheProblems(name, site).join("\n"));
      assert.ok(
        ruleIndex(site, "/assets/**") > ruleIndex(site, "**"),
        `${name}: hosting[${site.target}] the immutable assets rule must follow the catch-all`,
      );
    }
  }
});

test("REGRESSION: dropping the partner catch-all no-cache fails the shell-cache guard", () => {
  const fixture = makeFixture((root) => {
    for (const name of ["firebase.json", "firebase.staging.json"]) {
      const { parsed } = readConfig(root, name);
      const site = parsed.hosting.find((entry) => entry.target === "burgonomics-partner");
      const rule = site.headers.find((entry) => entry.source === "**");
      rule.headers = rule.headers.filter((header) => header.key !== "Cache-Control");
      writeConfig(root, name, parsed);
    }
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    for (const name of ["production", "staging"]) {
      assert.ok(
        problems.some((p) =>
          new RegExp(`${name}: hosting\\[burgonomics-partner\\] "\\*\\*" rule must carry Cache-Control no-cache`).test(p),
        ),
        problems.join("\n"),
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test("REGRESSION: staging hosting ignore/headers/rewrites drift fails", () => {
  const fixture = makeFixture((root) => {
    const { parsed } = readConfig(root, "firebase.staging.json");
    const site = parsed.hosting.find((entry) => entry.target === "burgonomics-partner");
    site.ignore.pop();
    site.headers.find((rule) => rule.source === "**").headers.push({ key: "X-Staging-Only", value: "1" });
    site.rewrites[0].destination = "/staging.html";
    writeConfig(root, "firebase.staging.json", parsed);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    for (const key of ["ignore", "headers", "rewrites"]) {
      assert.ok(
        problems.some((p) => p.includes(`hosting[burgonomics-partner].${key} drift`)),
        `expected ${key} drift in:\n${problems.join("\n")}`,
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test("REGRESSION: an /assets/** rule placed before \"**\" fails the ordering guard", () => {
  const fixture = makeFixture((root) => {
    const { parsed } = readConfig(root, "firebase.json");
    const site = parsed.hosting.find((entry) => entry.target === "burgonomics-partner");
    const assets = site.headers.findIndex((rule) => rule.source === "/assets/**");
    const [rule] = site.headers.splice(assets, 1);
    site.headers.unshift(rule);
    writeConfig(root, "firebase.json", parsed);
    // Keep staging in parity so only the ordering guard fires.
    const staging = readConfig(root, "firebase.staging.json").parsed;
    const stagingSite = staging.hosting.find((entry) => entry.target === "burgonomics-partner");
    const stagingAssets = stagingSite.headers.findIndex((rule) => rule.source === "/assets/**");
    const [stagingRule] = stagingSite.headers.splice(stagingAssets, 1);
    stagingSite.headers.unshift(stagingRule);
    writeConfig(root, "firebase.staging.json", staging);
  });
  try {
    const { problems } = auditDeployConfigs(fixture.root);
    assert.ok(
      problems.some((p) => /assets\/\*\* rule precedes/.test(p)),
      problems.join("\n"),
    );
  } finally {
    fixture.cleanup();
  }
});

/**
 * W3-R7-F7: `.firebaserc` defaults to staging, so a bare `firebase deploy`
 * ships production work to the staging project. The guard below used to read
 * four hand-listed files and only lines that START with the command — the
 * runbook's "Still open" item wrapped it in parentheses
 * (`firebase deploy --only` / `firestore`), which slipped through. Scope is now
 * every root *.md plus client-handover/**, and two command shapes are read:
 *
 *   1. fenced code-block commands, joined across `\` continuations;
 *   2. imperative prose instructions ("0. Deploy … (`firebase deploy …`)",
 *      including sequencing lead-ins such as "Then", "Next" or "To deploy").
 *
 * A mention inside a description or a warning ("a bare `firebase deploy` ships
 * production work to staging") is prose, not a command, and must not fail.
 */
const DEPLOY_CALL = /\b(?:npx\s+)?(?:firebase-tools|firebase)\s+deploy\b/;
/** Imperative/sequencing lead-ins that introduce a copy-paste command. */
const PROSE_DEPLOY_LEAD =
  /^(?:Deploy|Redeploy|Run|Re-run|Execute|Then|Next|Finally|Afterwards|After that|To deploy)(?:\s|:|,|$)/i;
/** Fenced command lines, including the npx spellings the docs actually use. */
const FENCE_DEPLOY = /^\s*(?:\$\s+)?(?:sudo\s+)?(?:npx\s+)?(?:firebase-tools|firebase)\s+deploy\b/;

/**
 * The project a deploy command names: `--project X` or the short `-P X`
 * spelling. A config without a project (or vice versa) is a bare deploy.
 */
function deployTarget(statement) {
  const config = /--config\s+([^\s`"']+)/.exec(statement)?.[1];
  const project = /--project\s+([^\s`"']+)/.exec(statement)?.[1] ?? /(?:^|\s)-P\s*([^\s`"']+)/.exec(statement)?.[1];
  return { config: config ? path.basename(config) : undefined, project };
}

const PROD_PROJECT_NAMES = new Set(["burgonomics-prod", "production"]);
const STAGING_PROJECT_NAMES = new Set(["burgonomics-7faa8", "staging", "default"]);
const PROD_CONFIG = "firebase.json";
const STAGING_CONFIG = "firebase.staging.json";

/**
 * W5-R7-F2: naming a project without a config is still ambiguous (`.firebaserc`
 * supplies the default project; the config supplies the VPC connector). Naming
 * the wrong pair is worse: `firebase.json` + `burgonomics-7faa8` borrows the
 * production VPC connector for a staging deploy, and `firebase.staging.json` +
 * `burgonomics-prod` strips production's connector.
 */
function deployTargetProblems(statement) {
  const { config, project } = deployTarget(statement);
  if (!config || !project) return ["lacks --config/--project"];
  const problems = [];
  if (config === PROD_CONFIG && STAGING_PROJECT_NAMES.has(project)) {
    problems.push(`production config firebase.json targets staging project ${project}`);
  }
  if (config === STAGING_CONFIG && PROD_PROJECT_NAMES.has(project)) {
    problems.push(`staging config firebase.staging.json targets production project ${project}`);
  }
  return problems;
}

/**
 * Gitignored, local-only handover worksheet (credentials + vendor URLs). It is
 * never committed or reviewed, so it is not an operator doc this guard can
 * police; CI checkouts do not contain it at all.
 */
const LOCAL_ONLY_DOCS = new Set(["CLIENT_HANDOVER_AND_KEYS.md"]);

/** Root-level *.md, client-handover/**, functions/README.md, docs/** and references/**. */
function markdownFiles(root) {
  const tracked = trackedMarkdown(root);
  const found = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
      if (tracked && !tracked.has(entry.name)) continue;
      found.add(path.join(root, entry.name));
    }
  }
  const walk = (rel) => {
    const dir = path.join(root, rel);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = path.posix.join(rel, entry.name);
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(childRel);
      else if (entry.name.endsWith(".md")) {
        if (tracked && !tracked.has(childRel)) continue;
        found.add(full);
      }
    }
  };
  walk("client-handover");
  walk("docs");
  walk("references");
  const functionsReadme = path.join(root, "functions/README.md");
  if (existsSync(functionsReadme) && (!tracked || tracked.has("functions/README.md"))) {
    found.add(functionsReadme);
  }
  return [...found].sort();
}

/** Problems for one document; exported via the fixture tests below. */
function bareDeployProblems(name, text) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (!FENCE_DEPLOY.test(line)) continue;
      let statement = line.trim();
      let next = i;
      while (/\\\s*$/.test(statement) && next + 1 < lines.length) {
        next += 1;
        statement += ` ${lines[next].trim()}`;
      }
      const targetProblems = deployTargetProblems(statement);
      if (targetProblems.length) {
        problems.push(
          `${name}:${i + 1} fenced deploy command ${targetProblems.join("; ")}: ${statement.slice(0, 160)}`,
        );
      }
      continue;
    }
    // Prose: only an imperative instruction is a copy-paste command.
    const lead = line
      .replace(/^\s*(?:[-*>]\s+|\d+[.)]\s+)+/, "")
      .replace(/^[*_]{1,3}/, "")
      .trim();
    if (!PROSE_DEPLOY_LEAD.test(lead)) continue;
    if (!DEPLOY_CALL.test(line)) continue;
    let statement = line.trim();
    let next = i;
    while (!/[.:;]\s*$/.test(statement) && next + 1 < lines.length && lines[next + 1].trim() !== "") {
      next += 1;
      statement += ` ${lines[next].trim()}`;
    }
    const targetProblems = deployTargetProblems(statement);
    if (!targetProblems.length) continue;
    problems.push(
      `${name}:${i + 1} prose deploy instruction ${targetProblems.join("; ")}: ${statement.slice(0, 160)}`,
    );
  }
  return problems;
}

test("every documented deploy command names --config and --project (root + docs + references)", () => {
  const files = markdownFiles(ROOT);
  assert.ok(files.length >= 20, `expected the operator docs to be scanned, found ${files.length}`);
  const problems = files.flatMap((file) =>
    bareDeployProblems(path.relative(ROOT, file).replace(/\\/g, "/"), readFileSync(file, "utf8")),
  );
  assert.deepEqual(problems, [], `bare firebase deploy found:\n${problems.join("\n")}`);
});

test("REGRESSION: a bare deploy in a fenced block or an imperative sentence fails", () => {
  const doc = [
    "Deploy the rules:",
    "",
    "```bash",
    "firebase deploy --only firestore",
    "```",
    "",
    "0. Deploy `firestore.rules` (`firebase deploy --only",
    "   firestore`) before the next order arrives.",
    "",
    "Then run `firebase deploy --only hosting` from the repo root.",
    "To deploy, run `firebase deploy --only functions`.",
  ].join("\n");
  const problems = bareDeployProblems("fixture.md", doc);
  assert.equal(problems.length, 4, problems.join("\n"));
});

test("an explanatory mention of a bare firebase deploy is prose, not a command", () => {
  const doc = [
    "A bare `firebase deploy` ships production work to staging, so never run it.",
    "",
    "**`firebase deploy --only functions:api` ships the WHOLE functions bundle.**",
    "",
    "> `firebase deploy` reports indexes as deployed while their builds are still running.",
  ].join("\n");
  assert.deepEqual(bareDeployProblems("fixture.md", doc), []);
});

/**
 * W5-R7-F2: the guard used to know only the `firebase deploy` spelling and only
 * `--project`. The docs (and `functions/README.md`) use `npx firebase-tools
 * deploy`, `npx firebase deploy` and `-P <alias>`, with a project but no
 * `--config` — which is exactly the ambiguous shape (prod VPC config implied by
 * `.firebaserc` while the project is staging). Both the flagless and the
 * wrong-pair shapes must fail.
 */
test("REGRESSION: npx/-P deploy spellings without --config fail", () => {
  const doc = [
    "```bash",
    "npx firebase-tools deploy --only functions --project burgonomics-7faa8",
    "npx firebase deploy --only firestore",
    "```",
  ].join("\n");
  const problems = bareDeployProblems("fixture.md", doc);
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.ok(problems.every((problem) => problem.includes("lacks --config/--project")), problems.join("\n"));
});

test("REGRESSION: a project named with the wrong config fails", () => {
  const prodConfigStagingProject = bareDeployProblems(
    "fixture.md",
    "```bash\nnpx firebase-tools deploy --config firebase.json --project burgonomics-7faa8 --only functions\n```",
  );
  assert.equal(prodConfigStagingProject.length, 1, prodConfigStagingProject.join("\n"));
  assert.match(prodConfigStagingProject[0], /production config firebase\.json targets staging project burgonomics-7faa8/);

  const stagingConfigProdProject = bareDeployProblems(
    "fixture.md",
    "```bash\nnpx firebase-tools deploy --config firebase.staging.json -P production --only functions\n```",
  );
  assert.equal(stagingConfigProdProject.length, 1, stagingConfigProdProject.join("\n"));
  assert.match(stagingConfigProdProject[0], /staging config firebase\.staging\.json targets production project production/);

  // The canonical pairs stay green, including the short -P alias.
  assert.deepEqual(
    bareDeployProblems(
      "fixture.md",
      [
        "```bash",
        "npx firebase-tools deploy --config firebase.json -P production --only functions",
        "npx firebase-tools deploy --config firebase.staging.json --project burgonomics-7faa8 --only functions",
        "```",
      ].join("\n"),
    ),
    [],
  );
});

// --- factory-configuration truth (W3-R7-F2 / F3) -----------------------------

/**
 * W3-R7-F2: the runtime has no `defineSecret`, no `runWith({ secrets })` and no
 * Secret Manager binding — `functions/src/config/env.ts` reads plain
 * `process.env`, and the CLI injects `functions/.env` at deploy time. A doc
 * that points an operator at "Secret Manager" sends them to a vault the code
 * never reads.
 */
const SERVER_SECRET_KEYS = [
  "RAZORPAY_KEY_SECRET",
  "PETPOOJA_APP_KEY",
  "PETPOOJA_APP_SECRET",
  "PORTER_API_KEY",
  "BORZO_API_KEY",
  "SHADOWFAX_API_KEY",
];

function secretTargetProblems(doc) {
  const problems = [];
  const rows = doc.split(/\r?\n/).filter((line) => /^\|\s*`[A-Z0-9_]+`\s*\|/.test(line));
  for (const key of SERVER_SECRET_KEYS) {
    const row = rows.find((line) => line.includes(`\`${key}\``));
    if (!row) {
      problems.push(`${key}: no environment-variable table row`);
      continue;
    }
    const target = (row.split("|")[2] ?? "").trim();
    if (/secret manager/i.test(target)) {
      problems.push(`${key}: documented as Secret Manager, but the runtime reads dotenv (no defineSecret)`);
    }
    if (!/functions\/\.env/.test(target)) {
      problems.push(`${key}: target is not functions/.env`);
    }
  }
  const razorpay = rows.find((line) => line.includes("`RAZORPAY_KEY_SECRET`")) ?? "";
  if (/\broute\b/i.test(razorpay)) problems.push("RAZORPAY_KEY_SECRET still describes the retired Route API");
  if (!/no\s+`?defineSecret`?/i.test(doc)) {
    problems.push("the doc must state that the bundle has no defineSecret binding");
  }
  return problems;
}

test("server secrets are documented as dotenv-injected, never as Secret Manager", () => {
  const doc = readFileSync(path.join(ROOT, "_config/deployment_strategy.md"), "utf8");
  const problems = secretTargetProblems(doc);
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W4-R7-F3: the runtime is dotenv-only (no `defineSecret`, no
 * `runWith({ secrets })`, no Secret Manager binding). The operator docs below
 * used to send an operator to Secret Manager for the production keys, i.e. to a
 * vault the code never reads. A vault mention may survive only beside an
 * explicit negation/retirement note.
 */
const SECRET_VAULT_DOCS = [
  "PRODUCTION_HANDOFF.md",
  "references/backend_upgrade_spec.md",
  "RELEASE_AND_INTEGRATION_GUIDE.md",
];
const VAULT_WORD = /secret\s+manager|definesecret|runwith\(\s*\{\s*secrets/i;
const VAULT_NEGATION =
  /\b(?:no|not|never|without|retired|removed|absent|unbound|none)\b|does\s+not|doesn't|isn't|aren't/i;

function secretVaultProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!VAULT_WORD.test(line)) return;
    if (VAULT_NEGATION.test(line)) return;
    problems.push(
      `${name}:${index + 1} prescribes Secret Manager/defineSecret for runtime secrets: ${line.trim().slice(0, 160)}`,
    );
  });
  return problems;
}

test("operator docs name dotenv injection, not a Secret Manager vault", () => {
  const problems = SECRET_VAULT_DOCS.flatMap((doc) =>
    secretVaultProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a doc that stores production keys in Secret Manager fails the vault guard", () => {
  const problems = secretVaultProblems(
    "fixture.md",
    "2. **Secret Provisioning**: Store production keys in Secret Manager (`defineSecret`).",
  );
  assert.equal(problems.length, 1, problems.join("\n"));
  // A negation/retirement note keeps the explanatory mention legal.
  assert.deepEqual(
    secretVaultProblems(
      "fixture.md",
      "The bundle has no `defineSecret` and no Secret Manager binding; values come from `functions/.env`.",
    ),
    [],
  );
});

test("REGRESSION: a Secret Manager target for a server key fails the secret-target guard", () => {
  const doc = readFileSync(path.join(ROOT, "_config/deployment_strategy.md"), "utf8").replace(
    /\| `RAZORPAY_KEY_SECRET` \| `functions\/\.env` \|/,
    "| `RAZORPAY_KEY_SECRET` | Secret Manager |",
  );
  const problems = secretTargetProblems(doc);
  assert.ok(problems.some((p) => /Secret Manager/.test(p)), problems.join("\n"));
});

/**
 * W3-R7-F3: the factory configuration still prescribed Porter dispatch, Razorpay
 * Route splits/linked accounts and a Grill Coins loyalty ledger. All three are
 * retired (Route 2026-11-30, loyalty 2026-11-20, Porter replaced by
 * Borzo/Shadowfax/in-house). The words may survive only next to a retirement
 * note — never as the current architecture.
 */
const RETIRED_CAPABILITY_DOCS = [
  "_config/architecture_overview.md",
  "_config/project_context.md",
  "README.md",
  // W6-R7-F3/F4/F6: the WhatsApp handover, the workspace entrypoints and the
  // backend README still sold Route linked accounts, Porter dispatch and a
  // Grill-Coins loyalty programme as current capabilities.
  "CONTEXT.md",
  "AGENTS.md",
  "functions/README.md",
  "client-handover/FINAL_WHATSAPP_MESSAGE.md",
  // W8-R7-F3: the reference specs implementers build from — the checkout still
  // showed a Grill Coins row, rbac.md granted customers Grill Coins, and the
  // retired Porter/Route rails must stay labelled wherever they appear.
  "references/ui_ux_spec.md",
  "references/rbac.md",
  "references/petpooja_pos.md",
  // W14-R7-F08: the store-submission Data Safety/processor lists still named
  // Porter as a live courier/processor after its 2026-10-22 retirement. The
  // guide is paste-ready operator copy, so retired names must stay labelled.
  "STORE_SUBMISSION_GUIDE.md",
  // W15-R7-F16: the release-status brand ask still listed "Route IDs" as an
  // input months after Route was retired (2026-11-30).
  "RELEASE_STATUS_2026-12-09.md",
  // W22-R7-F01: the session report still said per-order Route transfers "need
  // Route activation plus a linked account/KYC per branch" after the retirement.
  "SESSION-REPORT-20261129.md",
];
const RETIREMENT_NOTE = /\b(retired|retirement|decommission\w*|no longer|legacy|historical|not part of|replaced by|sunset)\b/i;

function retiredCapabilityProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    // `Route` (capital, the Razorpay rail) is case-sensitive: a plain HTTP
    // `route`/`routing` is ordinary vocabulary, not the retired split rail.
    const mentionsRetired =
      /\b(Porter|loyalty|Grill\s?Coins)\b/i.test(line) || /\bRoute\b/.test(line);
    if (!mentionsRetired) return;
    if (RETIREMENT_NOTE.test(line)) return;
    problems.push(`${name}:${index + 1} states a retired capability as current: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("factory config names retired capabilities only as retired", () => {
  const problems = RETIRED_CAPABILITY_DOCS.flatMap((doc) =>
    retiredCapabilityProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W22-R7-F04: the GST-inclusive commission formula (`netFood / 1.05`) was
 * superseded on 2026-12-16 by the GST-exclusive pricing model. An unlabelled
 * /1.05 reads as the current formula, so every mention must carry a legacy
 * label ("GST-inclusive", "legacy", "superseded" or "historical").
 */
test("every /1.05 commission mention in the changelog is labelled legacy", () => {
  const problems = [];
  readFileSync(path.join(ROOT, "references", "changelog.md"), "utf8")
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (!/1\.05/.test(line)) return;
      if (/\b(?:legacy|superseded|historical|GST-inclusive)\b/i.test(line)) return;
      problems.push(`references/changelog.md:${index + 1} unlabelled /1.05 formula: ${line.trim().slice(0, 140)}`);
    });
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W8-R7-F4: the demo presentation script still taught `#FF6600` (light) and
 * `#CC5200` (dark) as the 10% accent, while `_config/design_system.md` ships
 * `--accent: #C2410C` (the only orange a white CTA label can sit on: 5.18:1).
 * A deck that shows the old hexes teaches the next designer the
 * contrast-failing pair. The script must quote the token, and any legacy hex
 * may appear only for its documented ring/gradient/graphics-only role.
 */
test("the demo script quotes the shipped --accent token, not the retired orange pair", () => {
  const design = readFileSync(path.join(ROOT, "_config", "design_system.md"), "utf8");
  const accent = /`--accent`\s*\|\s*`(#[0-9A-Fa-f]{6})`/.exec(design)?.[1];
  assert.ok(accent, "design_system.md must define the --accent token");
  assert.equal(accent.toUpperCase(), "#C2410C", "the accent token under test moved; update this guard");

  const script = readFileSync(path.join(ROOT, "references", "demo_presentation_script.md"), "utf8");
  const slideAt = script.indexOf("Slide 5");
  const slide = script.slice(slideAt, script.indexOf("Slide 6", slideAt));
  assert.ok(slideAt !== -1 && slide.length > 0, "Slide 5 (design system) missing");
  assert.ok(
    slide.includes(`\`${accent}\``),
    `Slide 5 must quote the shipped ${accent} accent token`,
  );
  for (const line of slide.split(/\r?\n/)) {
    if (/#FF6600/i.test(line) && !/graphics-only|never text|brand mark/i.test(line)) {
      assert.fail(`Slide 5 presents #FF6600 without its graphics-only role: ${line.trim()}`);
    }
    if (/#CC5200/i.test(line) && !/ring|gradient/i.test(line)) {
      assert.fail(`Slide 5 presents #CC5200 without its ring/gradient role: ${line.trim()}`);
    }
  }
});

/**
 * R7-2: the demo script told the presenter to sign in as the "seeded
 * demo_user_001", but no seed script or user by that name ships in this repo.
 * A phantom fixture is worse than none: the presenter hunts for an account
 * that cannot exist. The line may name it only as absent.
 */
test("the demo script never claims a seeded demo user that does not ship", () => {
  const script = readFileSync(path.join(ROOT, "references", "demo_presentation_script.md"), "utf8");
  script.split(/\r?\n/).forEach((line, index) => {
    if (!/demo_user_001/.test(line)) return;
    assert.match(
      line,
      /\b(?:no|not|never)\b/i,
      `references/demo_presentation_script.md:${index + 1} claims a seeded demo_user_001 that does not ship: ${line.trim()}`,
    );
  });
  assert.match(script, /any available demo account/i, "the script must tell the presenter what to use instead");
});

test("REGRESSION: a deck still teaching #FF6600 as the accent fails the token guard", () => {
  const stale = "### Slide 5 — Design System\n- Light Mode: `#FF6600` Vibrant Orange (10%).\n### Slide 6";
  const accent = "#C2410C";
  const problems = [];
  for (const line of stale.split("\n")) {
    if (/#FF6600/i.test(line) && !/graphics-only|never text|brand mark/i.test(line)) {
      problems.push("retired accent taught as current");
    }
  }
  assert.ok(!stale.includes(`\`${accent}\``), "fixture must not carry the shipped token");
  assert.deepEqual(problems, ["retired accent taught as current"]);
});

test("REGRESSION: a current Porter/Route/loyalty claim fails the retirement guard", () => {
  const doc = [
    "- **Logistics**: Porter API (real-time bike courier quotes & dispatch).",
    "- **Payment Gateway**: Razorpay PG + Razorpay Route (automated royalty splits).",
    "- Earn loyalty points on every order.",
  ].join("\n");
  assert.equal(retiredCapabilityProblems("fixture.md", doc).length, 3);
  // "Router" is a package name, not the Razorpay Route rail; a lowercase HTTP
  // route is ordinary vocabulary.
  assert.deepEqual(retiredCapabilityProblems("fixture.md", "- Built with TanStack Router."), []);
  assert.deepEqual(retiredCapabilityProblems("fixture.md", "- Every protected route requires a Bearer token."), []);
});

/**
 * W30-R7-2: the shipped customer typography is the styles.css role mapping:
 * `--font-sans: Inter` (body/labels/buttons/prices), `--font-display: Montserrat`
 * (every heading, weight 700) and `--font-brand: MonstroSolid` (the wordmark
 * only, `.type-brand-heading`/`.brand-wordmark`). The design docs still said
 * MonstroSolid carried headings and Montserrat was the UI face.
 */
function monstroSolidClaimProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/MonstroSolid/i.test(line)) return;
    // Naming the wordmark (or its classes) is the only honest use; preserving
    // the MonstroSolid font asset is a licence statement, not a role claim.
    if (/\bwordmark\b|\bbrand mark\b|type-brand-heading|brand-wordmark|MonstroSolid\s+(?:font\s+)?assets?/i.test(line)) return;
    problems.push(`${name}:${index + 1} assigns MonstroSolid beyond the wordmark: ${line.trim().slice(0, 160)}`);
  });
  return problems;
}

function fontVariableMappingProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    // Judge each semicolon-separated clause: a correct mapping in the previous
    // clause must not hide (or trip) the next one.
    for (const clause of line.split(";")) {
      const wrongDisplay = /--font-display[^\n]{0,40}MonstroSolid|MonstroSolid[^\n]{0,40}--font-display/i.test(clause);
      const wrongSans = /--font-sans[^\n]{0,40}Montserrat|Montserrat[^\n]{0,40}--font-sans/i.test(clause);
      if (!wrongDisplay && !wrongSans) continue;
      problems.push(`${name}:${index + 1} maps a font variable to the wrong face: ${clause.trim().slice(0, 160)}`);
    }
  });
  return problems;
}

test("design docs state the shipped customer typography roles", () => {
  const styles = readFileSync(path.join(ROOT, "burgonomics-foundation-core/src/styles.css"), "utf8");
  // The docs must describe the mapping the stylesheet actually ships.
  assert.match(styles, /--font-sans:\s*"Inter"/);
  assert.match(styles, /--font-display:\s*"Montserrat"/);
  assert.match(styles, /--font-brand:\s*"MonstroSolid"/);
  const brandUsers = [...styles.matchAll(/^\.type-[\w-]+[^{]*\{[^}]*var\(--font-brand\)/gm)].map(
    (match) => match[0].split("{")[0].trim(),
  );
  assert.deepEqual(brandUsers, [".type-brand-heading"], "only the wordmark class may use --font-brand");

  // The role split itself: every heading role is Montserrat 700; body, labels,
  // buttons, captions and prices are Inter.
  const cssBlock = (cls) => new RegExp(`\\.${cls}\\s*\\{[^}]*\\}`, "s").exec(styles)?.[0] ?? "";
  for (const cls of [
    "type-hero",
    "type-display",
    "type-display-large",
    "type-display-medium",
    "type-headline-large",
    "type-headline-medium",
    "type-title-large",
    "type-title",
    "type-title-medium",
    "type-subheading",
  ]) {
    assert.match(cssBlock(cls), /font-family:\s*var\(--font-display\)/, `.${cls} must use Montserrat`);
    assert.match(cssBlock(cls), /font-weight:\s*700/, `.${cls} must be weight 700`);
  }
  for (const cls of ["type-body-large", "type-body", "type-label-large", "type-caption", "type-button", "type-price"]) {
    assert.match(cssBlock(cls), /font-family:\s*var\(--font-sans\)/, `.${cls} must use Inter`);
  }
  assert.match(cssBlock("type-brand-heading"), /font-weight:\s*400/, "the wordmark is a single 400-weight face");

  for (const doc of ["_config/design_system.md", "references/ui_ux_spec.md", "stages/08_menu/CONTEXT.md"]) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.deepEqual(monstroSolidClaimProblems(doc, text), [], monstroSolidClaimProblems(doc, text).join("\n"));
    assert.deepEqual(fontVariableMappingProblems(doc, text), [], fontVariableMappingProblems(doc, text).join("\n"));
    assert.match(text, /Montserrat/, `${doc} must name Montserrat for heading roles`);
    assert.match(text, /\b700\b/, `${doc} must state the 700 heading weight`);
    assert.match(text, /Inter/, `${doc} must name Inter for body/UI text`);
  }

  // Non-vacuity: the stale claims fail, the shipped mapping passes.
  assert.equal(monstroSolidClaimProblems("fixture.md", "MonstroSolid for brand/page/section headings.").length, 1);
  assert.deepEqual(monstroSolidClaimProblems("fixture.md", "MonstroSolid is the BURGONOMICS wordmark only."), []);
  assert.equal(fontVariableMappingProblems("fixture.md", "Display face: MonstroSolid (`--font-display`).").length, 1);
  assert.equal(fontVariableMappingProblems("fixture.md", "UI face: Montserrat (`--font-sans`).").length, 1);
  assert.deepEqual(
    fontVariableMappingProblems("fixture.md", "Heading face: Montserrat (`--font-display`); UI face: Inter (`--font-sans`)."),
    [],
  );

  // Regression fixture for stages/08_menu/CONTEXT.md: its superseded role line
  // ("MonstroSolid brand/headings ... regular Montserrat content") must fail,
  // while the shipped role line passes.
  const staleContextRoles =
    "MonstroSolid brand/headings, bold Montserrat subheads, regular Montserrat content.";
  assert.equal(monstroSolidClaimProblems("stages/08_menu/CONTEXT.md", staleContextRoles).length, 1);
  assert.equal(
    fontVariableMappingProblems("stages/08_menu/CONTEXT.md", "Content face: Montserrat (`--font-sans`).").length,
    1,
  );
  const shippedContextRoles =
    "MonstroSolid is the BURGONOMICS wordmark only; Montserrat 700 carries every heading (`--font-display`); Inter carries body content (`--font-sans`).";
  assert.deepEqual(monstroSolidClaimProblems("stages/08_menu/CONTEXT.md", shippedContextRoles), []);
  assert.deepEqual(fontVariableMappingProblems("stages/08_menu/CONTEXT.md", shippedContextRoles), []);
});

/**
 * W5-R7-F11 / W6-R7-F5: the entrypoint docs used absolute
 * `file:///c:/Users/operator/...` links (broken for every other operator and the
 * Git host). Every markdown link in the entrypoint set must be relative to its
 * own file and resolve to a tracked path. The local-only, gitignored
 * CLIENT_HANDOVER_AND_KEYS.md is not part of the set.
 */
function entrypointDocs(root) {
  const docs = ["README.md", "functions/README.md", "AGENTS.md", "GEMINI.md", "CONTEXT.md", "functions/AGENTS.md"];
  const configDir = path.join(root, "_config");
  if (existsSync(configDir)) {
    for (const entry of readdirSync(configDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) docs.push(`_config/${entry.name}`);
    }
  }
  // W7-R7-F7: the two app repos carry their own Layer-0 entrypoint. Their links
  // are relative to THAT repo (`../GEMINI.md` from
  // `burgonomics-foundation-core/AGENTS.md`), not to the shared tree root, and
  // they used to be absolute `file:///c:/Users/operator/...` URLs. They are checked
  // out as siblings by root-guards.yml, so they are part of the same guard; a
  // missing checkout skips them, an existing one is policed.
  for (const app of ["burgonomics-foundation-core", "burgonomics-partner"]) {
    if (existsSync(path.join(root, app, "AGENTS.md"))) docs.push(`${app}/AGENTS.md`);
  }
  return docs;
}

/**
 * Inline code spans are not links. `references/verification/8.1-ios.md` records a
 * PowerShell cast as `` `[xml](Get-Content -Raw …Info.plist)` ``, which the link
 * regex would otherwise read as a markdown link to a file called `Get-Content`.
 */
function withoutInlineCode(text) {
  return text.replace(/`[^`\n]*`/g, (span) => " ".repeat(span.length));
}

function docLinkProblems(doc, text, root) {
  const problems = [];
  if (/file:\/\/\//i.test(text)) problems.push(`${doc}: absolute file:/// link is back`);
  const targets = [...withoutInlineCode(text).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map((match) =>
    match[1].trim(),
  );
  for (const raw of targets) {
    if (/^(?:https?:|mailto:|#)/i.test(raw)) continue;
    const target = decodeURI(raw.split("#")[0]);
    if (!target) continue;
    if (!existsSync(path.resolve(root, path.dirname(doc), target))) {
      problems.push(`${doc}: link target does not exist: ${raw}`);
    }
  }
  return problems;
}

test("entrypoint docs use relative links that resolve (no file:// URLs)", () => {
  const problems = entrypointDocs(ROOT).flatMap((doc) =>
    docLinkProblems(doc, readFileSync(path.join(ROOT, doc), "utf8"), ROOT),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an absolute or dangling entrypoint link fails the guard", () => {
  const doc = [
    "- **Rules**: See [GEMINI.md](file:///c:/Users/operator/Desktop/Burgonomics/GEMINI.md)",
    "- **Router**: See [CONTEXT.md](CONTEXT.md)",
    "- **Missing**: See [gone.md](gone/missing.md)",
  ].join("\n");
  const problems = docLinkProblems("AGENTS.md", doc, ROOT);
  assert.ok(problems.some((p) => /file:\/\/\//.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /does not exist: gone\/missing\.md/.test(p)), problems.join("\n"));
});

/**
 * W7-R7-F7: the guard now covers the two app-repo entrypoints too. Their links
 * resolve from the app repo root (`../GEMINI.md`), not from the shared tree
 * root, so the same file:/// and dangling-target rules apply on a different
 * base path.
 */
test("app-repo entrypoints resolve links from their own repo root, never file:///", () => {
  const appDoc = "burgonomics-foundation-core/AGENTS.md";
  assert.deepEqual(
    docLinkProblems(appDoc, "- **Rules**: See [GEMINI.md](../GEMINI.md)", ROOT),
    [],
    "a repo-relative parent link must resolve",
  );
  const problems = docLinkProblems(
    appDoc,
    "- **Rules**: See [GEMINI.md](file:///c:/Users/operator/Desktop/Burgonomics/GEMINI.md)",
    ROOT,
  );
  assert.ok(problems.some((p) => /file:\/\/\//.test(p) && p.startsWith(appDoc)), problems.join("\n"));
  // A link that only exists at the tree root does not resolve from the app root.
  assert.ok(
    docLinkProblems(appDoc, "- **Router**: See [CONTEXT.md](CONTEXT.md)", ROOT).some((p) =>
      /does not exist: CONTEXT\.md/.test(p),
    ),
    "a tree-root-relative link must not pass from the app root",
  );
});

/**
 * W9-R7-F4: `CODEBASE_IMPROVEMENT_REPORT.md` linked four deleted targets
 * (`functions/src/modules/porter/bookingService.ts`,
 * `functions/src/modules/petpooja/petpooja.service.ts`, the customer app's
 * `src/utils/deviceInfo.ts`). A dead relative link is a broken instruction, so
 * every relative markdown link in the shipped root/docs/references set must
 * resolve. The tracked archive is exempt here (its paths are historical plain
 * text, held only to the file:/// ban above).
 */
test("every relative markdown link in the shipped markdown set resolves", () => {
  const files = shippedMarkdown(ROOT).filter((rel) => !rel.startsWith("_archive/"));
  assert.ok(files.length >= 20, `expected the shipped markdown set, found ${files.length}`);
  const problems = files.flatMap((rel) =>
    docLinkProblems(rel, readFileSync(path.join(ROOT, rel), "utf8"), ROOT),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a markdown link to a deleted file fails, an inline code span does not", () => {
  const stale = [
    "- [bookingService.ts](functions/src/modules/porter/bookingService.ts) (deleted)",
    "| Info.plist well-formed | `[xml](Get-Content -Raw …Info.plist)` | OK |",
  ].join("\n");
  const problems = docLinkProblems("CODEBASE_IMPROVEMENT_REPORT.md", stale, ROOT);
  assert.ok(
    problems.some((p) => /does not exist: functions\/src\/modules\/porter\/bookingService\.ts/.test(p)),
    problems.join("\n"),
  );
  assert.deepEqual(
    problems.filter((p) => /Get-Content/.test(p)),
    [],
    "a PowerShell cast inside an inline code span is not a link",
  );
});

/**
 * W8-R7-F5 (extended by W9-R7-F1): root `AGENTS.md` and `GEMINI.md` both
 * prescribed `npx tsc --noEmit ; npx vitest run ; npm run build` as a *root*
 * gate. The root package has no tsconfig and no build script, so the documented
 * gate could never pass where it was written. Each package owns its commands
 * now; this guard extracts every fenced npm command and proves the script
 * exists in the package it names (root or `--prefix <dir>`).
 *
 * W9-R7-F1 also covers `stages/**\/CONTEXT.md`: all twelve build contracts
 * carried the same impossible `&&` gate (and `&&` does not even run on
 * PowerShell 5.1). Each stage's `## N. Verify` section must list one
 * package-prefixed command per line, name the functions and partner lanes, and
 * carry both a test and a build lane.
 */
const GATE_DOCS = ["AGENTS.md", "GEMINI.md"];

/** Every command line inside every fenced block, comments removed. */
function fencedCommandLines(text) {
  return [...text.matchAll(/```(?:bash|sh|powershell)?\r?\n([\s\S]*?)```/g)]
    .flatMap((match) => match[1].split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.replace(/\s+#.*$/, "").trim());
}

/** Problems for one npm gate command: the script must exist where it is run. */
function gateLineProblems(doc, line, root, defaultDirectory = ".") {
  if (/\bnpx\s+(?:tsc|vitest)\b/.test(line)) {
    return [`${doc}: a root npx tsc/vitest gate cannot resolve a project: ${line}`];
  }
  const prefix = /--prefix\s+["']?([^\s"']+)["']?/.exec(line)?.[1];
  const directory = prefix ?? defaultDirectory;
  const script = /^npm\s+(?:--prefix\s+\S+\s+)?(test|run\s+([A-Za-z0-9:_-]+))/.exec(line);
  if (!script) return [`${doc}: unparseable npm gate command: ${line}`];
  const scriptName = script[1] === "test" ? "test" : script[2];
  const packagePath = path.join(root, directory, "package.json");
  if (!existsSync(packagePath)) {
    return [`${doc}: ${line} names package ${directory}, which has no package.json`];
  }
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"));
  if (!pkg.scripts?.[scriptName]) {
    return [`${doc}: ${line} names script '${scriptName}' missing from ${directory}/package.json`];
  }
  return [];
}

/** `&&` inside a fenced gate block never runs on PowerShell 5.1. */
function chainedGateProblems(doc, text) {
  const problems = [];
  for (const match of text.matchAll(/```(?:bash|sh|powershell)?\r?\n([\s\S]*?)```/g)) {
    for (const line of match[1].split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      if (line.includes("&&")) {
        problems.push(`${doc}: a gate line chains commands with && (PowerShell 5.1 cannot run it): ${line.trim()}`);
      }
    }
  }
  return problems;
}

function gateCommandProblems(doc, text, root, minimum = 4) {
  const problems = chainedGateProblems(doc, text);
  const commands = fencedCommandLines(text).filter((line) => /^npm\s/.test(line));

  assert.ok(
    commands.length >= minimum,
    `${doc}: expected the per-package npm gate commands, found ${commands.length}`,
  );

  for (const line of commands) problems.push(...gateLineProblems(doc, line, root));
  return problems;
}

/** The `## N. Verify` section of a stage contract, or null when it has none. */
function stageVerifySection(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+\d+\.\s*Verify\s*$/.test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

test("the documented verification gates run only commands their package defines", () => {
  const problems = GATE_DOCS.flatMap((doc) =>
    gateCommandProblems(doc, readFileSync(path.join(ROOT, doc), "utf8"), ROOT),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  for (const doc of GATE_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.match(text, /npm test --prefix functions/, `${doc}: functions test gate missing`);
    // W9-R7-F7: the partner lane is the partner repo's full `web` job, not the
    // two-command `typecheck && build` summary that skipped lint and the suite.
    for (const script of ["typecheck:config", "typecheck:test-harness", "typecheck:new-tests", "lint"]) {
      assert.match(text, new RegExp(`npm run ${script} --prefix burgonomics-partner`), `${doc}: partner ${script} lane missing`);
    }
  }
});

function stageGateProblems(doc, text) {
  const problems = [];
  const section = stageVerifySection(text);
  if (!section) {
    // A historical rehearsal stage has no §Verify block; it must still point at
    // the owning package's gate rather than a root command.
    if (!/npm test --prefix functions/.test(text)) {
      problems.push(`${doc}: no "## N. Verify" section and no package-prefix gate command`);
    }
    return problems;
  }
  problems.push(...chainedGateProblems(doc, section));
  const commands = fencedCommandLines(section).filter((line) => /^npm\s/.test(line));
  if (commands.length < 2) problems.push(`${doc}: the Verify gate lists ${commands.length} npm command(s)`);
  for (const line of commands) problems.push(...gateLineProblems(doc, line, ROOT));
  if (/\bnpx\s+(?:tsc|vitest)\b/.test(section)) {
    problems.push(`${doc}: the Verify section still prescribes a root npx tsc/vitest run`);
  }
  if (!commands.some((line) => /^npm\s+(?:--prefix\s+\S+\s+)?test\b/.test(line))) {
    problems.push(`${doc}: the Verify gate has no npm test lane`);
  }
  if (!commands.some((line) => /^npm\s+run\s+build(?::mobile)?\s/.test(line))) {
    problems.push(`${doc}: the Verify gate has no build lane`);
  }
  for (const prefix of ["functions", "burgonomics-partner"]) {
    if (!new RegExp(`--prefix\\s+${prefix}\\b`).test(section)) {
      problems.push(`${doc}: the Verify gate does not name the ${prefix} package lane`);
    }
  }
  return problems;
}

test("stage contracts verify with package-prefixed commands, never a root or && gate", () => {
  const docs = stageContextDocs(ROOT);
  assert.ok(docs.length >= 13, `expected every stage CONTEXT.md, found ${docs.length}`);
  const problems = docs.flatMap((doc) => stageGateProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a stage contract's && gate or root npx gate is rejected", () => {
  const chained = [
    "# Stage 07: x",
    "## 4. Verify",
    "```bash",
    "npx tsc --noEmit && npx vitest run",
    "```",
  ].join("\n");
  const problems = stageGateProblems("stages/fixture/CONTEXT.md", chained);
  assert.ok(problems.some((p) => /chains commands with &&/.test(p)), problems.join("\n"));
  assert.ok(
    problems.some((p) => /still prescribes a root npx tsc\/vitest run/.test(p)),
    problems.join("\n"),
  );
  assert.ok(problems.some((p) => /does not name the functions package lane/.test(p)), problems.join("\n"));

  // The shipped shape of the twelve gates is clean.
  const shipped = [
    "## 4. Verify",
    "```bash",
    "npm test",
    "npm test --prefix functions",
    "npm run build --prefix functions",
    "npm run typecheck --prefix burgonomics-partner",
    "npm test --prefix burgonomics-partner",
    "npm run build --prefix burgonomics-partner",
    "```",
  ].join("\n");
  assert.deepEqual(stageGateProblems("stages/fixture/CONTEXT.md", shipped), []);
});

test("REGRESSION: an impossible root gate command is rejected", () => {
  const doc = [
    "```bash",
    "npx tsc --noEmit ; npx vitest run ; npm run build",
    "```",
  ].join("\n");
  assert.throws(
    () => gateCommandProblems("fixture.md", doc, ROOT),
    /expected the per-package npm gate commands/,
  );
  const npmGate = [
    "```bash",
    "npm test",
    "npm run build",
    "npm test --prefix shared",
    "npm test --prefix no-such-package",
    "```",
  ].join("\n");
  const problems = gateCommandProblems("fixture.md", npmGate, ROOT);
  assert.ok(problems.some((p) => /script 'build' missing from \.\/package\.json/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /no-such-package/.test(p)), problems.join("\n"));
});

// --- W10-R7-F1/F2: no documented command chains with `&&` --------------------

/**
 * W10-R7-F1/F2: `_config/agent_protocols.md` still published the impossible
 * root gate (`npx tsc --noEmit && npx vitest run && npm run build`), and the
 * same `a && b` shape survived in `functions/AGENTS.md`, `functions/README.md`,
 * the root README, the RELEASE guide (including `cd app && npm run build &&
 * cd ..`) and `scripts/backfill/README-SEED-ADMIN.md`. PowerShell 5.1 has no
 * `&&`, and a root `npx tsc/vitest` run cannot resolve a project (there is no
 * root tsconfig).
 *
 * The detector reads fenced code blocks only: a prose sentence that MENTIONS
 * `&&` ("never join commands with `&&`") is a rule, and a JS/TypeScript snippet
 * (`if (a && b)`) is code — neither is a copy-paste gate line.
 */
const DOC_COMMAND_START =
  /^(?:\$\s+)?(?:sudo\s+)?(?:npm|npx|node|python|pip|cd|firebase|git|pwsh|powershell|bun|bunx|yarn|pnpm|gradlew|\.\/gradlew)\b/;
/** npm sub-commands that name a package script (install/serve are not gates). */
const NPM_SCRIPT_LINE = /^npm\s+(?:--prefix\s+\S+\s+)?(?:test\b|run\s)/;

function chainedCommandProblems(name, text) {
  const problems = [];
  for (const match of text.matchAll(/```[A-Za-z0-9_+-]*\r?\n([\s\S]*?)```/g)) {
    for (const raw of match[1].split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      if (!line.includes("&&")) continue;
      if (!DOC_COMMAND_START.test(line)) continue;
      problems.push(
        `${name}: fenced command chains with && (PowerShell 5.1 cannot run it): ${line.slice(0, 160)}`,
      );
    }
  }
  return problems;
}

/** Every operator/agent doc the gate instructions live in (shipped tree only). */
function docChainingDocs(root) {
  const tracked = trackedMarkdown(root);
  const found = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
      if (tracked && !tracked.has(entry.name)) continue;
      found.add(entry.name);
    }
  }
  const walk = (rel) => {
    const full = path.join(root, rel);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const childRel = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(childRel);
      } else if (entry.name.endsWith(".md")) {
        if (tracked && !tracked.has(childRel)) continue;
        found.add(childRel);
      }
    }
  };
  for (const dir of ["_config", "stages", "references", "docs", "client-handover", "scripts"]) walk(dir);
  for (const doc of ["functions/AGENTS.md", "functions/README.md"]) {
    if (existsSync(path.join(root, doc)) && (!tracked || tracked.has(doc))) found.add(doc);
  }
  return [...found].sort();
}

test("every documented command gate runs one command per line, never a && chain", () => {
  const docs = docChainingDocs(ROOT);
  assert.ok(docs.length >= 60, `expected the operator/agent docs, found ${docs.length}`);
  for (const doc of ["README.md", "functions/README.md", "functions/AGENTS.md", "_config/agent_protocols.md", "RELEASE_AND_INTEGRATION_GUIDE.md"]) {
    assert.ok(docs.includes(doc), `${doc} must be in the scanned set`);
  }
  const problems = docs.flatMap((rel) =>
    chainedCommandProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a && gate line in a fenced block fails; prose and JS snippets do not", () => {
  const stale = "```bash\nnpx tsc --noEmit && npx vitest run && npm run build\n```";
  assert.equal(chainedCommandProblems("fixture.md", stale).length, 1);
  assert.equal(
    chainedCommandProblems("fixture.md", "```bash\ncd app && npm run build && cd ..\n```").length,
    1,
  );
  // The rule itself, a prose mention, and a JS expression are not commands.
  assert.deepEqual(
    chainedCommandProblems(
      "fixture.md",
      [
        "One command per line, never joined with `&&` (PowerShell 5.1 cannot chain them).",
        "```js",
        "if (isBrandOwner() && ownsBranch(branchId)) { allow(); }",
        "```",
        "| gate | `npx tsc --noEmit && npm run build` |",
      ].join("\n"),
    ),
    [],
  );
});

/**
 * W10-R7-F1/F2 (script existence): the canonical per-package gate must name only
 * scripts the named package defines. The block is selected by its functions
 * lane, so an unrelated fenced example (`npm install`) is not misread as a gate.
 */
function gateBlocks(text, selector = /npm\s+test\s+--prefix\s+functions/) {
  return [...text.matchAll(/```[A-Za-z0-9_+-]*\r?\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .filter((body) => selector.test(body));
}

function fullGateProblems(
  doc,
  text,
  root,
  defaultDirectory = ".",
  minimum = 2,
  selector = /npm\s+test\s+--prefix\s+functions/,
) {
  const blocks = gateBlocks(text, selector);
  if (blocks.length === 0) return [`${doc}: no fenced block carries the per-package gate`];
  const problems = [];
  for (const body of blocks) {
    const commands = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#") && NPM_SCRIPT_LINE.test(line));
    if (commands.length < minimum) {
      problems.push(`${doc}: the gate block lists ${commands.length} npm script command(s)`);
    }
    for (const line of commands) problems.push(...gateLineProblems(doc, line, root, defaultDirectory));
  }
  return problems;
}

const PER_PACKAGE_GATE_DOCS = [
  "AGENTS.md",
  "GEMINI.md",
  "README.md",
  "_config/agent_protocols.md",
  "RELEASE_AND_INTEGRATION_GUIDE.md",
];

test("the canonical gate docs list real, package-scoped commands (no root npx gate)", () => {
  const problems = PER_PACKAGE_GATE_DOCS.flatMap((doc) =>
    fullGateProblems(doc, readFileSync(path.join(ROOT, doc), "utf8"), ROOT),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  for (const doc of ["_config/agent_protocols.md", "RELEASE_AND_INTEGRATION_GUIDE.md"]) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.match(text, /npm test --prefix functions/, `${doc}: functions test lane missing`);
    assert.match(text, /npm run build --prefix functions/, `${doc}: functions build lane missing`);
    // W11-R7-F1: the customer local gate is the staging build plus the boot
    // budget, not a production build with no budget check.
    assert.match(text, /npm run build:mobile:staging --prefix burgonomics-foundation-core/, `${doc}: customer staging build lane missing`);
    assert.match(text, /npm run test:budget:mobile --prefix burgonomics-foundation-core/, `${doc}: customer boot-budget lane missing`);
    for (const script of ["typecheck:config", "typecheck:test-harness", "typecheck:new-tests", "lint"]) {
      assert.match(
        text,
        new RegExp(`npm run ${script} --prefix burgonomics-partner`),
        `${doc}: partner ${script} lane missing`,
      );
    }
  }
});

test("the backend entrypoints gate with scripts functions/package.json defines", () => {
  for (const doc of ["functions/AGENTS.md", "functions/README.md"]) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    const problems = fullGateProblems(doc, text, ROOT, "functions", 2, /^npm\s+test\s*$/m);
    assert.deepEqual(problems, [], problems.join("\n"));
    assert.match(text, /npm test/, `${doc}: test lane missing`);
    assert.match(text, /npm run build/, `${doc}: build lane missing`);
  }
});

test("REGRESSION: a gate block naming a script its package lacks fails", () => {
  const blocks = ["```bash", "npm test --prefix functions", "npm run nope --prefix functions", "```"].join("\n");
  const problems = fullGateProblems("fixture.md", blocks, ROOT, ".", 2);
  assert.ok(problems.some((p) => /script 'nope' missing from functions\/package\.json/.test(p)), problems.join("\n"));
  // The functions-local shape resolves against functions/package.json.
  const local = ["```bash", "npm test", "npm run build", "```"].join("\n");
  assert.deepEqual(fullGateProblems("fixture.md", local, ROOT, "functions", 2, /^npm\s+test\s*$/m), []);
});

// --- W10-R7-F4/F5/F6: live docs state the real app id, status and paths ------

/**
 * W10-R7-F4: `stages/01_project_setup/CONTEXT.md` set the customer app id to
 * `com.burgonomics.app`, which matches neither `capacitor.config.ts`
 * (`appId`), Android `applicationId` nor iOS `PRODUCT_BUNDLE_IDENTIFIER` (all
 * `com.burgonomics`). Dated evidence packets may quote the old prose; a live
 * instruction doc may only mention it as stale.
 */
const WRONG_APP_ID = /com\.burgonomics\.app/;
const WRONG_APP_ID_CORRECTION =
  /\b(stale|obsolete|superseded|historical|older|legacy|retired)\b|do not|must not|no longer|never rename|not the current/i;

function wrongAppIdProblems(doc, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!WRONG_APP_ID.test(line)) return;
    if (WRONG_APP_ID_CORRECTION.test(line)) return;
    problems.push(
      `${doc}:${index + 1} presents com.burgonomics.app as the customer app id (native id is com.burgonomics): ${line.trim().slice(0, 140)}`,
    );
  });
  return problems;
}

test("live docs never present com.burgonomics.app as the current customer app id", () => {
  const docs = [...new Set([...shippedMarkdown(ROOT), ...stageContextDocs(ROOT)])];
  const problems = docs.flatMap((doc) =>
    wrongAppIdProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  const stage01 = readFileSync(path.join(ROOT, "stages/01_project_setup/CONTEXT.md"), "utf8");
  assert.match(stage01, /Customer App: `com\.burgonomics`/, "stage 01 must name the real customer app id");
});

test("REGRESSION: a doc presenting com.burgonomics.app as current fails the app-id guard", () => {
  const stale = "   - Customer App: `com.burgonomics.app`";
  const problems = wrongAppIdProblems("stages/01_project_setup/CONTEXT.md", stale);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.deepEqual(
    wrongAppIdProblems(
      "stages/08_menu/output/x.md",
      "`com.burgonomics.app` in older handover prose is obsolete; the native id is `com.burgonomics`.",
    ),
    [],
  );
});

/**
 * W10-R7-F5: the root README's health matrix ended with "✅ Release Ready"
 * while §4 of `PRODUCTION_HANDOFF.md` lists live blockers (Petpooja merchant
 * keys, Razorpay live keys, courier contracts, APNs/VAPID, store submission,
 * legal sign-off). A status claim must be either resolved or explicitly denied.
 */
const RELEASE_READY_CLAIM = /release[\s-]ready/i;
const RELEASE_READY_NEGATION =
  /\b(?:not|never|no|until|blocked|pending|open)\b|n't/i;

function releaseReadyClaimProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!RELEASE_READY_CLAIM.test(line)) return;
    if (RELEASE_READY_NEGATION.test(line)) return;
    problems.push(`${name}:${index + 1} claims release readiness: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("the README does not claim release-ready while external blockers are open", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const problems = releaseReadyClaimProblems("README.md", readme);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(readme, /PRODUCTION_HANDOFF\.md/, "the status must point at the blocker register");
  assert.match(readme, /not release-ready|Not "Release Ready"/i, "the README must state the real status");
});

test("REGRESSION: an affirmative Release Ready status line fails the status guard", () => {
  assert.equal(releaseReadyClaimProblems("README.md", "| **Total** | ✅ **Release Ready** |").length, 1);
  assert.deepEqual(
    releaseReadyClaimProblems("README.md", "🚧 **Not release-ready — external blockers open**"),
    [],
  );
});

/**
 * W26-R7-P3-1: the README doc table said the Client Handover Pack carried the
 * signed release-build hashes, but `OWNER_INFO_NEEDED.md` is owner facts only -
 * the hashes live in `client-handover/release-builds/2026-12-17/README.md`.
 * Each claim must point at the one file that can satisfy it.
 */
test("README points owner facts and release-build hashes at their real files", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const row = (label) => readme.split(/\r?\n/).find((line) => line.includes(`**${label}**`)) ?? "";
  const ownerRow = row("Client Handover Pack");
  assert.match(ownerRow, /\(client-handover\/OWNER_INFO_NEEDED\.md\)/, ownerRow);
  assert.doesNotMatch(ownerRow, /hash/i, "the owner-facts row must not promise release-build hashes");
  const buildsRow = row("Signed Release Builds");
  assert.match(
    buildsRow,
    /\(client-handover\/release-builds\/2026-12-17\/README\.md\)/,
    buildsRow,
  );
  for (const rel of [
    "client-handover/OWNER_INFO_NEEDED.md",
    "client-handover/release-builds/2026-12-17/README.md",
  ]) {
    assert.ok(existsSync(path.join(ROOT, rel)), `${rel} must exist`);
  }
  assert.match(
    readFileSync(path.join(ROOT, "client-handover/release-builds/2026-12-17/README.md"), "utf8"),
    /SHA-256/,
    "the release-builds README must remain the tracked hash record",
  );
});

/**
 * W10-R7-F6: `client-handover/OWNER_INFO_NEEDED.md` pointed operators at
 * `functions/src/scripts/seed.ts` and `functions/src/modules/pricing/`, neither
 * of which exists (seeds live in `scripts/backfill/`, pricing in
 * `functions/src/modules/payments/`). Every backticked repo path it carries must
 * resolve on disk; a bare file name or an app-relative `src/...` is resolved
 * against the customer app, not the root.
 */
const OWNER_INFO_DOC = "client-handover/OWNER_INFO_NEEDED.md";
const OWNER_INFO_PATH = /`([^`\s]*\/[^`\s]*\.(?:ts|tsx|mjs|cjs|js|md|json|example))`/g;

function ownerInfoPathProblems(text, root) {
  const problems = [];
  for (const match of text.matchAll(OWNER_INFO_PATH)) {
    const token = match[1].replace(/[#:].*$/, "");
    const candidates = [token, `burgonomics-foundation-core/${token}`, `functions/${token}`];
    if (!candidates.some((candidate) => existsSync(path.join(root, candidate)))) {
      problems.push(`${OWNER_INFO_DOC}: names ${token}, which does not exist`);
    }
  }
  return problems;
}

test("every repo path the owner-info doc names resolves on disk", () => {
  const text = readFileSync(path.join(ROOT, OWNER_INFO_DOC), "utf8");
  const problems = ownerInfoPathProblems(text, ROOT);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(
    /functions\/src\/modules\/payments\/pricing\.engine\.ts/.test(text),
    "the owner-info doc must name the real pricing engine path",
  );
  assert.doesNotMatch(text, /functions\/src\/scripts\/seed\.ts/, "the phantom seed path is back");
  assert.doesNotMatch(text, /functions\/src\/modules\/pricing\//, "the phantom pricing directory is back");
});

/**
 * W30-R7-3: B2 asked the owner to fill in `GET /v1/support/channels`, a route
 * that never existed (the customer channels are built locally from APP
 * constants; supportService documents the /v1/support/* calls as DEAD). Any
 * mention of that route must say it does not exist.
 */
test("the owner-info doc asks for the real support values, not a phantom route", () => {
  const text = readFileSync(path.join(ROOT, OWNER_INFO_DOC), "utf8");
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/v1\/support\/channels/.test(line)) return;
    assert.match(
      line,
      /\b(?:no|not|never|dead|does not exist|never existed)\b/i,
      `${OWNER_INFO_DOC}:${index + 1} presents the phantom channels route as live: ${line.trim().slice(0, 160)}`,
    );
  });
  assert.match(
    text,
    /src\/features\/support\/data\/channels\.ts/,
    "the owner ask must name the real local channel source",
  );
});

test("REGRESSION: a phantom functions path in the owner-info doc fails", () => {
  const stale = "`functions/src/scripts/seed.ts`, `functions/src/modules/pricing/`, `src/routes/about.tsx`";
  const problems = ownerInfoPathProblems(stale, ROOT);
  assert.ok(problems.some((p) => /functions\/src\/scripts\/seed\.ts/.test(p)), problems.join("\n"));
  // The customer-app-relative form resolves against the app checkout.
  assert.equal(
    ownerInfoPathProblems("`src/routes/about.tsx`", ROOT).length,
    0,
    "an app-relative path must resolve against the customer app",
  );
});

/**
 * W30-R7-6: the resolved-issues register cited two paths that never existed
 * (`burgonomics-foundation-core/src/core/integrations/razorpay` and
 * `functions/src/core/utils/geo.utils.ts`). The Razorpay adapter ships at
 * `src/features/payments/adapters/razorpayAdapter.ts` and the serviceability
 * check lives in `functions/src/core/geo.ts`. Every backticked file token in the
 * register must resolve; tokens carrying a date stamp are deploy artifacts of a
 * dated record, not current paths.
 */
const KNOWN_ISSUES_DOC = "references/known_issues.md";
const KNOWN_ISSUES_PATH = /`([^`\s]*\/[^`\s]*\.(?:ts|tsx|mjs|cjs|js|md|json|example))`/g;
const DATED_ARTIFACT = /\d{8}/;

function knownIssuesPathProblems(text, root) {
  const problems = [];
  for (const match of text.matchAll(KNOWN_ISSUES_PATH)) {
    const token = match[1].replace(/[#:].*$/, "");
    if (DATED_ARTIFACT.test(token)) continue;
    const candidates = [
      token,
      `burgonomics-foundation-core/${token}`,
      `functions/${token}`,
      `burgonomics-partner/${token}`,
    ];
    if (!candidates.some((candidate) => existsSync(path.join(root, candidate)))) {
      problems.push(`${KNOWN_ISSUES_DOC}: names ${token}, which does not exist`);
    }
  }
  return problems;
}

test("every repo path the known-issues register names resolves on disk", () => {
  const text = readFileSync(path.join(ROOT, KNOWN_ISSUES_DOC), "utf8");
  const problems = knownIssuesPathProblems(text, ROOT);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    text,
    /burgonomics-foundation-core\/src\/features\/payments\/adapters\/razorpayAdapter\.ts/,
    "the register must name the shipped Razorpay adapter",
  );
  assert.match(text, /functions\/src\/core\/geo\.ts/, "the register must name the shipped geo helper");
  assert.doesNotMatch(text, /src\/core\/integrations\/razorpay/, "the phantom payments directory is back");
  assert.doesNotMatch(text, /functions\/src\/core\/utils\/geo\.utils\.ts/, "the phantom geo path is back");
});

test("REGRESSION: a phantom path in the known-issues register fails", () => {
  assert.deepEqual(knownIssuesPathProblems("see `functions/src/core/geo.ts`", ROOT), []);
  const problems = knownIssuesPathProblems("see `functions/src/core/utils/geo.utils.ts`", ROOT);
  assert.equal(problems.length, 1, problems.join("\n"));
  // A dated deploy artifact is a historical record, not a current path.
  assert.deepEqual(
    knownIssuesPathProblems("rollback: `staging-deploy-r3/execute-r3-P0-20261118T233304305Z/ROLLBACK.json`", ROOT),
    [],
  );
});

/**
 * R7-4: the known-issues register said X-Frame-Options DENY while firebase.json
 * and firebase.staging.json ship SAMEORIGIN (with CSP frame-ancestors 'self').
 * The register row must match the shipped header, not a remembered stricter one.
 */
function headerValues(config, key) {
  const values = [];
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node && typeof node === "object") {
      if (node.key === key && typeof node.value === "string") values.push(node.value);
      Object.values(node).forEach(walk);
    }
  };
  walk(config);
  return values;
}

test("the known-issues security-header row matches the shipped X-Frame-Options", () => {
  for (const config of ["firebase.json", "firebase.staging.json"]) {
    const values = headerValues(JSON.parse(readFileSync(path.join(ROOT, config), "utf8")), "X-Frame-Options");
    assert.ok(values.length >= 1, `${config}: no X-Frame-Options header`);
    for (const value of values) {
      assert.equal(value, "SAMEORIGIN", `${config}: X-Frame-Options is ${value}, not SAMEORIGIN`);
    }
  }
  const register = readFileSync(path.join(ROOT, KNOWN_ISSUES_DOC), "utf8");
  const row = register.split(/\r?\n/).find((line) => line.includes("X-Frame-Options"));
  assert.ok(row, "known_issues.md must keep the security-headers row");
  assert.match(row, /X-Frame-Options SAMEORIGIN/);
  assert.doesNotMatch(row, /X-Frame-Options DENY/);
});


/**
 * W8-R7-F7: `CODEBASE_IMPROVEMENT_REPORT.md` (2026-09-02) was a stale
 * "Verified & Approved" report with 21 absolute `file:///c:/Users/operator/...`
 * links and retired Porter/Route claims. It is now a banner-marked historical
 * record with repo-relative links. The file:/// ban covers every root `*.md`,
 * `docs/**`, `references/**` and tracked `_archive/**` file (gitignored
 * local-only files are out of the shipped set), and every documented historical
 * record must carry a superseded banner.
 */
const HISTORICAL_DOCS = {
  "CODEBASE_IMPROVEMENT_REPORT.md": /Historical\s*[—-]\s*superseded/i,
  // W22-R7-F02: the loop record still quoted single inbound-secret and
  // origin-master examples; it is history and now says so in its first line.
  "AUDIT_LOOP_REPORT.md": /Historical\s*[—-]\s*superseded \(2026-12\); current truth: README\.md, CONTEXT\.md, PRODUCTION_RUNBOOK\.md/i,
};
const ARCHIVE_BANNER = /Historical\s*[—-]\s*superseded/i;
const ARCHIVE_BANNER_POINTERS = ["references/known_issues.md", "references/accepted-residuals.md"];

/**
 * Archive subtrees the root `.gitignore` excludes (archived third-party source
 * and screenshots, not records): they never ship, so they are not policed.
 */
const IGNORED_ARCHIVE_DIRS = ["_archive/netlify-legacy/", "_archive/screenshots/"];

function isIgnoredArchive(rel) {
  return IGNORED_ARCHIVE_DIRS.some((dir) => rel.startsWith(dir));
}

/**
 * The shipped-doc guards must see the repository's own file set, not whatever
 * scratch notes happen to sit in a developer's working tree: an untracked
 * `notes.md` at the root used to fail `npm test` on a machine-local file that
 * no other operator has. `git ls-files` also excludes ignored and nested
 * submodule content, which is exactly the shipped set. A non-git checkout keeps
 * the previous directory-walk behaviour.
 */
function trackedMarkdown(root) {
  const res = spawnSync("git", ["ls-files", "-z", "--", "*.md"], { cwd: root, encoding: "utf8" });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  return new Set(res.stdout.split("\0").filter(Boolean).map((rel) => rel.replace(/\\/g, "/")));
}

function shippedMarkdown(root) {
  const tracked = trackedMarkdown(root);
  const files = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
      if (tracked && !tracked.has(entry.name)) continue;
      files.add(entry.name);
    }
  }
  const walk = (dir) => {
    if (!existsSync(path.join(root, dir))) return;
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (isIgnoredArchive(rel)) continue;
      if (tracked && !entry.isDirectory() && !tracked.has(rel)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) files.add(rel);
    }
  };
  walk("docs");
  walk("references");
  // W9-R7-F6: the tracked archive is shipped with the repository, so its own
  // records are held to the same file:/// ban and banner rule. The archive
  // content is history and stays in place — `README.md` links
  // `_archive/QUALITY_LOOP.md` as the closed-campaign record.
  walk("_archive");
  return [...files].sort();
}

/**
 * W23-R7-F01: client-handover/** is the operator-facing handover set, but it
 * was outside the live-doc truth guards (only the markdown link/deploy scans
 * walked it). It is scanned like the other shipped docs: no personal vendor
 * mailbox, no absolute developer path, no retired FCM topic or Shadowfax auth
 * claim presented as current.
 */
function clientHandoverMarkdown(root) {
  const tracked = trackedMarkdown(root);
  const found = [];
  const walk = (rel) => {
    const full = path.join(root, rel);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const childRel = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) walk(childRel);
      else if (entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
        if (tracked && !tracked.has(childRel)) continue;
        found.push(childRel);
      }
    }
  };
  walk("client-handover");
  return found.sort();
}

/** The tracked `_archive/**\/*.md` records (gitignored subtrees excluded). */
function archivedMarkdown(root) {
  const tracked = trackedMarkdown(root);
  const found = [];
  const walk = (dir) => {
    const full = path.join(root, dir);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (isIgnoredArchive(rel)) continue;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".md")) {
        if (tracked && !tracked.has(rel)) continue;
        found.push(rel);
      }
    }
  };
  walk("_archive");
  return found.sort();
}

test("root/docs/references/archive markdown carries no file:/// links", () => {
  const files = shippedMarkdown(ROOT);
  assert.ok(files.length >= 10, `expected the shipped markdown set, found ${files.length}`);
  assert.ok(files.some((rel) => rel.startsWith("_archive/")), "the tracked archive must be in the shipped set");
  const problems = files
    .filter((rel) => /file:\/\/\//i.test(readFileSync(path.join(ROOT, rel), "utf8")))
    .map((rel) => `${rel}: absolute file:/// link is back`);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("every archived markdown record carries a dated superseded banner", () => {
  const docs = archivedMarkdown(ROOT);
  assert.ok(docs.length >= 8, `expected the tracked archive records, found ${docs.length}`);
  const problems = [];
  for (const rel of docs) {
    const head = readFileSync(path.join(ROOT, rel), "utf8").slice(0, 1200);
    if (!ARCHIVE_BANNER.test(head)) {
      problems.push(`${rel}: missing a prominent 'Historical — superseded' banner`);
    }
    for (const pointer of ARCHIVE_BANNER_POINTERS) {
      if (!head.includes(pointer)) problems.push(`${rel}: banner does not point at ${pointer} as current truth`);
    }
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an unbannered archive record fails the banner guard", () => {
  const stale = "# Old audit report\n\n## Executive Summary\n\n0 P0 findings, Verified & Approved.";
  assert.ok(!ARCHIVE_BANNER.test(stale.slice(0, 1200)), "a plain approval must not satisfy the banner");
  assert.ok(
    ARCHIVE_BANNER.test("> **Historical — superseded (archived audit record, 2026-09-03).**"),
    "the shipped banner shape must satisfy the detector",
  );
});

/**
 * W25-R7-F01: 17 references/verification/*.md were dispatched companion
 * templates whose "Pending — to be filled" line and unchecked acceptance boxes
 * read like a completed verification record. An incomplete record must say so
 * (dated banner, not a verdict) instead of looking finished.
 */
const INCOMPLETE_RECORD_BANNER =
  /Historical\s*\/\s*incomplete record[^\n]*\b20\d\d-\d\d-\d\d\b[\s\S]{0,400}?not a verification verdict/i;
const PENDING_TEMPLATE = /Pending\s*[—–-]\s*to be filled|to be filled by the coder/i;

/**
 * W26-R7-P3-2: records written before the Glassdoors → Burgonomics rename still
 * show `GLASSDOORS.*` / `com.glassdoorsstudio.burgonomics` as the app identity.
 * A complete-looking record with stale identities reads as current unless it
 * carries a dated historical banner. Only identity forms are matched: a bare old
 * process name in dated evidence (references/verification/8.1.md) is an
 * observation, not an identity claim.
 */
const PRE_RENAME_IDENTITY =
  /\bGLASSDOORS\.\w|CFBundleURLName\s*[=:]\s*["']?com\.glassdoorsstudio\.burgonomics/i;
const PRE_RENAME_BANNER = /pre-rename record[^\n]*\b20\d\d-\d\d-\d\d\b[\s\S]{0,600}?not current/i;

function verificationRecordProblems(name, text) {
  const problems = [];
  if (PENDING_TEMPLATE.test(text)) {
    problems.push(`${name}: still carries the 'Pending — to be filled' template line`);
  }
  if (/^- \[ \]/m.test(text) && !INCOMPLETE_RECORD_BANNER.test(text.slice(0, 2000))) {
    problems.push(`${name}: has unchecked acceptance boxes but no dated historical/incomplete banner`);
  }
  if (PRE_RENAME_IDENTITY.test(text) && !PRE_RENAME_BANNER.test(text.slice(0, 2000))) {
    problems.push(`${name}: presents the pre-rename GLASSDOORS identity without a dated historical banner`);
  }
  return problems;
}

function filterTrackedMarkdown(rels, tracked) {
  return tracked ? rels.filter((rel) => tracked.has(rel)) : rels;
}

test("verification records are either complete or banner-marked incomplete", () => {
  const dir = path.join(ROOT, "references", "verification");
  const tracked = trackedMarkdown(ROOT);
  const files = filterTrackedMarkdown(
    readdirSync(dir)
      .filter((entry) => entry.endsWith(".md"))
      .map((entry) => `references/verification/${entry}`),
    tracked,
  );
  assert.ok(files.length >= 17, `expected the verification records, found ${files.length}`);
  const problems = files.flatMap((rel) =>
    verificationRecordProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an unbannered incomplete verification record fails", () => {
  const template = "# Task 9.9 - verification record\n\nPending — to be filled by the coder on dispatch.\n\n- [ ] Acceptance.\n";
  assert.equal(verificationRecordProblems("fixture.md", template).length, 2);
  assert.deepEqual(
    verificationRecordProblems(
      "fixture.md",
      [
        "# Task 9.9",
        "",
        "> **Historical / incomplete record (reviewed 2026-12-20) — evidence was never",
        "> filled; not a verification verdict.**",
        "",
        "Not recorded.",
        "",
        "- [ ] Acceptance.",
        "",
      ].join("\n"),
    ),
    [],
  );
});

test("REGRESSION: a complete but stale pre-rename verification record needs a historical banner", () => {
  const stale =
    "# Task 8.1 - iOS parity verification record\n\nEvery gap fixed and verified.\n\n" +
    'AASA appIDs: ["GLASSDOORS.com.glassdoorsstudio.burgonomics"]\n';
  const problems = verificationRecordProblems("fixtures/8.1-ios.md", stale);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /pre-rename/);

  const bannered =
    "> **Historical / pre-rename record (reviewed 2026-12-20).** The GLASSDOORS identity below\n" +
    "> is the old one, not current; current ids are com.burgonomics / com.burgonomics.partner.\n\n" +
    'AASA appIDs: ["GLASSDOORS.com.glassdoorsstudio.burgonomics"]\n';
  assert.deepEqual(verificationRecordProblems("fixtures/8.1-ios.md", bannered), []);

  // A current complete record still passes with no banner.
  assert.deepEqual(
    verificationRecordProblems("fixtures/current.md", "# Task 9.9\n\nVerified: bundle id com.burgonomics.\n"),
    [],
  );
});

/**
 * W25-R7-F02: stage output summaries presented obsolete artifacts, branches,
 * SHAs and PASS claims as current ("Current Posture", "Full ecosystem pipeline
 * complete"). Every summary now carries a dated historical banner, and the
 * current-status phrasing is banned outright.
 */
const STAGE_HISTORICAL_BANNER =
  /Historical record[^\n]*\b20\d\d-\d\d-\d\d\b[\s\S]{0,600}?not current verification/i;

test("stage output summaries are banner-marked historical", () => {
  const tracked = trackedMarkdown(ROOT);
  const stages = filterTrackedMarkdown(
    readdirSync(path.join(ROOT, "stages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `stages/${entry.name}/output/stage_summary.md`)
      .filter((rel) => existsSync(path.join(ROOT, rel))),
    tracked,
  );
  assert.ok(stages.length >= 13, `expected every stage summary, found ${stages.length}`);
  const problems = [];
  for (const rel of stages) {
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    if (!STAGE_HISTORICAL_BANNER.test(text.slice(0, 1500))) {
      problems.push(`${rel}: missing the dated historical banner`);
    }
    for (const phrase of ["## Current Posture", "Full ecosystem pipeline complete"]) {
      if (text.includes(phrase)) problems.push(`${rel}: still states '${phrase}' as current`);
    }
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("historical root docs are banner-marked as superseded", () => {
  for (const [rel, banner] of Object.entries(HISTORICAL_DOCS)) {
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    const head = text.slice(0, 1200);
    assert.match(head, banner, `${rel}: missing a prominent 'Historical — superseded' banner`);
  }
  const report = readFileSync(path.join(ROOT, "CODEBASE_IMPROVEMENT_REPORT.md"), "utf8");
  const bannerAt = report.search(HISTORICAL_DOCS["CODEBASE_IMPROVEMENT_REPORT.md"]);
  const approvalAt = report.indexOf("Verified & Approved");
  assert.ok(bannerAt !== -1, "the superseded banner missing");
  assert.ok(
    approvalAt === -1 || bannerAt < approvalAt,
    "the 2026-09 approval claim must not precede the superseded banner",
  );
});

test("REGRESSION: a file:/// link in a shipped doc or an unbannered historical doc fails", () => {
  const files = shippedMarkdown(ROOT);
  assert.ok(files.includes("CODEBASE_IMPROVEMENT_REPORT.md"), "the historical report must stay in the shipped set");
  assert.match(
    "[GEMINI.md](file:///c:/Users/operator/Desktop/Burgonomics/GEMINI.md)",
    /file:\/\/\//i,
    "the detector must see an absolute local link",
  );
  assert.ok(
    !/Historical\s*[—-]\s*superseded/i.test("# Stale report\n> **Audit Status:** Verified & Approved"),
    "a plain approval line must not satisfy the banner",
  );
});

/**
 * W8-R7-F8: `stages/13_production_rehearsal/CONTEXT.md` carried undated hard
 * totals ("1017 passed", "763 unit tests / 100 files", "583 unit tests") and a
 * dead branch with unverifiable SHAs. A count with no run date reads as a
 * current claim forever, so a large test count in any stage contract must carry
 * the date it was measured (or point at CI instead).
 */
function undatedTestCountProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/\b\d{3,}\s+(?:unit\s+)?(?:tests?|tests?\s+passed|test\s+suites?|passed)\b/i.test(line)) return;
    if (/\b20\d\d-\d\d-\d\d\b|historical|at rehearsal|CI-owned|CI reference|\.github\/workflows/i.test(line)) return;
    problems.push(`${name}:${index + 1} states a large test count with no run date: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("stage contracts never state an undated large test count", () => {
  const tracked = trackedMarkdown(ROOT);
  const stages = filterTrackedMarkdown(
    readdirSync(path.join(ROOT, "stages"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `stages/${entry.name}/CONTEXT.md`)
      .filter((rel) => existsSync(path.join(ROOT, rel))),
    tracked,
  );
  const problems = stages.flatMap((rel) =>
    undatedTestCountProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an undated '1017 passed' line fails the stage test-count guard", () => {
  assert.equal(
    undatedTestCountProblems("stages/fixture/CONTEXT.md", "*Gate Status: PASSED (1017 passed across 84 files).*").length,
    1,
  );
  assert.deepEqual(
    undatedTestCountProblems(
      "stages/fixture/CONTEXT.md",
      "*Gate Status: PASSED at rehearsal (2026-10-23); current counts are CI-owned.*",
    ),
    [],
  );
});

/**
 * W8-R7-F9: the root `.gitignore` ignored `test-results/` but not the generated
 * HTML report or the browser cache, so a Playwright run left committable build
 * output in the tree. The patterns are pinned so they cannot be dropped again.
 *
 * W25-R4-F05: an ignore rule does not untrack a file committed before it -
 * `test-results/.last-run.json` stayed in the index. The guard now asks git,
 * fail-closed on a git error, and the injected fixture below proves the check
 * is not vacuous.
 */
function trackedFiles(root, pathspec) {
  const result = spawnSync("git", ["ls-files", "--", pathspec], { cwd: root, encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error(
      `git ls-files ${pathspec} failed (fail closed): ${result.error?.message ?? result.stderr}`,
    );
  }
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function trackedGeneratedOutputProblems(name, tracked) {
  return tracked.map((rel) => `${name}: generated output is tracked: ${rel} (run: git rm --cached ${rel})`);
}

test("generated Playwright output stays out of the tracked tree", () => {
  const ignored = readFileSync(path.join(ROOT, ".gitignore"), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim());
  for (const pattern of ["playwright-report/", "playwright/.cache/"]) {
    assert.ok(ignored.includes(pattern), `.gitignore must ignore ${pattern}`);
  }

  // Negative fixture: a tracked generated path must be reported with its
  // removal command, and an empty list must stay clean.
  assert.deepEqual(trackedGeneratedOutputProblems("test-results", ["test-results/.last-run.json"]), [
    "test-results: generated output is tracked: test-results/.last-run.json (run: git rm --cached test-results/.last-run.json)",
  ]);
  assert.deepEqual(trackedGeneratedOutputProblems("test-results", []), []);

  const tracked = trackedFiles(ROOT, "test-results");
  const problems = trackedGeneratedOutputProblems("test-results", tracked);
  assert.deepEqual(problems, [], `${problems.join("\n")}\nRemove the tracked output from the index.`);
});

/**
 * W25-R4-F07: the README quick start installed the partner app with a bare
 * `npm install --prefix burgonomics-partner`, contradicting the partner
 * dependency policy (`npm ci --ignore-scripts`; install scripts never run).
 */
function partnerInstallProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/\bnpm\s+(?:install|ci)\b/.test(line)) return;
    if (!/burgonomics-partner/.test(line)) return;
    if (/--ignore-scripts/.test(line)) return;
    problems.push(`${name}:${index + 1} installs burgonomics-partner without --ignore-scripts: ${line.trim()}`);
  });
  return problems;
}

test("root docs never install the partner app without --ignore-scripts", () => {
  const tracked = trackedMarkdown(ROOT);
  const docs = filterTrackedMarkdown(
    readdirSync(ROOT, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name))
      .map((entry) => entry.name),
    tracked,
  );
  const problems = docs.flatMap((rel) =>
    partnerInstallProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, "README.md"), "utf8"),
    /npm ci --ignore-scripts --prefix burgonomics-partner/,
    "the quick start must keep the partner install script-free",
  );
});

test("REGRESSION: a bare partner install line fails the guard", () => {
  assert.equal(partnerInstallProblems("README.md", "npm install --prefix burgonomics-partner").length, 1);
  assert.equal(partnerInstallProblems("README.md", "npm ci --ignore-scripts --prefix burgonomics-partner").length, 0);
});

/**
 * W5-R7-F12: the archived prompt streams are kept as history, but they still
 * prescribed GST-inclusive prices (the owner made GST exclusive on 2026-12-16)
 * and quoted a stale test count. A historical banner plus corrected wording is
 * minimum; the guard keeps the inclusive claim from coming back anywhere under
 * scripts/*.md or docs/**.
 */
const GST_INCLUSIVE_LINE =
  /include[sd]?\s+(?:of\s+)?(?:5%\s*|five\s*percent\s*)?GST|GST[\s-]?inclusive|inclusive\s+of\s+(?:5%\s*)?GST|incl\.?\s*5%\s*GST/i;
const GST_EXCLUSIVE_NOTE =
  /\b(exclusive|excludes?|not inclusive|no longer|legacy|historical|retired|superseded|must not|added\s+at\s+checkout)\b/i;

function inclusiveGstProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!GST_INCLUSIVE_LINE.test(line)) return;
    if (GST_EXCLUSIVE_NOTE.test(line)) return;
    problems.push(`${name}:${index + 1} claims GST-inclusive prices: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("historical prompt/docs never claim GST-inclusive prices", () => {
  const files = [];
  for (const entry of readdirSync(path.join(ROOT, "scripts"), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(path.join("scripts", entry.name));
  }
  const walk = (dir) => {
    if (!existsSync(path.join(ROOT, dir))) return;
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".md")) files.push(rel);
    }
  };
  walk("docs");
  walk("references");
  assert.ok(files.length >= 3, `expected the archived prompt docs, found ${files.length}`);

  const problems = files.flatMap((rel) =>
    inclusiveGstProblems(rel.replace(/\\/g, "/"), readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an inclusive-GST prompt/doc line fails the guard", () => {
  const problems = inclusiveGstProblems(
    "fixture.md",
    ["# Old prompt", "Menu prices are inclusive of 5% GST.", "Items Subtotal (incl. 5% GST)"].join("\n"),
  );
  assert.equal(problems.length, 2, problems.join("\n"));
  // The corrected/exclusive wording is legal, including the historical banner.
  assert.deepEqual(
    inclusiveGstProblems(
      "fixture.md",
      [
        "> Historical archive — superseded; menu prices exclude GST and 5% is added at checkout.",
        "Menu prices exclude GST; GST at 5% is added at checkout.",
      ].join("\n"),
    ),
    [],
  );
});

/**
 * W6-R7-F9: the architecture/spec diagrams invented a `verifyPhoneOtp` function
 * that does not exist anywhere in `functions/src`. The real auth surface is the
 * HTTP route set (setClaims / assignRole / revokeRole / migrateGuest /
 * verifyBonusEligibility, plus Firebase phone-auth on the client). The fiction
 * must not return to any operator doc.
 */
function operatorDocs(root) {
  const tracked = trackedMarkdown(root);
  const found = new Set();
  const addMarkdown = (rel) => {
    const dir = path.join(root, rel);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const childRel = path.posix.join(rel, entry.name);
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) addMarkdown(childRel);
      else if (entry.name.endsWith(".md")) {
        if (tracked && !tracked.has(childRel)) continue;
        found.add(full);
      }
    }
  };
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
      if (tracked && !tracked.has(entry.name)) continue;
      found.add(path.join(root, entry.name));
    }
  }
  for (const dir of ["_config", "references", "client-handover", "docs", "scripts"]) addMarkdown(dir);
  const functionsReadme = path.join(root, "functions", "README.md");
  if (existsSync(functionsReadme) && (!tracked || tracked.has("functions/README.md"))) {
    found.add(functionsReadme);
  }
  return [...found].sort();
}

test("operator docs never name the fabricated verifyPhoneOtp function", () => {
  const problems = operatorDocs(ROOT)
    .filter((file) => /verifyPhoneOtp/i.test(readFileSync(file, "utf8")))
    .map((file) => `${path.relative(ROOT, file).replace(/\\/g, "/")} names verifyPhoneOtp (no such backend function)`);
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W6-R7-F7: `POST /petpooja/menu-sync` is a live route (index.ts) but was
 * missing from the backend README's endpoint table. Every shipped Petpooja
 * route must be documented where an operator looks for it.
 */
test("the backend README documents every shipped Petpooja route", () => {
  const readme = readFileSync(path.join(ROOT, "functions/README.md"), "utf8");
  const documented = [...readme.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((match) => match[1]);
  for (const route of [
    "/petpooja/syncMenu",
    "/petpooja/pushOrder",
    "/petpooja/pushStock",
    "/petpooja/stockWebhook",
    "/petpooja/menu-sync",
    "/petpooja/webhook",
  ]) {
    assert.ok(documented.includes(route), `functions/README.md endpoint table is missing ${route}`);
  }
});

test("the functions npm deploy script names the production config and project", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "functions/package.json"), "utf8"));
  const deploy = pkg.scripts?.deploy ?? "";
  assert.match(deploy, /--config\s+\.\.\/firebase\.json/, "deploy must use the root production config");
  assert.match(deploy, /--project\s+burgonomics-prod/, "deploy must name burgonomics-prod");
  assert.match(deploy, /--only\s+functions/, "deploy must be functions-scoped");
  assert.doesNotMatch(deploy, /firebase deploy --only/, "bare firebase deploy --only is back");
});

// --- Petpooja webhook-token semantics (W7-R7-F1) ----------------------------

/**
 * `verifyPetpoojaAuth` (functions/src/core/middleware.ts) treats a NON-EMPTY
 * `PETPOOJA_WEBHOOK_TOKENS` map as EXCLUSIVE: the payload's restID must map to
 * the presented token, and the global `PETPOOJA_WEBHOOK_SECRET` stops
 * authenticating anything — not an unmapped outlet, not a restID-less payload.
 * The global secret authenticates only while the map is empty, and a malformed
 * map denies every callback instead of falling back.
 *
 * Both operator docs described the map as an optional per-outlet "entry wins
 * for that outlet" fallback, which reads as "the global secret still works
 * elsewhere" — the opposite of the shipped middleware contract
 * (PRODUCTION_RUNBOOK.md §1e).
 */
const WEBHOOK_TOKEN_DOCS = ["functions/README.md", "PRODUCTION_LAUNCH_INPUTS.md"];
const WEBHOOK_TOKEN_FALLBACK_WORDING = [
  [/wins?\s+over\s+`?PETPOOJA_WEBHOOK_SECRET`?/i, "a per-outlet entry wins over the global secret"],
  [/(?:per-outlet\s+)?entry\s+wins/i, "an entry wins for that outlet"],
  [/or\s+a\s+JSON\s+map/i, "the map is offered as an alternative to the global secret"],
  [/falls?\s+back\s+to\s+the\s+global/i, "the global secret is a fallback beside the map"],
];
const WEBHOOK_TOKEN_REQUIRED = [
  [/exclusive/i, "the map must be documented as exclusive once configured"],
  [/map\s+is\s+empty/i, "the global secret must be scoped to an empty map"],
  [
    /malformed\s+map[\s\S]{0,160}?(?:fails?\s+closed|denies\s+every\s+callback|denies\s+all\s+callbacks)/i,
    "a malformed map must be documented as fail-closed",
  ],
];

function webhookTokenProblems(name, text) {
  const problems = [];
  const flat = text.replace(/\s+/g, " ");
  text.split(/\r?\n/).forEach((line, index) => {
    for (const [pattern, message] of WEBHOOK_TOKEN_FALLBACK_WORDING) {
      if (pattern.test(line)) {
        problems.push(`${name}:${index + 1} describes the token map as a fallback (${message}): ${line.trim().slice(0, 160)}`);
      }
    }
  });
  for (const [pattern, message] of WEBHOOK_TOKEN_REQUIRED) {
    if (!pattern.test(flat)) problems.push(`${name}: ${message}`);
  }
  return problems;
}

test("Petpooja webhook-token docs describe the map as exclusive, never as a per-outlet fallback", () => {
  const problems = WEBHOOK_TOKEN_DOCS.flatMap((doc) =>
    webhookTokenProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the old 'entry wins for that outlet' fallback wording fails", () => {
  const stale = [
    "Inbound Petpooja callbacks accept `PETPOOJA_WEBHOOK_SECRET` as the global bearer, or a",
    "JSON map `PETPOOJA_WEBHOOK_TOKENS='{\"restID\":\"per-outlet-token\"}'` whose entry wins for",
    "that outlet.",
  ].join("\n");
  const problems = webhookTokenProblems("fixture.md", stale);
  assert.ok(problems.some((p) => /fallback/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /exclusive/.test(p)), problems.join("\n"));
  // The shipped wording (both real docs) is legal.
  for (const doc of WEBHOOK_TOKEN_DOCS) {
    assert.deepEqual(webhookTokenProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")), [], doc);
  }
});

// --- production deploy scope (W7-R7-F2) -------------------------------------

/**
 * W7-R7-F2: the root README told an operator to "drop `--only` for a full
 * deploy". That contradicts the lanes: hosting is its own workflow
 * (deploy-hosting.yml, which validates AASA/assetlinks and re-verifies the live
 * sites), and a full deploy would also re-ship rules/indexes that the scoped
 * lanes deliberately separate. Production deploys are always `--only`-scoped.
 */
const FULL_DEPLOY_ADVICE = /(?:drop|omit|remove|skip)\s+(?:the\s+)?`?--only|full\s+deploy|deploy\s+every\s+scope|everything\s+at\s+once/i;
const SCOPE_DENIAL = /\b(?:never|not|no|don't|do not|avoid)\b/i;

function fullDeployAdviceProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!FULL_DEPLOY_ADVICE.test(line)) return;
    // A section heading is a label, not an instruction: "Full Deployment
    // Execution" legitimately lists every scope, each with its own --only. A
    // heading that tells the operator to drop --only is still a problem.
    if (/^\s*#{1,6}\s/.test(line)) {
      if (/drop\s+`?--only/i.test(line) && !SCOPE_DENIAL.test(line)) {
        problems.push(`${name}:${index + 1} advises an unscoped/full production deploy: ${line.trim().slice(0, 160)}`);
      }
      return;
    }
    if (SCOPE_DENIAL.test(line)) return;
    problems.push(`${name}:${index + 1} advises an unscoped/full production deploy: ${line.trim().slice(0, 160)}`);
  });
  return problems;
}

test("operator docs never advise dropping --only for a full production deploy", () => {
  const files = markdownFiles(ROOT);
  const problems = files.flatMap((file) =>
    fullDeployAdviceProblems(path.relative(ROOT, file).replace(/\\/g, "/"), readFileSync(file, "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("the README routes hosting through its own lane instead of a full deploy", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /deploy-hosting\.yml/, "README must name the hosting lane");
  assert.match(readme, /--only hosting/, "README must scope a manual hosting deploy");
  assert.match(readme, /validate-mobile-hosting\.cjs/, "README must require the hosting validator first");
});

test("REGRESSION: 'Drop --only ... for a full deploy' fails the scope guard", () => {
  const stale = "Drop `--only ...` for a full deploy; the config still selects the project's\nhosting targets via `.firebaserc`.";
  const problems = fullDeployAdviceProblems("README.md", stale);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /full production deploy/);
  assert.deepEqual(
    fullDeployAdviceProblems(
      "README.md",
      "**Never drop `--only` on a production deploy.** Hosting ships through deploy-hosting.yml only.",
    ),
    [],
  );
});

// --- shipped veg-trust wording (W7-R7-F3) ------------------------------------

/**
 * W7-R7-F3: the UI/UX spec still prescribed a "zero cross-contamination"
 * guarantee. The shipped `TrustSection.tsx` states only checkable facts (a
 * dedicated pure veg kitchen; potato/paneer/veg patties; fresh buns and
 * vegetable toppings), and the owner has not signed the stronger promise
 * (client-handover/OWNER_INFO_NEEDED.md D2). A spec line cannot grant it.
 */
const CROSS_CONTAMINATION_BAN = /zero[\s-]cross[\s-]contamination/i;

test("ui_ux_spec prescribes only the shipped, checkable pure-veg claims", () => {
  const doc = readFileSync(path.join(ROOT, "references/ui_ux_spec.md"), "utf8");
  assert.doesNotMatch(doc, CROSS_CONTAMINATION_BAN, "the absolute zero-cross-contamination claim is back");
  assert.match(doc, /dedicated pure veg kitchen/i, "spec must name the shipped kitchen claim");
  assert.match(doc, /potato\/paneer\/veg patties/i, "spec must name the shipped patty claim");
  assert.match(doc, /fresh buns/i, "spec must name the shipped bun/topping claim");
  assert.match(doc, /D2/, "spec must record that owner sign-off is pending on D2");
  assert.match(doc, /cross-contamination[\s\S]{0,120}?(?:do not|cannot|not to|pending)/i, "any cross-contamination mention must be prohibitive");
});

test("REGRESSION: a zero-cross-contamination guarantee in the spec fails", () => {
  const stale = "- **100% Pure Veg Trust Guarantee**: Highlighting zero cross-contamination, fresh farm buns, and chef-crafted patties.";
  assert.match(stale, CROSS_CONTAMINATION_BAN);
});

// --- shipped item-modifier flow (W28-R7-F4) ---------------------------------

/**
 * W28-R7-F4 + W30-R7-5: the architecture overview and the UI/UX spec still said
 * the Customer app has "No Item Modifiers"/"No Item-Level Modifier
 * Customization", while the app ships `ProductCustomizerModal` +
 * `ModifierGroupSelector`, wired at `menu.index.tsx`, `search.tsx` and the
 * product route. The shipped flow is one-tap add, with the customizer opening
 * only when the product declares modifier groups. A historical remark may keep
 * the old wording only when it is labelled as such.
 *
 * W30-R7-5 also bans the "no modifier wizard/builder/modal" shape. The one
 * exception is a claim explicitly scoped to PRE-CONFIGURED items: those really
 * do add in one tap, because the customizer opens only for declared groups.
 * The blanket "no modifiers" shape is never excused by that scoping.
 */
const ITEM_MODIFIER_NOUN_CLAIM = /no\s+item(?:[-\s]+level)?\s+modifiers?\b/i;
const ITEM_MODIFIER_UI_CLAIM = /no\s+modifier\s+(?:wizard|builder|modal)\b/i;
const ITEM_MODIFIER_PRECONFIGURED_SCOPE = /\bpre-configured\b|\bpreconfigured\b/i;
const ITEM_MODIFIER_HISTORICAL =
  /\b(?:historical|older|legacy|retired|superseded|stale|obsolete|no longer|not current|used to)\b/i;

function itemModifierClaimProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const nounClaim = ITEM_MODIFIER_NOUN_CLAIM.test(line);
    const uiClaim = ITEM_MODIFIER_UI_CLAIM.test(line);
    if (!nounClaim && !uiClaim) return;
    if (ITEM_MODIFIER_HISTORICAL.test(line)) return;
    if (!nounClaim && uiClaim && ITEM_MODIFIER_PRECONFIGURED_SCOPE.test(line)) return;
    problems.push(`${name}:${index + 1} claims the app has no modifiers/customizer: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

/**
 * Live architecture/reference docs. Stage contracts are dated build records and
 * client-handover copy is policed by its own honesty guard, so neither is
 * scanned here.
 */
function modifierFlowDocs(root) {
  const files = shippedMarkdown(root).filter((rel) => !rel.startsWith("_archive/"));
  for (const rel of ["functions/README.md", "functions/AGENTS.md"]) {
    if (existsSync(path.join(root, rel))) files.push(rel);
  }
  const configDir = path.join(root, "_config");
  if (existsSync(configDir)) {
    for (const entry of readdirSync(configDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) files.push(`_config/${entry.name}`);
    }
  }
  return [...new Set(files)].sort();
}

test("live docs describe the shipped modifier flow, never 'no item modifiers'", () => {
  const docs = modifierFlowDocs(ROOT);
  assert.ok(docs.includes("_config/architecture_overview.md"), "the architecture overview must be scanned");
  assert.ok(docs.includes("references/ui_ux_spec.md"), "the UI/UX spec must be scanned");
  const problems = docs.flatMap((rel) =>
    itemModifierClaimProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  const spec = readFileSync(path.join(ROOT, "references/ui_ux_spec.md"), "utf8");
  assert.match(spec, /ProductCustomizerModal/, "the spec must name the shipped customizer");
  assert.match(spec, /modifier groups/i, "the spec must state the product-declared modifier groups");
});

test("REGRESSION: an unqualified 'no item modifiers' claim fails; a historical note does not", () => {
  assert.equal(itemModifierClaimProblems("fixture.md", "- 1-Tap Quick Add (No Item Modifiers)").length, 1);
  assert.equal(
    itemModifierClaimProblems("fixture.md", "- **No Item-Level Modifier Customization**: every item is pre-configured.")
      .length,
    1,
  );
  assert.deepEqual(
    itemModifierClaimProblems(
      "fixture.md",
      "> Historical (older spec): 'no item-level modifiers' — the shipped app opens the customizer for declared groups.",
    ),
    [],
  );
});

test("REGRESSION: a blanket 'no modifier wizard/builder/modal' claim fails; a pre-configured scope does not", () => {
  assert.equal(itemModifierClaimProblems("fixture.md", "- No modifier wizard — 1 tap adds to cart immediately.").length, 1);
  assert.equal(itemModifierClaimProblems("fixture.md", "- No modifier builder.").length, 1);
  assert.equal(itemModifierClaimProblems("fixture.md", "- No modifier modal: the add is silent.").length, 1);
  // Scoped to pre-configured items, the no-builder statement is the shipped truth.
  assert.deepEqual(
    itemModifierClaimProblems("fixture.md", "- Pre-configured items add in one tap (no modifier builder)."),
    [],
  );
  // Scoping never excuses the blanket "no item modifiers" shape.
  assert.equal(itemModifierClaimProblems("fixture.md", "- No Item Modifiers: every item is pre-configured.").length, 1);
  // The honest customizer description is clean.
  assert.deepEqual(
    itemModifierClaimProblems(
      "fixture.md",
      "- One tap adds by default; the customizer opens only when the product declares modifier groups.",
    ),
    [],
  );
});

// --- stage contracts name retired capabilities as retired (W7-R7-F4) --------

/**
 * W7-R7-F4: the stage contracts still described retired capabilities as
 * current build instructions — Razorpay Route linked accounts/royalty splits
 * (retired 2026-11-30), Porter dispatch (retired 2026-11-30), the Grill Coins
 * loyalty ledger (retired 2026-11-20) and the legacy `branches.petpooja`
 * credential map (production runs BRANCH_SECRETS_STRICT=true on
 * branch_secrets/{branchId}). The stages are build contracts, so a stale line
 * sends the next implementer to rebuild a retired surface.
 *
 * The word "route" alone stays legal here: these docs legitimately discuss HTTP
 * route guards and TanStack routes. Only the Razorpay rail counts.
 */
const STAGE_RETIRED_WORDING =
  /\bPorter\b|Razorpay\s+Route|\bRoute\b\s+(?:linked|splits?|royalt\w*|transfers?|accounts?)|linked\s+account|\bloyalty\b|Grill\s?Coins/i;

function stageContextDocs(root) {
  const tracked = trackedMarkdown(root);
  const found = [];
  const walk = (dir) => {
    const full = path.join(root, dir);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (entry.name === "CONTEXT.md") {
        if (tracked && !tracked.has(rel)) continue;
        found.push(rel);
      }
    }
  };
  walk("stages");
  return found.sort();
}

function stageRetiredProblems(name, text) {
  // Prose wraps, so a retirement note usually lands on a neighbouring line of
  // the same paragraph/bullet. Judge the whole block, report at the first line
  // that names the capability.
  const problems = [];
  const lines = text.split(/\r?\n/);
  let block = [];
  let blockStart = 0;
  const flush = () => {
    if (!block.length) return;
    const joined = block.join(" ");
    if (STAGE_RETIRED_WORDING.test(joined) && !RETIREMENT_NOTE.test(joined)) {
      const offset = block.findIndex((line) => STAGE_RETIRED_WORDING.test(line));
      problems.push(
        `${name}:${blockStart + Math.max(offset, 0) + 1} states a retired capability as current: ${block[Math.max(offset, 0)]
          .trim()
          .slice(0, 140)}`,
      );
    }
    block = [];
  };
  lines.forEach((line, index) => {
    if (line.trim() === "") {
      flush();
      return;
    }
    if (!block.length) blockStart = index;
    block.push(line);
  });
  flush();
  return problems;
}

test("stage contracts name retired capabilities only as retired", () => {
  const docs = stageContextDocs(ROOT);
  assert.ok(docs.length >= 13, `expected every stage CONTEXT.md, found ${docs.length}`);
  const problems = docs.flatMap((doc) => stageRetiredProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a stage contract prescribing Route linked accounts fails", () => {
  const stale =
    "   - **Royalty & Payments Config**: Brand Royalty % (e.g. `8.0%`) and Razorpay Route linked Account ID (`razorpayAccountId`).";
  const problems = stageRetiredProblems("stages/10_branches/CONTEXT.md", stale);
  assert.equal(problems.length, 1, problems.join("\n"));
  // Generic routing/HTTP wording is not the Razorpay rail.
  assert.deepEqual(
    stageRetiredProblems("stages/03_auth_roles/CONTEXT.md", "3. Build route protection guards (`RoleGuard.tsx`)."),
    [],
  );
  // A retirement note keeps the explanatory mention legal.
  assert.deepEqual(
    stageRetiredProblems("stages/10_branches/CONTEXT.md", "Razorpay Route linked accounts are retired; use month-end statements."),
    [],
  );
});

// --- stage contracts name real backend files (W9-R7-F2) ----------------------

/**
 * W9-R7-F2: `stages/07_tickets/CONTEXT.md` declared four phantom outputs under
 * `functions/src/tickets/` (createTicket/resolveTicket/escalateTicket/
 * reminderCron) — the real surface is one service plus a scheduler under
 * `functions/src/modules/tickets/` — and its Process named an `under_review`
 * filter lane that no server writer emits (`TicketStatus` is
 * open|in_progress|escalated|resolved|closed). Stage 08 and 12 carried the same
 * class of phantom (`functions/src/petpooja/*`, `functions/src/notifications/*`).
 * A stage contract is a build instruction, so every backend .ts token it names
 * must exist on disk.
 */
const STAGE_STATUS_FICTION = /\bunder_review\b/i;
const STAGE_STATUS_CORRECTION =
  /\bnot a status|never written|no server writer|retired|superseded|fictional|does not exist\b/i;
const TICKET_STATUSES = ["open", "in_progress", "escalated", "resolved", "closed"];

function stageBackendPathProblems(doc, text, root) {
  const problems = [];
  for (const match of text.matchAll(/functions\/src\/[A-Za-z0-9_./-]+\.[cm]?ts/g)) {
    if (!existsSync(path.join(root, match[0]))) {
      problems.push(`${doc}: names ${match[0]}, which does not exist`);
    }
  }
  // W11-R7-F1: stage 05 also declared phantom partner-app outputs. Only tokens
  // that name their owning repo are checked: a bare `src/...` is ambiguous
  // between the two apps.
  for (const match of text.matchAll(/(?:burgonomics-partner|burgonomics-foundation-core)\/src\/[A-Za-z0-9_./-]+\.[cm]?tsx?/g)) {
    if (!existsSync(path.join(root, match[0]))) {
      problems.push(`${doc}: names ${match[0]}, which does not exist`);
    }
  }
  text.split(/\r?\n/).forEach((line, index) => {
    if (!STAGE_STATUS_FICTION.test(line)) return;
    if (STAGE_STATUS_CORRECTION.test(line)) return;
    problems.push(`${doc}:${index + 1} uses the fictional ticket status under_review: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("every functions/src token in a stage contract exists and no fictional status survives", () => {
  const docs = stageContextDocs(ROOT);
  const problems = docs.flatMap((doc) =>
    stageBackendPathProblems(doc, readFileSync(path.join(ROOT, doc), "utf8"), ROOT),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  const tickets = readFileSync(path.join(ROOT, "stages/07_tickets/CONTEXT.md"), "utf8");
  for (const status of TICKET_STATUSES) {
    assert.ok(tickets.includes(`\`${status}\``), `stage 07 must name the real ticket status ${status}`);
  }
  for (const real of [
    "functions/src/modules/tickets/tickets.service.ts",
    "functions/src/modules/tickets/ticketReminder.scheduler.ts",
  ]) {
    assert.ok(tickets.includes(real), `stage 07 must name the real backend file ${real}`);
  }
});

test("REGRESSION: a phantom functions/src path or under_review lane fails the stage guard", () => {
  const stale = [
    "- `functions/src/tickets/createTicket.ts`",
    "- `burgonomics-partner/src/features/ghost/GhostOrderCard.tsx`",
    "1. Build the queue with filter lanes (`open`, `under_review`, `resolved`).",
  ].join("\n");
  const problems = stageBackendPathProblems("stages/07_tickets/CONTEXT.md", stale, ROOT);
  assert.ok(problems.some((p) => /does not exist: functions\/src\/tickets\/createTicket\.ts|names functions\/src\/tickets\/createTicket\.ts/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /names burgonomics-partner\/src\/features\/ghost\/GhostOrderCard\.tsx, which does not exist/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /under_review/.test(p)), problems.join("\n"));
  // The shipped correction reads as a correction, not as a lane.
  assert.deepEqual(
    stageBackendPathProblems(
      "stages/07_tickets/CONTEXT.md",
      "`under_review` is not a status: no server writer emits it.",
      ROOT,
    ),
    [],
  );
});

// --- historical Porter retirement date (W9-R7-F8) ----------------------------

/**
 * W9-R7-F8: root `CONTEXT.md` dated Porter's retirement to 2026-11-30, which is
 * the Razorpay Route / flat monthly fee settlement date. Porter itself was
 * retired 2026-10-22 (`086b60d`). Two stage contracts repeated the wrong date.
 */
const PORTER_WRONG_DATE = /\bPorter\b[^\n.]{0,40}?\bretired\b[^\n.]{0,12}2026-11-30/i;

function porterDateProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (PORTER_WRONG_DATE.test(line)) {
      problems.push(`${name}:${index + 1} dates Porter's retirement to the Route settlement date: ${line.trim().slice(0, 140)}`);
    }
  });
  return problems;
}

test("no operator doc dates Porter's retirement to the Route settlement date", () => {
  // W11-R7-F1: the backend README is outside the root markdown walk and carried
  // the wrong date, so the entrypoint docs are checked explicitly too.
  const entrypointDocs = ["functions/README.md", "functions/AGENTS.md"].filter((rel) =>
    existsSync(path.join(ROOT, rel)),
  );
  const files = [...new Set([...shippedMarkdown(ROOT), ...stageContextDocs(ROOT), ...archivedMarkdown(ROOT), ...entrypointDocs])];
  const problems = files.flatMap((rel) =>
    porterDateProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: 'Porter is retired (2026-11-30)' fails the date guard", () => {
  assert.equal(porterDateProblems("CONTEXT.md", "- Porter was retired 2026-11-30; dispatch is Borzo.").length, 1);
  assert.deepEqual(
    porterDateProblems(
      "CONTEXT.md",
      "- Porter was retired 2026-10-22; the Route/flat-fee settlement model it fed was retired on 2026-11-30.",
    ),
    [],
  );
});

// --- README role count (W7-R7-F12) ------------------------------------------

/**
 * W7-R7-F12: the root README advertised "6-Tier RBAC Claims" while the
 * canonical custom-claim role set has 8 roles (references/rbac.md,
 * firestore.rules). A tier count was never the model: roles are exact strings.
 */
const README_CLAIM_ROLES = [
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
  "driver",
  "customer",
];

test("the root README and rbac reference name the canonical 8 claim roles and no tier count", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const rbac = readFileSync(path.join(ROOT, "references/rbac.md"), "utf8");
  for (const role of README_CLAIM_ROLES) {
    assert.ok(readme.includes(role), `README must name canonical role ${role}`);
    // W11-R7-F1: rbac.md is the canonical list the README points at; a role
    // missing there (driver was) is exactly the drift this guard exists for.
    assert.ok(rbac.includes(role), `references/rbac.md must name canonical role ${role}`);
  }
  assert.match(readme, /\b8\b[^\n]{0,40}roles/i, "README must state the 8-role count");
  assert.doesNotMatch(
    readme,
    /tier\s+(?:RBAC|role|claims)|RBAC\s+(?:claims|roles)\s*\([^)]*\btiers?\b|\d+[- ]tier\s+(?:RBAC|claims)/i,
    "tier-count RBAC wording is back",
  );
});

/**
 * W7-R7-F8: the entrypoint's §1 directory tree listed `shared/ & packages/`,
 * and there is no `packages/` directory — an agent told to "verify paths" finds
 * a phantom. Every path token in the tree must exist relative to the repo root.
 */
function agentsTreeProblems(doc, root) {
  const problems = [];
  const lines = doc.split(/\r?\n/);
  const start = lines.findIndex(
    (line, index) => line.trim() === "```" && (lines[index + 1] ?? "").trim() === "Burgonomics/",
  );
  if (start === -1) return ["AGENTS.md: the §1 directory tree block is missing"];
  let parent = null;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "```") break;
    const match = /^([│ ]*)(?:├──|└──)\s+(.*)$/.exec(line);
    if (!match) continue;
    const depth = match[1].length >= 4 ? 1 : 0;
    // "shared/ & packages/" lists two paths; every one of them must exist.
    const entries = match[2]
      .split("#")[0]
      .split(/\s*&\s*|\s*,\s*/)
      .map((part) => part.trim().split(/\s+/)[0])
      .filter((token) => /^[\w.@-]+(?:\/[\w.@-]+)*\/?$/.test(token));
    for (const entry of entries) {
      const token = entry.replace(/\/+$/, "");
      if (depth === 0) parent = token;
      const rel = depth === 0 || !parent ? token : `${parent}/${token}`;
      if (!existsSync(path.join(root, rel))) {
        problems.push(`AGENTS.md §1 tree names ${rel}, which does not exist`);
      }
    }
  }
  return problems;
}

test("every path token in the AGENTS.md directory tree exists", () => {
  const doc = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  const problems = agentsTreeProblems(doc, ROOT);
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W21-R7-F02: the AGENTS.md tree called shared/ "Shared Zod schemas", but the
 * package depends on nothing (no Zod) and ships plain TS types plus geo/date/
 * crypto utilities and pricing constants. Keep the description and the package
 * in step.
 */
test("the AGENTS.md shared/ entry matches the dependency-free shared package", () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "shared/package.json"), "utf8"));
  assert.deepEqual(
    pkg.dependencies ?? {},
    {},
    "shared must stay dependency-free (no Zod); update AGENTS.md deliberately if that changes",
  );
  const line = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8")
    .split(/\r?\n/)
    .find((entry) => /├── shared\//.test(entry));
  assert.ok(line, "AGENTS.md §1 shared/ entry is missing");
  const comment = line.split("#")[1] ?? "";
  assert.match(comment, /no Zod contracts/i, "the shared/ entry must not claim Zod schemas");
  assert.match(comment, /not yet imported at runtime/i, "the shared/ entry must state it is not imported at runtime");
});

/**
 * W9-R7-F3: `AGENTS.md` §3 named three backend services that do not exist
 * (`orderPush.service.ts`, `petpooja.service.ts`, `item86ingSync.service.ts`) —
 * the real files live under `functions/src/modules/petpooja/`. A named path is a
 * routing instruction for the next agent, so every backticked `.ts` path it
 * carries must resolve. Bare filenames and illustrative snippets are not paths.
 */
const ILLUSTRATIVE_TS_TOKENS = new Set([
  "if (import.meta.env.DEV) { ... }",
]);

function agentsTsPathProblems(doc, text, root) {
  const problems = [];
  const tokens = [...new Set([...text.matchAll(/`([^`\n]*\.ts)`/g)].map((match) => match[1].trim()))]
    .filter((token) => token.includes("/"))
    .filter((token) => !ILLUSTRATIVE_TS_TOKENS.has(token));
  for (const token of tokens) {
    const clean = token.replace(/[#:].*$/, "");
    if (!existsSync(path.join(root, clean))) {
      problems.push(`${doc}: names ${token}, which does not exist`);
    }
  }
  return { problems, tokens };
}

test("every backend .ts path AGENTS.md names resolves on disk", () => {
  const doc = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  const { problems, tokens } = agentsTsPathProblems("AGENTS.md", doc, ROOT);
  assert.ok(tokens.length >= 3, `expected the named backend paths, found ${tokens.length}`);
  assert.deepEqual(problems, [], problems.join("\n"));
  for (const real of [
    "functions/src/modules/petpooja/orderPush.ts",
    "functions/src/modules/petpooja/item86ingSync.ts",
    "functions/src/modules/petpooja/petpooja.scheduler.ts",
  ]) {
    assert.ok(tokens.includes(real), `AGENTS.md must name the real path ${real}`);
  }
});

test("REGRESSION: a phantom .ts path in AGENTS.md fails the path guard", () => {
  const stale = "- Order Push to POS (`orderPush.service.ts` / `functions/src/modules/petpooja/petpooja.service.ts`)";
  const { problems } = agentsTsPathProblems("AGENTS.md", stale, ROOT);
  assert.ok(
    problems.some((p) => /does not exist: functions\/src\/modules\/petpooja\/petpooja\.service\.ts|names functions\/src\/modules\/petpooja\/petpooja\.service\.ts/.test(p)),
    problems.join("\n"),
  );
  // A bare filename is not a path and is not policed here.
  assert.deepEqual(agentsTsPathProblems("AGENTS.md", "(`item86ingSync.service.ts`)", ROOT).problems, []);
});

test("REGRESSION: a phantom packages/ entry in the AGENTS.md tree fails", () => {
  const stale = ["```", "Burgonomics/", "├── shared/ & packages/            # Shared Zod schemas", "└── firestore.rules"].join(
    "\n",
  );
  const problems = agentsTreeProblems(stale, ROOT);
  assert.ok(problems.some((p) => /names packages, which does not exist/.test(p)), problems.join("\n"));
  // The current tree (shared/ only) is clean.
  assert.deepEqual(agentsTreeProblems(readFileSync(path.join(ROOT, "AGENTS.md"), "utf8"), ROOT), []);
});

// --- Wave 14 root document truth ---------------------------------------------
//
// Guards for W14-R7-F01/F02/F04/F05/F06/F09/F11/F12/F13/F14/F15. Each one pins
// a fact that had already rotted once in the docs, so the next edit fails the
// root suite instead of silently re-introducing the stale claim.

/**
 * The operator markdown set for path/command truth: every shipped root doc
 * (local-only excluded), docs/**, references/**, the tracked _archive/**,
 * the stage contracts and the functions entrypoints. Archive records are
 * historical, but they still ship in the repository and must not embed a
 * developer-machine path; pasted terminal output is normalized to `<repo>`.
 */
function operatorMarkdown(root) {
  const tracked = trackedMarkdown(root);
  const files = shippedMarkdown(root);
  files.push(...stageContextDocs(root));
  files.push(...clientHandoverMarkdown(root));
  for (const rel of ["functions/README.md", "functions/AGENTS.md"]) {
    if (existsSync(path.join(root, rel)) && (!tracked || tracked.has(rel))) files.push(rel);
  }
  return [...new Set(files)].sort();
}

/**
 * W14-R7-F09: absolute developer-machine paths (`C:\Users\<name>\...`) in a
 * shipped doc are broken for every other operator and leak the build machine's
 * layout. Repo-relative paths are the only accepted form.
 */
const ABSOLUTE_USER_PATH = /\b[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/][^\\/\s`"')]+/;

test("operator markdown carries no absolute developer-machine paths", () => {
  const files = operatorMarkdown(ROOT);
  assert.ok(files.length >= 20, `expected the operator markdown set, found ${files.length}`);
  const problems = [];
  for (const rel of files) {
    readFileSync(path.join(ROOT, rel), "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        if (ABSOLUTE_USER_PATH.test(line)) {
          problems.push(`${rel}:${index + 1} absolute developer path: ${line.trim().slice(0, 140)}`);
        }
      });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("operator markdown excludes untracked scratch markdown files in git checkouts", () => {
  const tracked = trackedMarkdown(ROOT);
  assert.ok(tracked !== null && tracked.size > 0, "expected git ls-files *.md to return tracked files");
  const files = operatorMarkdown(ROOT);
  for (const rel of files) {
    assert.ok(tracked.has(rel), `operatorMarkdown included untracked file: ${rel}`);
  }
  const toRel = (file) => (path.isAbsolute(file) ? path.relative(ROOT, file) : file).replace(/\\/g, "/");
  for (const [name, list] of [
    ["markdownFiles", markdownFiles(ROOT)],
    ["docChainingDocs", docChainingDocs(ROOT)],
    ["shippedMarkdown", shippedMarkdown(ROOT)],
    ["clientHandoverMarkdown", clientHandoverMarkdown(ROOT)],
    ["archivedMarkdown", archivedMarkdown(ROOT)],
    ["operatorDocs", operatorDocs(ROOT)],
    ["stageContextDocs", stageContextDocs(ROOT)],
  ]) {
    for (const file of list) {
      const rel = toRel(file);
      assert.ok(tracked.has(rel), `${name} included untracked file: ${rel}`);
    }
  }
  assert.deepEqual(
    filterTrackedMarkdown(["README.md", "scratch-untracked.md"], new Set(["README.md"])),
    ["README.md"],
  );
  assert.deepEqual(filterTrackedMarkdown(["README.md", "scratch-untracked.md"], null), [
    "README.md",
    "scratch-untracked.md",
  ]);
});

test("REGRESSION: an absolute C:\\Users path in an operator doc fails", () => {
  // Built from parts so this guard file itself carries no developer-machine path.
  const localCheckout = ["C:", "Users", "operator", "Desktop", "Burgonomics", "functions"].join("\\");
  assert.match(`cd ${localCheckout}`, ABSOLUTE_USER_PATH);
  assert.doesNotMatch("cd functions", ABSOLUTE_USER_PATH);
});

/**
 * W21-R7-F06: `_archive/audit_prompt.txt` is shipped but is not markdown, so
 * the operator-doc path guard above never read it and it kept an absolute
 * `C:\Users\...` checkout path. Every archived text prompt is scanned now.
 */
test("archive text files carry no absolute developer-machine paths", () => {
  const textFiles = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.name.endsWith(".txt")) textFiles.push(child);
    }
  };
  walk(path.join(ROOT, "_archive"));
  const problems = textFiles.flatMap((file) =>
    readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => ABSOLUTE_USER_PATH.test(line))
      .map(({ index }) => `${path.relative(ROOT, file)}:${index + 1} absolute developer path`),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W22-R7-F05: `stages/**` records are shipped text, and a git-remote inventory
 * embedded a user-home path (`...\Users\<name>\...`) with no drive letter, so
 * the ABSOLUTE_USER_PATH scan above never read it (it only walks markdown and
 * the archived `.txt` prompts, and requires a drive). Any `.../Users/<name>`
 * segment in a tracked stage record is a developer-machine path; normalize it
 * to `<local>/...` or a repo-relative path.
 */
const USER_HOME_PATH = /[\\/]{1,2}Users[\\/]{1,2}[^\\/\s"'`]+/;

/**
 * W23-R7-F05: an ACL dump (`SYSTEM/Administrators/<name> FullControl`) names
 * the local machine account even without a drive letter or a Users segment.
 * Normalize a real account to a placeholder such as `<local-user>`; the
 * placeholder does not match (the segment must start alphanumeric).
 */
const ACL_NAMED_LOCAL_ACCOUNT = /\bAdministrators[\\/]([A-Za-z0-9][A-Za-z0-9._-]*)/;

const STAGE_TEXT_EXTENSIONS = [
  ".json",
  ".jsonl",
  ".txt",
  ".md",
  ".log",
  ".err",
  ".env",
  ".rules",
  ".yml",
  ".yaml",
  ".csv",
];

function stageTextFiles(root) {
  const found = [];
  const walk = (dir) => {
    const full = path.join(root, dir);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const rel = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) walk(rel);
      else if (STAGE_TEXT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) found.push(rel);
    }
  };
  walk("stages");
  return found.sort();
}

test("stage text records carry no developer-machine user-home paths or named ACL accounts", () => {
  const files = stageTextFiles(ROOT);
  assert.ok(files.length >= 100, `expected the stage text set, found ${files.length}`);
  const problems = [];
  for (const rel of files) {
    readFileSync(path.join(ROOT, rel), "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        if (USER_HOME_PATH.test(line)) {
          problems.push(`${rel}:${index + 1} developer-machine user path: ${line.trim().slice(0, 140)}`);
        }
        if (ACL_NAMED_LOCAL_ACCOUNT.test(line)) {
          problems.push(`${rel}:${index + 1} ACL names a local machine account: ${line.trim().slice(0, 140)}`);
        }
      });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an embedded user-home path or a named ACL account in a stage record fails", () => {
  // Built from parts so this guard file itself carries no developer-machine path.
  const stale = ["", "Users", "operator", ".no-mistakes", "repos", "61ccc4ad073a.git"].join("\\");
  assert.match(`"repositoryPath": "${stale}"`, USER_HOME_PATH);
  assert.doesNotMatch('"repositoryPath": "<local>/.no-mistakes/repos/61ccc4ad073a.git"', USER_HOME_PATH);
  const acl = ["ACL unchanged: SYSTEM", "Administrators", "operator FullControl"].join("/");
  assert.match(acl, ACL_NAMED_LOCAL_ACCOUNT);
  assert.doesNotMatch("ACL unchanged: SYSTEM/Administrators/<local-user> FullControl", ACL_NAMED_LOCAL_ACCOUNT);
});

/**
 * W14-R7-F03: the stage Verify sections prescribed a production customer build
 * (`build:mobile`) and a partner `build` that skipped the boot budget and the
 * native/Python lanes. Stage 05 is the canonical template: staging build +
 * budget for the customer app, the full partner web job + budget. Stage 13 is a
 * historical rehearsal record: its 2026-10-23 command block stays as history,
 * but its Gate Status lines must still point at the canonical gate.
 */
const STAGE_GATE_MARKERS = [
  "build:mobile:staging --prefix burgonomics-foundation-core",
  "test:budget:mobile --prefix burgonomics-foundation-core",
  "build:staging --prefix burgonomics-partner",
  "check:budget --prefix burgonomics-partner",
];

function stageProductionBuildProblems(name, text) {
  const problems = [];
  const historicalRecord = name.includes("13_production_rehearsal");
  text.split(/\r?\n/).forEach((line, index) => {
    if (historicalRecord) return;
    if (/npm run build:mobile(?!:staging)/.test(line)) {
      problems.push(`${name}:${index + 1} prescribes a production customer build in a gate: ${line.trim().slice(0, 140)}`);
    }
    if (/npm run build(?!:)\b/.test(line) && /burgonomics-partner/.test(line)) {
      problems.push(`${name}:${index + 1} prescribes a production partner build in a gate: ${line.trim().slice(0, 140)}`);
    }
  });
  for (const marker of STAGE_GATE_MARKERS) {
    if (!text.includes(marker)) problems.push(`${name}: gate is missing ${marker}`);
  }
  return problems;
}

test("stage contracts prescribe the staging+budget package gate, never a production build", () => {
  const docs = stageContextDocs(ROOT);
  assert.ok(docs.length >= 13, `expected every stage CONTEXT.md, found ${docs.length}`);
  const problems = docs.flatMap((doc) => stageProductionBuildProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a production build variant in a stage gate fails", () => {
  const stale = [
    "npm run build:mobile --prefix burgonomics-foundation-core",
    "npm run build --prefix burgonomics-partner",
  ].join("\n");
  const problems = stageProductionBuildProblems("stages/01_project_setup/CONTEXT.md", stale);
  assert.ok(problems.some((p) => /production customer build/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /production partner build/.test(p)), problems.join("\n"));
});

/**
 * W14-R7-F02: rbac.md, firebase_security.md and functions/README.md described
 * the API as claim-first ("token-first", "always passes") with stale line
 * numbers. The middleware is registry-first: `admins/{uid}` is the sole role
 * and scope authority, a missing row denies unless ALLOW_LEGACY_CLAIM_ADMIN
 * (bootstrap only) is set.
 */
const RBAC_API_DOCS = [
  "references/rbac.md",
  "references/firebase_security.md",
  "functions/README.md",
  // W15-R7-F05: the known-issues register still said Express requireRole was
  // claim-first after the registry-only middleware shipped.
  "references/known_issues.md",
  // R7-3: the scaling spec taught claim-driven branch scope; it is held to the
  // same registry-first wording as the other RBAC docs.
  "references/scaling_architecture.md",
];

function claimFirstRbacProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (/\btoken[- ]first\b|\balways passes\b/i.test(line)) {
      problems.push(`${name}:${index + 1} stale claim-first RBAC wording: ${line.trim().slice(0, 140)}`);
      return;
    }
    // `claim-first idempotency` on the Razorpay webhook row is a different
    // concept (webhook replay claim), not role admission.
    if (/\bclaim[- ]first\b/i.test(line) && !/idempoten/i.test(line)) {
      problems.push(`${name}:${index + 1} stale claim-first RBAC wording: ${line.trim().slice(0, 140)}`);
    }
  });
  return problems;
}

test("API RBAC docs describe the registry-first middleware", () => {
  const problems = RBAC_API_DOCS.flatMap((doc) =>
    claimFirstRbacProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  const rbac = readFileSync(path.join(ROOT, "references/rbac.md"), "utf8");
  assert.match(rbac, /admins\/\{uid\}`? is the sole role and scope authority/);
  assert.match(rbac, /ALLOW_LEGACY_CLAIM_ADMIN/);

  const security = readFileSync(path.join(ROOT, "references/firebase_security.md"), "utf8");
  assert.match(security, /registry-first/i);
  assert.match(security, /ALLOW_LEGACY_CLAIM_ADMIN/);

  const readme = readFileSync(path.join(ROOT, "functions/README.md"), "utf8");
  assert.match(readme, /admins\/\{uid\}`? is the sole role and scope authority/);
  assert.match(readme, /ALLOW_LEGACY_CLAIM_ADMIN/);
});

test("REGRESSION: claim-first RBAC wording fails while webhook claim-first idempotency stays legal", () => {
  assert.equal(claimFirstRbacProblems("fixture.md", "requireRole is claim-first admission.").length, 1);
  assert.equal(claimFirstRbacProblems("fixture.md", "The brand claim always passes.").length, 1);
  assert.deepEqual(claimFirstRbacProblems("fixture.md", "the webhook uses claim-first idempotency"), []);
});

/**
 * W30-R7-1: the shipped `admins/{uid}` rule is `allow read: if isUser(uid) ||
 * isBrandOwner(); allow write: if false;` (firestore.rules). `isBrandOwner()` is
 * a READ authority; role/suspension changes are server-only through
 * POST /auth/assignRole, /auth/revokeRole and /auth/suspendStaff (Admin SDK).
 * A doc line that pairs the registry's writes with isBrandOwner re-grants a
 * client lane on paper.
 */
const ADMIN_REGISTRY = /admins\/\{uid\}/;
const ADMIN_WRITE_WORD = /\bwrit(?:e|es|ing|able)\b/i;
const ADMIN_WRITE_DENIAL =
  /allow write:\s*if false|writes?[^.]{0,60}(?:denied|server-only|refused)|client writes?[^.]{0,40}(?:denied|refused|server-only)/i;

function adminRegistryWriteProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!ADMIN_REGISTRY.test(line) || !ADMIN_WRITE_WORD.test(line) || !/isBrandOwner/.test(line)) return;
    if (ADMIN_WRITE_DENIAL.test(line)) return;
    problems.push(
      `${name}:${index + 1} pairs admins/{uid} writes with isBrandOwner (a read authority): ${line.trim().slice(0, 160)}`,
    );
  });
  return problems;
}

test("admins/{uid} docs keep isBrandOwner read-only and client writes denied", () => {
  const security = readFileSync(path.join(ROOT, "references/firebase_security.md"), "utf8");
  const problems = adminRegistryWriteProblems("references/firebase_security.md", security);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(security, /allow read: if isUser\(uid\) \|\| isBrandOwner\(\)/);
  assert.match(security, /allow write: if false/);
  assert.match(security, /\/auth\/assignRole/);

  // Non-vacuity: both pre-fix sentences fail; the shipped shape passes.
  assert.equal(
    adminRegistryWriteProblems("fixture.md", "- `admins/{uid}` writes remain `isBrandOwner()` only.").length,
    1,
  );
  assert.equal(
    adminRegistryWriteProblems("fixture.md", "and no client path can write `admins/{uid}` — only `isBrandOwner()`.").length,
    1,
  );
  assert.deepEqual(
    adminRegistryWriteProblems(
      "fixture.md",
      "- `admins/{uid}`: read is self/brand (`isUser(uid) || isBrandOwner()`); client writes are DENIED (`allow write: if false`).",
    ),
    [],
  );
});

/**
 * W14-R7-F04: backend_upgrade_spec.md still documented the retired Petpooja
 * `GET /get_menu` + `branches/{id}/menu` shape, a `capacitor-razorpay`
 * dependency, old FCM topics, Node.js 20 and a root-wide `npx tsc --noEmit`.
 * The current facts live in functions/src (env.ts, brandCommission.ts,
 * topics.ts), functions/package.json and the package gates.
 */
const BACKEND_SPEC_DOC = "references/backend_upgrade_spec.md";

function backendSpecProblems(text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const at = `${BACKEND_SPEC_DOC}:${index + 1}`;
    if (/qle1yy2ydc[^\s`)]*\/V1\/get_menu|\bGET \/get_menu\b/.test(line) && !/no longer|historical|superseded/i.test(line)) {
      problems.push(`${at} stale Petpooja menu endpoint: ${line.trim().slice(0, 140)}`);
    }
    if (/capacitor-razorpay/i.test(line) && !/\bnot\b|\bno\b|retired|historical/i.test(line)) {
      problems.push(`${at} claims a capacitor-razorpay dependency: ${line.trim().slice(0, 140)}`);
    }
    if (/\bNode\.js 20\b/.test(line)) {
      problems.push(`${at} stale Node.js 20 runtime: ${line.trim().slice(0, 140)}`);
    }
    if (/\bnpx tsc --noEmit\b/.test(line) && /burgonomics-foundation-core|burgonomics-partner/.test(line)) {
      problems.push(`${at} prescribes a root-wide tsc gate: ${line.trim().slice(0, 140)}`);
    }
    if (/\border_\{id\}|\bsupport_ticket_\{ticketId\}/.test(line) && !/historical|no longer/i.test(line)) {
      problems.push(`${at} stale FCM topic: ${line.trim().slice(0, 140)}`);
    }
    if (/brandCommissionForNetFood\(netFoodPaise\)/.test(line)) {
      problems.push(`${at} uses the legacy GST-inclusive commission helper: ${line.trim().slice(0, 140)}`);
    }
  });
  return problems;
}

test("the backend spec names only current Petpooja, commission, FCM, Node and gate contracts", () => {
  const text = readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8");
  assert.deepEqual(backendSpecProblems(text), [], backendSpecProblems(text).join("\n"));
  assert.match(text, /brandCommissionForPreGstNetFood/);
  assert.match(text, /brandCommissionForTotalNetFood/);
  assert.match(text, /mapped_restaurant_menus/);
});

/**
 * W14-R7-F01: the payout docs said no automated payout rail exists. The
 * RazorpayX worker exists behind disabled-by-default, fail-closed flags; the
 * docs must say so (and link functions/ASSUMPTIONS.md), never claim the rail
 * is absent.
 */
const PAYOUT_DOCS = [
  "PRODUCTION_RUNBOOK.md",
  "references/backend_upgrade_spec.md",
  "PRODUCTION_LAUNCH_INPUTS.md",
  // W15-R7-F10: the architecture overview called settlement_payments moneyless
  // without the default/optional-worker qualifier.
  "_config/architecture_overview.md",
];
const PAYOUT_ABSOLUTE = /no (?:automatic )?payout rail|no money moves automatically|there is no payout rail|does not move money|move no money/i;
const PAYOUT_QUALIFIER = /\bdefault\b|\bdisabled\b|\bunless\b|when enabled|behind/i;

function payoutClaimProblems(name, text) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (!PAYOUT_ABSOLUTE.test(line)) return;
    const context = lines.slice(Math.max(0, index - 2), index + 3).join(" ");
    if (!PAYOUT_QUALIFIER.test(context)) {
      problems.push(`${name}:${index + 1} claims no payout rail exists: ${line.trim().slice(0, 140)}`);
    }
  });
  return problems;
}

test("payout docs say no rail is live by default instead of claiming none exists", () => {
  for (const doc of PAYOUT_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.deepEqual(payoutClaimProblems(doc, text), [], payoutClaimProblems(doc, text).join("\n"));
    assert.match(text, /RAZORPAYX_PAYOUTS_ENABLED/, `${doc}: must name the payout flag`);
    assert.match(text, /functions\/ASSUMPTIONS\.md/, `${doc}: must link the payout assumptions`);
  }
});

test("REGRESSION: an unqualified 'no payout rail' claim fails the payout guard", () => {
  assert.equal(payoutClaimProblems("fixture.md", "- There is no payout rail; markPaid only records a reference.").length, 1);
  assert.deepEqual(
    payoutClaimProblems("fixture.md", "- No payout rail is live by default; the RazorpayX worker is disabled unless enabled."),
    [],
  );
});

/**
 * W14-R7-F06: image_storage.md advertised Storage object layouts
 * (`products/`, `categories/`, `banners/`, `avatars/`, `tickets/`) that
 * storage.rules denies. Only support-evidence/{uid}/{ticketRef}/{file} is
 * allowed; catalogue imagery is served as static hosting assets.
 */
const HISTORICAL_OBJECT_PATH = /(?:products|categories|banners|avatars|tickets)\/\{[A-Za-z]+\}/;

test("the image-storage reference matches the deployed storage rules", () => {
  const rules = readFileSync(path.join(ROOT, "storage.rules"), "utf8");
  assert.match(rules, /match \/support-evidence\/\{uid\}\/\{ticketRef\}\/\{file\}/);

  const doc = readFileSync(path.join(ROOT, "references/image_storage.md"), "utf8");
  assert.match(doc, /support-evidence\/\{uid\}\/\{ticketRef\}\/\{file\}/);
  doc.split(/\r?\n/).forEach((line, index) => {
    if (!HISTORICAL_OBJECT_PATH.test(line)) return;
    assert.match(
      line,
      /historical|not in use|superseded|denied/i,
      `references/image_storage.md:${index + 1} advertises a Storage path the rules deny: ${line.trim().slice(0, 140)}`,
    );
  });

  const strategy = readFileSync(path.join(ROOT, "_config/deployment_strategy.md"), "utf8");
  assert.match(strategy, /support-evidence\/\{uid\}\/\{ticketRef\}\/\{file\}/);
  assert.doesNotMatch(strategy, /support-evidence\/<uid>\//, "the truncated ticket-evidence path is back");
});

/**
 * W14-R7-F11: `_config/deployment_strategy.md` and `references/ui_ux_spec.md`
 * listed bare `npm run build` / `npm run build:mobile` / `npx tsc` / `npx
 * vitest` commands, which cannot run at the root (no root tsconfig or build).
 * Every command must be pinned with `--prefix` and use the staging+budget mode.
 */
const ROOT_COMMAND_BUILD_DOCS = ["_config/deployment_strategy.md", "references/ui_ux_spec.md"];
// R7-2: PRODUCTION_HANDOFF.md's reproduce block is per-app, but a bare
// `npm run build` there is still the fail-closed production build.
const PINNED_BUILD_DOCS = [...ROOT_COMMAND_BUILD_DOCS, "PRODUCTION_HANDOFF.md"];
/** Headings whose command blocks run inside that package's checkout. */
const PACKAGE_SCOPED_HEADING = /`(?:functions|burgonomics-foundation-core|burgonomics-partner)\/`/;

function unpinnedBuildProblems(name, text) {
  const problems = [];
  // The npx rule targets ROOT commands (there is no root tsconfig or vitest
  // config). A section headed with a package path runs inside that package, so
  // `npx tsc` / `npx vitest` there is a real, scoped command. Headings inside a
  // fenced block are shell comments, not sections.
  let packageScoped = false;
  let inFence = false;
  text.split(/\r?\n/).forEach((line, index) => {
    const at = `${name}:${index + 1}`;
    if (/^\s*`{3,}/.test(line)) inFence = !inFence;
    const heading = inFence ? null : /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) packageScoped = PACKAGE_SCOPED_HEADING.test(heading[1]);
    if (!packageScoped && /npx (?:tsc|vitest)\b/.test(line)) {
      problems.push(`${at} unpinned root tsc/vitest command: ${line.trim().slice(0, 140)}`);
    }
    // A staging build is not the production build this guard bans.
    if (/npm run build(?!:)(?:\s|$)/.test(line) && !/--prefix/.test(line) && !/--mode\s+staging\b/.test(line)) {
      problems.push(`${at} unpinned production build: ${line.trim().slice(0, 140)}`);
    }
    if (/npm run build:mobile(?!:staging)/.test(line) && !/--prefix/.test(line)) {
      problems.push(`${at} unpinned production mobile build: ${line.trim().slice(0, 140)}`);
    }
  });
  return problems;
}

test("build-command docs pin a package prefix and the staging+budget mode", () => {
  for (const doc of PINNED_BUILD_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.deepEqual(unpinnedBuildProblems(doc, text), [], unpinnedBuildProblems(doc, text).join("\n"));
  }
  for (const doc of ROOT_COMMAND_BUILD_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.match(text, /build:staging --prefix burgonomics-partner/);
    assert.match(text, /build:mobile:staging --prefix burgonomics-foundation-core/);
  }
});

test("REGRESSION: a bare root build command fails the pinned-command guard", () => {
  const problems = unpinnedBuildProblems("fixture.md", ["npx tsc --noEmit", "npm run build", "npm run build:mobile"].join("\n"));
  assert.equal(problems.length, 3, problems.join("\n"));
  // Staging and package-scoped commands are the valid forms, not failures.
  assert.deepEqual(
    unpinnedBuildProblems(
      "fixture.md",
      ["### Customer App (`burgonomics-foundation-core/`)", "npx tsc --noEmit", "npm run build -- --mode staging", "npm run build:mobile:staging"].join("\n"),
    ),
    [],
  );
});

test("the handoff customer reproduce block uses the staging gate, never a bare production build", () => {
  const text = readFileSync(path.join(ROOT, "PRODUCTION_HANDOFF.md"), "utf8");
  const start = text.indexOf("### Customer App");
  const block = text.slice(start, text.indexOf("### Partner App", start));
  assert.ok(start !== -1 && block.length > 0, "the customer reproduce section is missing");
  for (const command of [
    "npm run build -- --mode staging",
    "npm run build:mobile:staging",
    "npm run test:budget:mobile",
  ]) {
    assert.ok(block.includes(command), `the customer block must run ${command}`);
  }
  assert.ok(!/^\s*npm run build\s*$/m.test(block), "a bare production build cannot run (fail-closed)");
  assert.deepEqual(unpinnedBuildProblems("PRODUCTION_HANDOFF.md", block), []);
  assert.equal(
    unpinnedBuildProblems("PRODUCTION_HANDOFF.md", "### Customer App (`burgonomics-foundation-core/`)\nnpm run build").length,
    1,
    "the old bare production build must fail the guard",
  );
});

/**
 * W14-R7-F05/F12/F13/F14/F15: the remaining single-line truth fixes. The
 * shared tree comment says the schemas are not runtime-imported; the backup doc
 * marks its Admin SDK snippet illustrative; the residual snapshot is dated; the
 * fix-status heads/counts are labelled as a dated snapshot; and the delivery
 * webhook table states Shadowfax's static shared secret.
 */
test("handover snapshots stay dated and illustrative paths are not claimed as shipped", () => {
  const fixStatus = readFileSync(path.join(ROOT, "FIX_STATUS_2026-12-08.md"), "utf8");
  assert.match(fixStatus, /2026-12-10 snapshot/);
  assert.match(fixStatus, /superseded/i);
  assert.match(fixStatus, /not a standing claim/);

  const residuals = readFileSync(path.join(ROOT, "references/accepted-residuals.md"), "utf8");
  assert.doesNotMatch(residuals, /has no staff yet/i);
  assert.match(residuals, /2026-12-04 snapshot/);
  assert.match(residuals, /2026-12-08/);

  const backup = readFileSync(path.join(ROOT, "docs/BACKUP_AND_RESTORE.md"), "utf8");
  for (const line of backup.split(/\r?\n/)) {
    if (!/export-auth-users\.mjs/.test(line)) continue;
    assert.match(line, /\bcreate\b|illustrative|not\s+shipped/i, `BACKUP_AND_RESTORE claims the script ships: ${line.trim()}`);
  }

  const agents = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  const sharedLine = agents.split(/\r?\n/).find((line) => line.includes("pricing-parity"));
  assert.ok(sharedLine, "AGENTS.md §1 must comment the shared/ src line");
  assert.match(sharedLine, /no runtime imports yet/);
  assert.match(sharedLine, /shared\/tests\/pricing-parity/);

  const routing = readFileSync(path.join(ROOT, "references/delivery_routing.md"), "utf8");
  const shadowfaxRows = routing
    .split(/\r?\n/)
    .filter((line) => line.startsWith("|") && line.includes("/dispatch/webhooks/shadowfax"));
  assert.ok(shadowfaxRows.length >= 1, "the Shadowfax webhook table row is missing");
  for (const row of shadowfaxRows) {
    assert.match(row, /x-shadowfax-signature/, `Shadowfax row must name the header: ${row}`);
    assert.match(row, /static shared secret/i, `Shadowfax row must state the static shared secret: ${row}`);
  }
});

/**
 * W14-R4: the root AGENTS partner gate listed the web job and the budget but
 * omitted the native/release node tests and the Python guards that the partner
 * repo's AGENTS.md and its CI run. They stay one command per line.
 */
test("the root AGENTS partner gate lists the native node tests and Python guards", () => {
  const agents = readFileSync(path.join(ROOT, "AGENTS.md"), "utf8");
  assert.match(agents, /node --test "scripts\/\*\.test\.cjs" "scripts\/\*\.test\.mjs" "tests\/rules-mirror\.workflow\.test\.mjs"/);
  assert.match(agents, /python3 -m unittest discover -s scripts -p "test_\*\.py"/);
  assert.match(agents, /npm run build:staging --prefix burgonomics-partner/);
  assert.match(agents, /npm run check:budget --prefix burgonomics-partner/);
});

// --- Wave 15 root document truth ---------------------------------------------
//
// Guards for W15-R7 F01-F21 and W15-R4-07 (root part). Each one pins a fact the
// docs stated wrongly, so the next edit fails the root suite instead of
// re-introducing the stale claim.

/** Live operator markdown: shipped root/docs/references (archive excluded), stage contracts, backend entrypoints and _config. */
function wave15LiveDocs(root) {
  const files = shippedMarkdown(root).filter((rel) => !rel.startsWith("_archive/"));
  files.push(...stageContextDocs(root));
  files.push(...clientHandoverMarkdown(root));
  for (const rel of ["functions/README.md", "functions/AGENTS.md"]) {
    if (existsSync(path.join(root, rel))) files.push(rel);
  }
  const configDir = path.join(root, "_config");
  if (existsSync(configDir)) {
    for (const entry of readdirSync(configDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) files.push(`_config/${entry.name}`);
    }
  }
  return [...new Set(files)].sort();
}

/** Problems for a line rule: fail when `pattern` matches and `exoneration` does not. */
function lineRuleProblems(name, text, pattern, exoneration, message) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!pattern.test(line)) return;
    if (exoneration && exoneration.test(line)) return;
    problems.push(`${name}:${index + 1} ${message}: ${line.trim().slice(0, 160)}`);
  });
  return problems;
}

/**
 * Blank-line-separated blocks (a markdown paragraph or bullet) with the line
 * they start at and their text flattened to one line. Prose wraps, so a rule
 * that is stated across two lines must be judged per block, not per line.
 */
function textBlocks(text) {
  const blocks = [];
  let current = [];
  let start = 0;
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") {
      if (current.length) blocks.push({ start, text: current.join(" ") });
      current = [];
      return;
    }
    if (!current.length) start = index;
    current.push(line.trim());
  });
  if (current.length) blocks.push({ start, text: current.join(" ") });
  return blocks;
}

/** Runs a detector over every live operator doc and returns the flattened problems. */
function liveDocProblems(detector) {
  return wave15LiveDocs(ROOT).flatMap((rel) =>
    detector(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
}

/**
 * W15-R7-F01: a kitchen rejection/cancel parks a PENDING refund request for
 * staff approval - it never auto-refunds (recorded 2026-09-23 decision;
 * order_flow.md §3).
 */
const AUTO_KOT_REFUND = /auto[- ]?refund|automatically\s+(?:[\w ]{0,60})?refunds?|refund[^\n]{0,40}automatically/i;
const KOT_REFUND_CONTEXT = /\bkitchen\b|\bKOT\b|item rejection|rejected item|petpooja|86ed|86ing|post-checkout|cooking/i;
const REFUND_PARKED_NOTE =
  /\b(?:not|never|no longer|parks?|parked|pending|PENDING_APPROVAL|staff[- ]approv\w*|manual(?:ly)?|decision)\b/i;

function autoKotRefundProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!AUTO_KOT_REFUND.test(line) || !KOT_REFUND_CONTEXT.test(line)) return;
    if (REFUND_PARKED_NOTE.test(line)) return;
    problems.push(`${name}:${index + 1} claims an automatic refund: ${line.trim().slice(0, 160)}`);
  });
  return problems;
}

test("no doc claims an automatic KOT-rejection refund", () => {
  // references/changelog.md is a historical record: its entries describe what
  // shipped at the time, not current behaviour.
  const problems = wave15LiveDocs(ROOT)
    .filter((rel) => rel !== "references/changelog.md")
    .flatMap((rel) => autoKotRefundProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")));
  assert.deepEqual(problems, [], problems.join("\n"));
  const spec = readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8");
  assert.match(spec, /never auto-refunds/i, "the backend spec must say KOT rejection never auto-refunds");
  assert.match(spec, /PENDING_APPROVAL/, "the backend spec must name the staff-approval marker");
});

/**
 * W30-R7-4: delivery cash is refused by policy (owner 2026-11-26):
 * `assertCashOnDeliveryAllowed` refuses every delivery order with 409
 * COURIER_COD_DISABLED, so cash is a counter lane for takeaway/dine-in only.
 * order_flow.md still said cash settles "at counter or doorstep".
 */
const DOORSTEP_CASH_CLAIM =
  /\bcash on delivery\b|\b(?:cash|COD|settle[ds]?|settlement|pay(?:ment)?)\b[^\n.]{0,80}\b(?:doorstep|door[- ]step)\b|\b(?:doorstep|door[- ]step)\b[^\n.]{0,80}\b(?:cash|COD|settle[ds]?|settlement|pay(?:ment)?)\b/i;
const DELIVERY_CASH_DENIAL =
  /\b(?:refus\w*|disabled|denied|not (?:available|allowed|accepted|offered)|online[- ]only|counter[- ]only|prepaid|no cash|409|COURIER_COD_DISABLED|zero|0)\b/i;

/** Prose wraps, so judge the whole paragraph/bullet block, not one line. */
function doorstepCashProblems(name, text) {
  const problems = [];
  for (const block of textBlocks(text)) {
    if (!DOORSTEP_CASH_CLAIM.test(block.text)) continue;
    if (DELIVERY_CASH_DENIAL.test(block.text)) continue;
    problems.push(`${name}:${block.start + 1} offers doorstep/delivery cash: ${block.text.slice(0, 160)}`);
  }
  return problems;
}

test("no current doc offers cash at the doorstep or for delivery", () => {
  const problems = wave15LiveDocs(ROOT).flatMap((rel) =>
    doorstepCashProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, "references/order_flow.md"), "utf8"),
    /COURIER_COD_DISABLED/,
    "order_flow.md must state the enforced delivery-cash refusal",
  );

  // Non-vacuity: the old wording fails, the denial form passes.
  assert.equal(doorstepCashProblems("fixture.md", "- settled at counter or doorstep.").length, 1);
  assert.deepEqual(
    doorstepCashProblems("fixture.md", "- Delivery cash at the doorstep is refused with 409 COURIER_COD_DISABLED."),
    [],
  );
});

/**
 * W15-R7-F02: branch scope in rules is registry-only. The ID-token
 * `branchIds` claim is never consulted for scope (firestore.rules ownsBranch,
 * middleware requireRole overwrites the caller scope from admins/{uid}).
 */
const TOKEN_BRANCH_SCOPE =
  /request\.auth\.token[^\n]{0,100}branchIds|token\.branchIds|token\s+`branchIds`|`branchIds`[^\n]{0,50}token|branchIds[^\n]{0,40}(?:from|in)\s+the\s+(?:ID\s+)?token/i;
const TOKEN_SCOPE_DENIAL =
  /\b(?:never|not|no longer|isn't|stale|ignored|removed|superseded)\b|grants nothing|cannot/i;

test("no doc says the token branchIds claim grants branch scope", () => {
  const problems = liveDocProblems((rel, text) =>
    lineRuleProblems(
      rel,
      text,
      TOKEN_BRANCH_SCOPE,
      TOKEN_SCOPE_DENIAL,
      "presents the ID-token branchIds claim as branch scope",
    ),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, "references/rbac.md"), "utf8"),
    /ID-token `branchIds` claim is NEVER consulted/,
  );
  assert.match(
    readFileSync(path.join(ROOT, "references/firebase_security.md"), "utf8"),
    /never the ID-token `branchIds` claim/,
  );
});

/**
 * W15-R7-F03: the FCM allowlist is branch_<id>_orders, branch_<id>_tickets,
 * regional_managers, superadmins and tickets_escalated; the kitchen alarm is
 * new_order.wav. Older topic names may survive only as labelled history.
 */
const STALE_FCM_TOKENS = [
  [/`order_\{orderId\}`|`order_\{id\}`/, "order_{orderId} topic"],
  [/`branch_\{branchId\}`|`branch_\{id\}`/, "branch_{branchId} topic"],
  [/`chat_\{pairId\}`/, "chat_{pairId} topic"],
  [/`upcoming_\{branchId\}`|`upcoming_\*`/, "upcoming_{branchId} topic"],
  [/`support_ticket_\{ticketId\}`/, "support_ticket_{ticketId} topic"],
  [/`brand`\s*(?:topic|\|)/, "brand topic"],
  [/new_order_chime\.mp3/, "new_order_chime.mp3 alarm"],
];
const FCM_TOKEN_RETIREMENT = /\b(?:no longer|historical|retired|superseded|not published|rejected|not an allowed|never)\b/i;

function staleFcmTokenProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    for (const [pattern, label] of STALE_FCM_TOKENS) {
      if (!pattern.test(line) || FCM_TOKEN_RETIREMENT.test(line)) continue;
      problems.push(`${name}:${index + 1} advertises the retired ${label}: ${line.trim().slice(0, 160)}`);
    }
  });
  return problems;
}

test("no doc advertises a retired FCM topic or the old chime file", () => {
  const problems = liveDocProblems(staleFcmTokenProblems);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(
    !/new_order_chime\.mp3/.test(readFileSync(path.join(ROOT, "references/push_notifications.md"), "utf8")),
    "push_notifications.md still names the old chime file",
  );
});

/**
 * W15-R7-F04 / W16-R7-F01: Shadowfax's static shared header authenticates only
 * when a human has set SHADOWFAX_CONTRACT_VERIFIED=true; HMAC over the raw body
 * is primary. A live doc must never hand out a bare `=true` assignment (that
 * enables unverified live traffic and the weaker static-header path) - only
 * conditional prose ("only when ... =true") may name the flag.
 */
const SHADOWFAX_CONTRACT_BARE_TRUE = /^\s*(?:-\s*)?`?SHADOWFAX_CONTRACT_VERIFIED`?\s*=\s*true\b/i;
const SHADOWFAX_CONTRACT_CONDITIONAL = /\b(?:only when|when|after|once|until|if|never|not|no|must stay|stays?|remains?|keep|do not)\b/i;

function shadowfaxAuthProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (SHADOWFAX_CONTRACT_BARE_TRUE.test(line) && !SHADOWFAX_CONTRACT_CONDITIONAL.test(line)) {
      problems.push(`${name}:${index + 1} sets SHADOWFAX_CONTRACT_VERIFIED=true without a contract condition: ${line.trim().slice(0, 160)}`);
    }
  });
  // W24-R7-F05: the gate sentence wraps in the keys request, so judge the
  // whole paragraph: a static header named anywhere in it needs the flag.
  for (const block of textBlocks(text)) {
    if (!/x-shadowfax-signature/i.test(block.text)) continue;
    if (!/static|shared secret/i.test(block.text)) continue;
    if (/SHADOWFAX_CONTRACT_VERIFIED/.test(block.text)) continue;
    problems.push(`${name}:${block.start + 1} static Shadowfax secret without the contract flag: ${block.text.slice(0, 160)}`);
  }
  return problems;
}

test("Shadowfax static-header auth is documented behind SHADOWFAX_CONTRACT_VERIFIED", () => {
  const problems = liveDocProblems(shadowfaxAuthProblems);
  assert.deepEqual(problems, [], problems.join("\n"));
  const routing = readFileSync(path.join(ROOT, "references/delivery_routing.md"), "utf8");
  assert.match(routing, /HMAC-SHA256 (?:raw body|over the raw body)/i, "the primary HMAC check must be documented");
  assert.match(
    readFileSync(path.join(ROOT, "RELEASE_AND_INTEGRATION_GUIDE.md"), "utf8"),
    /^SHADOWFAX_CONTRACT_VERIFIED=false$/m,
    "the production env template must keep the contract flag false",
  );
});

/**
 * W20-R7-F01: dispatch docs presented Borzo/Shadowfax as "live" partners while
 * Borzo has only been proven on its TEST host and Shadowfax refuses traffic
 * until a human sets SHADOWFAX_CONTRACT_VERIFIED=true plus a production webhook
 * secret. Any line naming a provider and "live" must carry that qualification.
 */
const DISPATCH_LIVE_DOCS = [
  "references/ui_ux_spec.md",
  "references/backend_upgrade_spec.md",
  "references/demo_presentation_script.md",
  "references/delivery_routing.md",
  "STORE_LISTINGS_DRAFT.md",
];
const DISPATCH_LIVE_CLAIM =
  /\b(?:Borzo|Shadowfax)\b[^\n]{0,100}\blive\b|\blive\b[^\n]{0,100}\b(?:Borzo|Shadowfax)\b/i;
const DISPATCH_LIVE_QUALIFIER =
  /\b(?:test[-\s]?host|disabled|contract|SHADOWFAX_CONTRACT_VERIFIED|not live|no live|never|unconfirmed|pending|adapters?|probe|retired|historical|superseded|conditional|only when|captured|webhook secret)\b/i;

function dispatchLiveClaimProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!DISPATCH_LIVE_CLAIM.test(line)) return;
    if (DISPATCH_LIVE_QUALIFIER.test(line)) return;
    problems.push(
      `${name}:${index + 1} presents Borzo/Shadowfax as live without the adapter qualification: ${line.trim().slice(0, 160)}`,
    );
  });
  return problems;
}

test("Borzo/Shadowfax are never presented as unconditionally live dispatch partners", () => {
  const problems = DISPATCH_LIVE_DOCS.flatMap((doc) =>
    dispatchLiveClaimProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.equal(
    dispatchLiveClaimProblems("fixture.md", "Live dispatch partners are Borzo and Shadowfax.").length,
    1,
    "an unqualified live-partner claim must be rejected",
  );
  assert.deepEqual(
    dispatchLiveClaimProblems(
      "fixture.md",
      "The dispatch adapters are Borzo (test host) and Shadowfax (disabled until SHADOWFAX_CONTRACT_VERIFIED=true).",
    ),
    [],
  );
});

/**
 * W15-R7-F06: the cash/counter commission policy was confirmed by Aditya Dave
 * on 2026-12-07 - no doc may still say it is pending.
 */
const PENDING_ADITYA = /pending\s+Aditya|Aditya[^\n]{0,30}pending/i;

test("no doc still says the commercial policy is pending Aditya Dave", () => {
  const problems = liveDocProblems((rel, text) =>
    lineRuleProblems(rel, text, PENDING_ADITYA, null, "claims the confirmed policy is pending"),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8"),
    /confirmed by Aditya Dave\s+2026-12-07/i,
    "the backend spec must record the 2026-12-07 confirmation",
  );
});

/**
 * W15-R7-F07: the menu lives in `products/{productId}` (branchId + restId
 * scoped); there is no `branches/{branchId}/menu` collection and no
 * `push_order` API - the vendor route is Save Order (`/save_order`).
 */
const LEGACY_MENU_PATH = /branches\/\{[^}]+\}\/menu|branches\/<[^>]+>\/menu|products\/branches\//;
const LEGACY_PUSH_ORDER = /\bpush_order\b/;
const LEGACY_SURFACE_MARKER = /\b(?:legacy|historical|superseded|retired|deprecated|no longer|not a current)\b/i;

test("no doc describes the legacy branch menu path or push_order API as current", () => {
  const problems = [];
  for (const rel of wave15LiveDocs(ROOT)) {
    const lines = readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      const legacy = /products\/branches\//.test(line)
        ? "products/branches/{branchId}/items"
        : LEGACY_MENU_PATH.test(line)
          ? "branches/{branchId}/menu"
          : LEGACY_PUSH_ORDER.test(line)
            ? "push_order"
            : null;
      if (!legacy || LEGACY_SURFACE_MARKER.test(line)) return;
      problems.push(`${rel}:${index + 1} presents the legacy ${legacy} surface as current: ${line.trim().slice(0, 160)}`);
    });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
  const spec = readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8");
  assert.match(spec, /products\/\{productId\}/);
  assert.match(spec, /\/V1\/save_order|save_order/);
});

/** W15-R7-F08: the env block is illustrative, fail-closed and complete about mocks/endpoints. */
function envBlockProblems(text) {
  const start = text.indexOf("## 4. Environment Variables");
  const blockStart = start === -1 ? -1 : text.indexOf("```bash", start);
  const blockEnd = blockStart === -1 ? -1 : text.indexOf("```", blockStart + 7);
  if (blockStart === -1 || blockEnd === -1) return ["§4 env block missing"];
  const block = text.slice(blockStart, blockEnd);
  const problems = [];
  if (!/ILLUSTRATIVE ONLY/.test(block)) problems.push("the env block is not marked illustrative");
  if (!/functions\/\.env\.example/.test(block)) problems.push("the env block does not point at functions/.env.example");
  if (!/REFUSES to start/i.test(block)) problems.push("the env block has no production-refusal note");
  for (const token of [
    "PETPOOJA_CANCEL_URL",
    "PETPOOJA_WEBHOOK_SECRET",
    "PETPOOJA_WEBHOOK_TOKENS",
    "MOCK_BORZO_DISPATCH",
    "MOCK_SHADOWFAX_DISPATCH",
    "SHADOWFAX_CONTRACT_VERIFIED",
  ]) {
    if (!block.includes(token)) problems.push(`the env block omits ${token}`);
  }
  for (const line of block.split(/\r?\n/)) {
    if (!/PETPOOJA_(?:MENU|ORDER|CANCEL)_URL=/.test(line)) continue;
    if (!/https:\/\/[^\s]+\/V1\/(?:mapped_restaurant_menus|save_order|update_order_status)/.test(line)) {
      problems.push(`a Petpooja endpoint is not a full URL: ${line.trim().slice(0, 140)}`);
    }
  }
  return problems;
}

test("the backend spec env block is illustrative, fail-closed and complete", () => {
  const problems = envBlockProblems(readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8"));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a deployable-looking minimal env block fails", () => {
  const stale = [
    "## 4. Environment Variables",
    "```bash",
    "PETPOOJA_MENU_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1",
    "PETPOOJA_ORDER_URL=https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1",
    "MOCK_PORTER_DISPATCH=false",
    "```",
  ].join("\n");
  const problems = envBlockProblems(stale);
  assert.ok(problems.some((p) => /illustrative/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /PETPOOJA_CANCEL_URL/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /MOCK_BORZO_DISPATCH/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /not a full URL/.test(p)), problems.join("\n"));
});

/** W15-R7-F09: payments run through hosted Razorpay Checkout in the web layer; no native SDK. */
const NATIVE_RAZORPAY_SDK = /native\s+Razorpay(?:\s+SDK|\s+checkout)?|Razorpay\s+native\s+SDK/i;
const NATIVE_RAZORPAY_DENIAL = /\b(?:not|no|never|without)\b|hosted/i;

test("no doc asserts a native Razorpay SDK dependency", () => {
  const problems = liveDocProblems((rel, text) =>
    lineRuleProblems(rel, text, NATIVE_RAZORPAY_SDK, NATIVE_RAZORPAY_DENIAL, "asserts a native Razorpay SDK"),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  const spec = readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8");
  assert.match(spec, /hosted Razorpay Checkout/i);
});

/**
 * W15-R7-F11: the owner trim removed the Cart price-lock pill/countdown
 * (design_system.md). A spec must not prescribe one again.
 */
const PRICE_LOCK_UI = /price[- ]lock[^\n]{0,60}(?:pill|countdown|timer|badge)|(?:pill|countdown|timer|badge)[^\n]{0,60}price[- ]lock/i;
const PRICE_LOCK_UI_DENIAL = /\b(?:no|not|never|remove[ds]?|superseded|retired)\b/i;

test("no design doc prescribes a Cart price-lock pill or countdown", () => {
  const problems = [];
  for (const rel of ["references/ui_ux_spec.md", "_config/design_system.md"]) {
    problems.push(
      ...lineRuleProblems(
        rel,
        readFileSync(path.join(ROOT, rel), "utf8"),
        PRICE_LOCK_UI,
        PRICE_LOCK_UI_DENIAL,
        "prescribes a price-lock pill/countdown",
      ),
    );
  }
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, "_config/design_system.md"), "utf8"),
    /Cart has no price-lock pill\/countdown/,
  );
});

/**
 * W16-R7-F08: the app-flow diagram listed "Price Lock" in the Cart column even
 * though the visible pill/countdown was trimmed. Only a background price
 * protection may be named there.
 */
function appFlowPriceLockProblems(text) {
  const start = text.indexOf("APP FLOW");
  if (start === -1) return ["the app-flow diagram is missing"];
  const block = text.slice(start, text.indexOf("```", start));
  const problems = [];
  block.split(/\r?\n/).forEach((line, index) => {
    if (!/Price Lock/i.test(line)) return;
    if (/\b(?:background|not visible|non-visible|no pill|protection only)\b/i.test(line)) return;
    problems.push(`app-flow diagram line ${index + 1} still lists a visible Price Lock: ${line.trim().slice(0, 140)}`);
  });
  return problems;
}

test("the app-flow diagram names no visible Cart price lock", () => {
  const problems = appFlowPriceLockProblems(readFileSync(path.join(ROOT, "references/ui_ux_spec.md"), "utf8"));
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.equal(
    appFlowPriceLockProblems(["APP FLOW", "|  [ Cart Screen ]  └─ Price Lock  |", "```"].join("\n")).length,
    1,
  );
  assert.deepEqual(
    appFlowPriceLockProblems(["APP FLOW", "|  [ Cart Screen ]  └─ Background price protection (no pill)  |", "```"].join("\n")),
    [],
  );
});

/**
 * W15-R7-F12: the checkout bill example must add up under the exclusive-GST
 * engine: 5% on the discounted net food, 5% on packaging, delivery untaxed.
 */
function billExampleProblems(text) {
  const blockStart = text.indexOf("### 3.5");
  const blockEnd = text.indexOf("### 3.6", blockStart);
  if (blockStart === -1 || blockEnd === -1) return ["the checkout bill example is missing"];
  const block = text.slice(blockStart, blockEnd);
  const patterns = {
    itemTotal: /Item Total:\s*₹([\d.]+)/,
    coupon: /Coupon Discount:\s*-₹([\d.]+)/,
    packing: /Packing:\s*₹([\d.]+)/,
    gstFood: /GST \(5%\):\s*₹([\d.]+)\s+on\s+₹([\d.]+)\s+food/,
    gstPack: /₹([\d.]+)\s+on\s+₹([\d.]+)\s+packing/,
    toPay: /To Pay:\s*₹([\d.]+)/,
    stickyCta: /PAY\s*₹([\d.]+)/,
  };
  const matches = Object.fromEntries(
    Object.entries(patterns).map(([key, pattern]) => [key, pattern.exec(block)]),
  );
  const problems = Object.entries(matches)
    .filter(([, match]) => !match)
    .map(([key]) => `the bill example has no ${key}`);
  if (problems.length) return problems;

  const round2 = (value) => Math.round(value * 100) / 100;
  const itemTotal = Number(matches.itemTotal[1]);
  const coupon = Number(matches.coupon[1]);
  const packing = Number(matches.packing[1]);
  const gstFood = Number(matches.gstFood[1]);
  const gstFoodBase = Number(matches.gstFood[2]);
  const gstPack = Number(matches.gstPack[1]);
  const gstPackBase = Number(matches.gstPack[2]);
  const toPay = Number(matches.toPay[1]);
  const stickyCta = Number(matches.stickyCta[1]);
  const netFood = round2(itemTotal - coupon);
  if (gstFoodBase !== netFood) problems.push(`GST food base ${gstFoodBase} is not the discounted net food ${netFood}`);
  if (round2(gstFood) !== round2(netFood * 0.05)) problems.push(`food GST ${gstFood} is not 5% of ${netFood}`);
  if (gstPackBase !== packing) problems.push(`packaging GST base ${gstPackBase} is not the packing fee ${packing}`);
  if (round2(gstPack) !== round2(packing * 0.05)) problems.push(`packaging GST ${gstPack} is not 5% of ${packing}`);
  const expected = round2(netFood + packing + gstFood + gstPack);
  if (round2(toPay) !== expected) problems.push(`To Pay ${toPay} is not ${expected} (net food + packing + GST)`);
  if (round2(stickyCta) !== round2(toPay)) problems.push(`the sticky CTA asks ₹${stickyCta} but To Pay is ₹${toPay}`);
  if (itemTotal >= 300 && !/Delivery Fee:\s*FREE/.test(block)) problems.push("delivery must be FREE at a ₹300+ food subtotal");
  return problems;
}

test("the checkout bill example adds up under the exclusive-GST engine", () => {
  const problems = billExampleProblems(readFileSync(path.join(ROOT, "references/ui_ux_spec.md"), "utf8"));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the old GST-on-undiscounted bill example fails the arithmetic guard", () => {
  const stale = [
    "### 3.5 Checkout",
    "| Item Total: ₹380 | Coupon Discount: -₹50 |",
    "| GST (5%): ₹19 on ₹380 food | ₹0.25 on ₹5 packing |",
    "| Packing: ₹5 | Delivery Fee: FREE |",
    "| To Pay: ₹354 |",
    "| [ PAY ₹350 SECURELY / PLACE ORDER ] |",
    "### 3.6 Tracking",
  ].join("\n");
  const problems = billExampleProblems(stale);
  assert.ok(problems.length > 0, "the wrong bill must not pass");
  assert.ok(problems.some((problem) => /sticky CTA/.test(problem)), `the CTA mismatch must be reported: ${problems.join("\n")}`);
});

/** W15-R7-F13: the branch-create residual is resolved by the current rules. */
test("the accepted branch-create residual is marked resolved against the current gate", () => {
  const text = readFileSync(path.join(ROOT, "references/accepted-residuals.md"), "utf8");
  const start = text.indexOf("## 6.");
  const section = text.slice(start, text.indexOf("## 7.", start));
  assert.ok(start !== -1 && section.length > 0, "residual §6 missing");
  assert.match(section, /RESOLVED 2026-12-19/);
  assert.match(section, /storeStatusMarkerAbsentOnCreate\(\)/);
  assert.match(section, /branchGateFieldsAbsentOnCreate\(\)/);
  assert.doesNotMatch(section, /Branch create is not gated/i, "the stale not-gated claim is back");
});

/** W15-R7-F14: every workflow runs Node 22 (functions/package.json engines). */
function workflowFiles(root) {
  const found = [];
  const walk = (rel) => {
    const full = path.join(root, rel);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const child = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (/\.ya?ml$/.test(entry.name)) found.push(child);
    }
  };
  walk(".github/workflows");
  walk("functions/.github/workflows");
  return found;
}

test("no workflow pins Node 20: functions requires Node 22", () => {
  const files = workflowFiles(ROOT);
  assert.ok(files.length >= 8, `expected the workflow set, found ${files.length}`);
  for (const required of ["functions/.github/workflows/ci.yml", ".github/workflows/android-release-aab.yml"]) {
    assert.ok(files.includes(required), `${required} must be in the scanned set`);
  }
  const problems = [];
  for (const rel of files) {
    readFileSync(path.join(ROOT, rel), "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        const match = /node-version:\s*["']?(\d+)/.exec(line);
        if (match && Number(match[1]) < 22) problems.push(`${rel}:${index + 1} pins Node ${match[1]}`);
      });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "functions/package.json"), "utf8"));
  assert.equal(String(pkg.engines.node), "22");
});

/** W15-R7-F15/F16: main is the only long-lived branch; Route and Porter are retired. */
test("the loop prompt pushes main and never pursues retired Route/Porter", () => {
  const rel = "LOOP_PROMPT_120.md";
  const text = readFileSync(path.join(ROOT, rel), "utf8");
  assert.doesNotMatch(text, /origin\/master/);
  const problems = text.split(/\r?\n/).flatMap((line, index) => {
    if (!/\bRoute\b|\bPorter\b/.test(line)) return [];
    if (/\b(?:retired|retirement|historical|superseded)\b/i.test(line)) return [];
    return [`${rel}:${index + 1} sends the loop after a retired integration: ${line.trim().slice(0, 140)}`];
  });
  assert.deepEqual(problems, [], problems.join("\n"));

  const status = readFileSync(path.join(ROOT, "RELEASE_STATUS_2026-12-09.md"), "utf8");
  assert.doesNotMatch(status, /Route\s+IDs?/i, "the brand ask still requests Route IDs");
});

/**
 * W15-R7-F17 + W23-R7-F04 + W24-R7-F04: PETPOOJA_SANDBOX_MAPPING_CODE is dead
 * config in the Functions runtime (no functions/src code reads it, but the
 * standalone dev probe scripts under scripts/ still accept it as a manual
 * override); the DEMO outlet's linked binding
 * (branch_secrets.petpoojaStoreId = `31z58ciw0h`, its real menu-sharing code,
 * echoed as restID by the sandbox save-order API) is the restID source. No doc
 * may present the dead env var / generic "mapping code" config as the restID
 * source without saying so, and a "dead config" claim must say where it is
 * dead instead of the false blanket "read by no code".
 */
const MAPPING_CODE_AS_RESTID =
  /restID[^\n]{0,160}(?:PETPOOJA_SANDBOX_MAPPING_CODE|mapping code)|(?:PETPOOJA_SANDBOX_MAPPING_CODE|mapping code)[^\n]{0,160}restID/i;
const MAPPING_CODE_DENIAL =
  /\b(?:not|never|isn't)\b|dead\s+config|dead\s+in\s+the\s+Functions\s+runtime|no\s+functions\/src\s+code|manual\s+override/i;
const MAPPING_CODE_DEAD_CLAIM =
  /PETPOOJA_SANDBOX_MAPPING_CODE`?[^.]{0,80}dead config|dead config[^.]{0,80}PETPOOJA_SANDBOX_MAPPING_CODE/i;
const MAPPING_CODE_RUNTIME_QUALIFIER = /Functions runtime|functions\/src/i;
const MAPPING_CODE_PROBE_QUALIFIER = /scripts\/|dev probe|manual override/i;

/** A "dead config" claim must scope it to the Functions runtime and note the dev probes. */
function mappingCodeQualificationProblems(name, text) {
  const problems = [];
  for (const block of textBlocks(text)) {
    if (!MAPPING_CODE_DEAD_CLAIM.test(block.text)) continue;
    if (!MAPPING_CODE_RUNTIME_QUALIFIER.test(block.text)) {
      problems.push(`${name}:${block.start + 1} calls the mapping code dead config without scoping it to the Functions runtime`);
    }
    if (!MAPPING_CODE_PROBE_QUALIFIER.test(block.text)) {
      problems.push(`${name}:${block.start + 1} omits that standalone dev probe scripts may still read the mapping code`);
    }
  }
  return problems;
}

test("no doc presents the dead Petpooja mapping code as the restID source", () => {
  const problems = liveDocProblems((rel, text) => [
    ...lineRuleProblems(
      rel,
      text,
      MAPPING_CODE_AS_RESTID,
      MAPPING_CODE_DENIAL,
      "presents the dead mapping code as restID",
    ),
    ...mappingCodeQualificationProblems(rel, text),
  ]);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, "STORE_SUBMISSION_GUIDE.md"), "utf8"),
    /PETPOOJA_SANDBOX_MAPPING_CODE` is dead config in the Functions runtime/,
  );
});

test("REGRESSION: pairing a restID with the mapping code is rejected unless denied", () => {
  const paired = "restID for each outlet (mapping code `31z58ciw0h`)";
  assert.match(paired, MAPPING_CODE_AS_RESTID);
  assert.doesNotMatch(paired, MAPPING_CODE_DENIAL);

  const denied = "restID is NOT the mapping code; PETPOOJA_SANDBOX_MAPPING_CODE is dead config";
  assert.match(denied, MAPPING_CODE_AS_RESTID);
  assert.match(denied, MAPPING_CODE_DENIAL);

  // The env-var form is covered in either order.
  assert.match("PETPOOJA_SANDBOX_MAPPING_CODE supplies the restID", MAPPING_CODE_AS_RESTID);
});

test("REGRESSION: a blanket 'read by no code' mapping-code claim is rejected", () => {
  const blanket = "PETPOOJA_SANDBOX_MAPPING_CODE is dead config read by no code, never the source";
  assert.equal(
    mappingCodeQualificationProblems("fixture.md", blanket).length,
    2,
    "the unqualified claim must fail both the runtime scope and the dev-probe note",
  );
  const qualified =
    "PETPOOJA_SANDBOX_MAPPING_CODE is dead config in the Functions runtime (no functions/src code reads it); " +
    "standalone dev probe scripts under scripts/ may still accept it as a manual override";
  assert.deepEqual(mappingCodeQualificationProblems("fixture.md", qualified), []);
  // Pairing it with a restID without a denial still fails, qualified or not.
  const paired = "restID comes from PETPOOJA_SANDBOX_MAPPING_CODE for each outlet";
  assert.match(paired, MAPPING_CODE_AS_RESTID);
  assert.doesNotMatch(paired, MAPPING_CODE_DENIAL);
});

/**
 * W15-R7-F18: 137.23.58.8 / 103.250.137.67 are old egress addresses; the
 * current production egress is the static 34.180.60.7.
 */
const OLD_EGRESS_IPS = ["137.23.58.8", "103.250.137.67"];
const EGRESS_HISTORICAL_NOTE = /\b(?:old|historical|superseded|obsolete|previous|then-reserved|at the time|do not send)\b/i;

test("old egress IPs are labelled historical and the current egress is named", () => {
  const problems = [];
  for (const rel of wave15LiveDocs(ROOT)) {
    readFileSync(path.join(ROOT, rel), "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        if (!OLD_EGRESS_IPS.some((ip) => line.includes(ip))) return;
        if (EGRESS_HISTORICAL_NOTE.test(line)) return;
        problems.push(`${rel}:${index + 1} prints an old egress IP as current: ${line.trim().slice(0, 160)}`);
      });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(
    readFileSync(path.join(ROOT, "references/petpooja_save_order_api.md"), "utf8"),
    /34\.180\.60\.7/,
    "the probe table must name the current production egress",
  );
});

/** W15-R7-F19: tracked config and tooling files carry no absolute developer-machine path. */
const ABSOLUTE_PATH_CONFIG_FILES = [
  "opencode.jsonc",
  "scripts/render-aditya-credentials.mjs",
  "developer-resources/provider-toolkit-20261029/repositories.json",
];

test("tracked config and tooling files carry no absolute developer-machine paths", () => {
  for (const rel of ABSOLUTE_PATH_CONFIG_FILES) {
    assert.equal(existsSync(path.join(ROOT, rel)), true, `${rel} missing`);
    readFileSync(path.join(ROOT, rel), "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        assert.doesNotMatch(
          line,
          ABSOLUTE_USER_PATH,
          `${rel}:${index + 1} absolute developer path: ${line.trim().slice(0, 140)}`,
        );
      });
  }
  const opencode = readFileSync(path.join(ROOT, "opencode.jsonc"), "utf8");
  assert.match(opencode, /\{env:APPDATA\}/, "opencode.jsonc must resolve tool paths from the environment");
  assert.match(opencode, /\{env:LOCALAPPDATA\}/, "opencode.jsonc must resolve local tool paths from the environment");
  const renderer = readFileSync(path.join(ROOT, "scripts/render-aditya-credentials.mjs"), "utf8");
  assert.match(renderer, /BURGONOMICS_COMMS_DIR/, "the renderer must accept an env-driven comms directory");
  const repositories = JSON.parse(
    readFileSync(path.join(ROOT, "developer-resources/provider-toolkit-20261029/repositories.json"), "utf8"),
  );
  for (const repo of repositories) {
    assert.doesNotMatch(repo.path, /^[A-Za-z]:[\\/]/, `repositories.json path must be relative: ${repo.path}`);
    assert.match(repo.path, /^repos\//, `repositories.json path must be toolkit-relative: ${repo.path}`);
  }
});

/** W15-R7-F20: production has no runtime customer mocks to "resume" on rollback. */
const MOCK_RESUME_CLAIM = /mocks?\s+(?:resume|return|come back)|resume[s]?\s+instantly|mock mode resumes/i;

test("no doc claims production mocks resume on rollback", () => {
  const problems = liveDocProblems((rel, text) =>
    lineRuleProblems(rel, text, MOCK_RESUME_CLAIM, /\bdo not\b|\bno\b|\bnever\b/i, "claims mocks resume"),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  const runbook = readFileSync(path.join(ROOT, "PRODUCTION_RUNBOOK.md"), "utf8");
  assert.match(runbook, /VITE_PETPOOJA_ENABLED=false/);
  assert.match(runbook, /fail closed/i);
  assert.match(runbook, /mocks do not "resume"/i);
});

/** W15-R7-F21: vendor threads use role aliases, never a named person's mailbox. */
const VENDOR_EMAIL_DOMAINS = ["petpooja.com", "borzodelivery.com", "shadowfax.in", "razorpay.com", "porter.in"];
const GENERIC_VENDOR_MAILBOX =
  /^(?:support|api\.in|hello|website\.queries|api|info|sales|contact|onboarding|integration|developers?|help)$/i;

function personalVendorEmailProblems(name, text) {
  const problems = [];
  const pattern = new RegExp(
    `[A-Za-z0-9._%+-]+@(?:${VENDOR_EMAIL_DOMAINS.map((domain) => domain.replace(/\./g, "\\.")).join("|")})`,
    "gi",
  );
  for (const match of text.matchAll(pattern)) {
    const [address] = match;
    const [local, domain] = address.split("@");
    if (GENERIC_VENDOR_MAILBOX.test(local)) continue;
    problems.push(`${name}: a personal vendor mailbox at ${domain} (use a role alias)`);
  }
  return problems;
}

test("vendor mail threads use role aliases, not personal mailboxes", () => {
  const problems = liveDocProblems(personalVendorEmailProblems);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a named vendor mailbox fails, a generic company mailbox passes", () => {
  assert.equal(personalVendorEmailProblems("fixture.md", "shivam.tiwari1@petpooja.com").length, 1);
  assert.deepEqual(personalVendorEmailProblems("fixture.md", "support@petpooja.com, api.in@borzodelivery.com, hello@shadowfax.in"), []);
});

/**
 * W23-R7-F01: client-handover/** used to be excluded from the live-doc guards
 * (`wave15LiveDocs`, `operatorMarkdown`), so a handover note could carry a
 * personal vendor mailbox, an absolute developer path, a retired FCM topic or
 * an unqualified Shadowfax auth claim and stay green. It is in both sets now;
 * the negative fixtures below prove each detector still fires there.
 */
test("client-handover docs are held to the live-doc truth guards", () => {
  const handover = wave15LiveDocs(ROOT).filter((rel) => rel.startsWith("client-handover/"));
  assert.ok(handover.length >= 5, `expected client-handover markdown in the live-doc set, found ${handover.length}`);
  assert.ok(
    operatorMarkdown(ROOT).some((rel) => rel.startsWith("client-handover/")),
    "the absolute-developer-path guard must read client-handover too",
  );

  assert.equal(
    personalVendorEmailProblems("client-handover/fixture.md", "write to shivam.tiwari1@petpooja.com").length,
    1,
  );
  assert.match(`repo at ${["C:", "Users", "someone", "x"].join("\\")}`, ABSOLUTE_USER_PATH);
  assert.equal(staleFcmTokenProblems("client-handover/fixture.md", "subscribe to `order_{orderId}`").length, 1);
  assert.equal(
    shadowfaxAuthProblems("client-handover/fixture.md", "| webhook | static shared secret in `x-shadowfax-signature` |").length,
    1,
  );
  // W24-R7-F05: the same sentence wrapped across lines must still fail, and the
  // gate sentence makes it pass.
  assert.equal(
    shadowfaxAuthProblems(
      "client-handover/fixture.md",
      "The static shared secret arrives in\n`x-shadowfax-signature`.",
    ).length,
    1,
    "a wrapped static-header mention must not escape the guard",
  );
  assert.deepEqual(
    shadowfaxAuthProblems(
      "client-handover/fixture.md",
      "The static shared secret arrives in\n`x-shadowfax-signature` (accepted only when `SHADOWFAX_CONTRACT_VERIFIED=true`).",
    ),
    [],
  );
});

/**
 * W18-R7-F04: stage evidence is not exempt from the role-alias rule. The
 * Petpooja round-3 reply listed four named vendor mailboxes in its To: header,
 * so the tracked stage text evidence is scanned with the same detector.
 */
const STAGE_TEXT_EVIDENCE = /\.(?:md|txt|json|jsonl|html|eml)$/i;
const STAGE_EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;

test("stage evidence carries no named vendor personal mailbox", () => {
  const problems = [];
  let scanned = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!STAGE_TEXT_EVIDENCE.test(entry.name) || statSync(full).size > STAGE_EVIDENCE_MAX_BYTES) continue;
      scanned += 1;
      problems.push(
        ...personalVendorEmailProblems(
          path.relative(ROOT, full).replace(/\\/g, "/"),
          readFileSync(full, "utf8"),
        ),
      );
    }
  };
  walk(path.join(ROOT, "stages"));
  assert.ok(scanned >= 300, `expected the stage text evidence set, scanned ${scanned}`);
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * W18-R4-08: `VITE_FCM_ENABLED` is read by no src code (the partner
 * `.env.example` marks it LEGACY / NO CODE); only `VITE_PUSH_ENABLED` is a real
 * customer kill-switch. An owner doc must never ask for the dead switch.
 */
test("owner docs never ask for the no-code VITE_FCM_ENABLED push switch", () => {
  for (const doc of ["client-handover/OWNER_INFO_NEEDED.md", "STORE_SUBMISSION_GUIDE.md"]) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.doesNotMatch(text, /enable flag \(in scope\?\)/i, `${doc}: the no-code enable-flag ask is back`);
    text.split(/\r?\n/).forEach((line, index) => {
      if (!/VITE_FCM_ENABLED/.test(line)) return;
      assert.match(
        line,
        /legacy|no code|read by NO code|cannot enable/i,
        `${doc}:${index + 1} presents VITE_FCM_ENABLED as a working switch: ${line.trim().slice(0, 160)}`,
      );
    });
  }
});

/**
 * W15-R4-07 / W16-R7-F03: MOBILE_PRODUCTION_ENV placement is one fact stated
 * the same way everywhere: the root Android signed lane reads it from the root
 * android-release-* environments, the partner repo stores no such secret, and
 * the iOS lanes depend on their own repo/environment secrets.
 */
const MOBILE_ENV_PLACEMENT_DOCS = [
  "STORE_SUBMISSION_GUIDE.md",
  "client-handover/STORE_SUBMISSION_CHECKLIST.md",
  "references/changelog.md",
  "client-handover/release-builds/2026-12-16/README.md",
];
const MOBILE_ENV_PLACEMENT_SENTENCE =
  "`MOBILE_PRODUCTION_ENV` placement: the root Android signed lane (`.github/workflows/android-release-aab.yml`) uses the root `android-release-customer` / `android-release-partner` environments; the partner repo itself stores no such secret; the iOS lanes depend on their own repo/environment secrets.";

test("every release doc states MOBILE_PRODUCTION_ENV placement the same way", () => {
  for (const rel of MOBILE_ENV_PLACEMENT_DOCS) {
    const flat = readFileSync(path.join(ROOT, rel), "utf8").replace(/^\s*>\s?/gm, "").replace(/\s+/g, " ");
    assert.ok(flat.includes(MOBILE_ENV_PLACEMENT_SENTENCE), `${rel}: canonical MOBILE_PRODUCTION_ENV placement sentence missing`);
    assert.doesNotMatch(
      flat,
      /MOBILE_PRODUCTION_ENV[^.]{0,80}populated (?:for|in) both app repos/i,
      `${rel}: the stale both-repos claim is back`,
    );
  }
  const record = readFileSync(path.join(ROOT, "client-handover/release-builds/2026-12-16/README.md"), "utf8");
  assert.match(record, /corrected\s+2026-12-19/);
});

/** Non-vacuity proof for the Wave 15 line detectors: each stale shape fails, its fix passes. */
test("REGRESSION: the Wave 15 detectors reject their stale lines", () => {
  // F01
  assert.equal(
    autoKotRefundProblems("fixture.md", "Kitchen item rejection triggers auto-refund of the differential amount.").length,
    1,
  );
  assert.deepEqual(
    autoKotRefundProblems("fixture.md", "Kitchen item rejection never auto-refunds; it parks a PENDING request for staff approval."),
    [],
  );
  // F02 (W16-R7-F02): 86ing during cooking is the same parked-refund path.
  assert.equal(
    autoKotRefundProblems("fixture.md", "If an item is 86ed during cooking, a partial refund is automatically triggered via Razorpay.").length,
    1,
  );
  assert.equal(
    autoKotRefundProblems("fixture.md", "A post-checkout 86ing never auto-refunds; it parks a PENDING refund request for staff approval.").length,
    0,
  );
  // F02
  assert.equal(
    lineRuleProblems("fixture.md", "Branch scope comes from the token `branchIds` array.", TOKEN_BRANCH_SCOPE, TOKEN_SCOPE_DENIAL, "token scope").length,
    1,
  );
  assert.deepEqual(
    lineRuleProblems("fixture.md", "The ID-token `branchIds` claim is never consulted.", TOKEN_BRANCH_SCOPE, TOKEN_SCOPE_DENIAL, "token scope"),
    [],
  );
  // F03
  assert.equal(staleFcmTokenProblems("fixture.md", "Subscribe to `order_{orderId}` for updates.").length, 1);
  assert.deepEqual(staleFcmTokenProblems("fixture.md", "Historical topic names (`order_{orderId}`, `chat_{pairId}`) are no longer published."), []);
  // F04
  assert.equal(shadowfaxAuthProblems("fixture.md", "| webhook | static shared secret in `x-shadowfax-signature` |").length, 1);
  assert.deepEqual(
    shadowfaxAuthProblems("fixture.md", "| webhook | static shared secret in `x-shadowfax-signature` only when `SHADOWFAX_CONTRACT_VERIFIED=true` |"),
    [],
  );
  // F01 (W16-R7-F01): a bare =true assignment is never a documented default.
  assert.equal(shadowfaxAuthProblems("fixture.md", "SHADOWFAX_CONTRACT_VERIFIED=true").length, 1);
  assert.deepEqual(shadowfaxAuthProblems("fixture.md", "SHADOWFAX_CONTRACT_VERIFIED=false"), []);
  // F09
  assert.equal(
    lineRuleProblems("fixture.md", "Payments use the native Razorpay SDK.", NATIVE_RAZORPAY_SDK, NATIVE_RAZORPAY_DENIAL, "native SDK").length,
    1,
  );
  assert.deepEqual(
    lineRuleProblems("fixture.md", "Payments use hosted Razorpay Checkout (no native Razorpay SDK).", NATIVE_RAZORPAY_SDK, NATIVE_RAZORPAY_DENIAL, "native SDK"),
    [],
  );
  // F11
  assert.equal(
    lineRuleProblems("fixture.md", "- Live amber countdown badge for the price-lock timer.", PRICE_LOCK_UI, PRICE_LOCK_UI_DENIAL, "price lock").length,
    1,
  );
  assert.deepEqual(
    lineRuleProblems("fixture.md", "- Price Lock: no price-lock pill or countdown is displayed.", PRICE_LOCK_UI, PRICE_LOCK_UI_DENIAL, "price lock"),
    [],
  );
});

// --- Wave 16 root document truth ---------------------------------------------
//
// Guards for W16-R7 F01-F14 (root-owned docs and tooling). Each pins a fact the
// docs stated wrongly so the next edit fails the root suite instead of
// re-introducing the stale claim.

/** W16-R7-F05: rules/claims/pricing citations use helper names, not line numbers. */
test("rules citations use helper names and isStaff keeps five allow call sites", () => {
  const rbac = readFileSync(path.join(ROOT, "references/rbac.md"), "utf8");
  assert.doesNotMatch(rbac, /\bL\d+\b/, "rbac.md cites line numbers again; cite helper names instead");
  const security = readFileSync(path.join(ROOT, "references/firebase_security.md"), "utf8");
  assert.doesNotMatch(security, /pricing\.engine\.ts:\d+/, "firebase_security.md cites a pricing.engine line number again");
  assert.doesNotMatch(security, /\bL\d+\b/, "firebase_security.md cites rules line numbers again");
  const rules = readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
  const staffAllows = rules
    .split(/\r?\n/)
    .filter((line) => /^\s*allow\b/.test(line) && line.includes("isStaff()"));
  assert.equal(staffAllows.length, 5, "isStaff() must keep exactly five allow call sites");
});

/**
 * W16-R7-F12: a cited users/{uid}/<sub> path must resolve in firestore_schema.md
 * or firestore.rules. The shipped token home is users/{uid}.fcmTokens.
 */
function danglingUserSubcollectionProblems(name, text, schemaText, rulesText) {
  const problems = [];
  for (const match of text.matchAll(/users\/\{uid\}\/([A-Za-z0-9_]+)/g)) {
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    const lineEnd = text.indexOf("\n", match.index);
    const line = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    if (/\b(?:not|no|never|proposed)\b/i.test(line)) continue;
    const sub = match[1];
    const inSchema = schemaText.includes(`users/{uid}/${sub}`);
    const inRules = new RegExp(`match\\s*/users/\\{userId\\}/${sub}\\b`).test(rulesText);
    if (!inSchema && !inRules) problems.push(`${name}: cites unresolved users/{uid}/${sub}`);
  }
  return problems;
}

test("user-subcollection paths cited in security docs resolve", () => {
  const security = readFileSync(path.join(ROOT, "references/firebase_security.md"), "utf8");
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const rules = readFileSync(path.join(ROOT, "firestore.rules"), "utf8");
  const problems = danglingUserSubcollectionProblems("references/firebase_security.md", security, schema, rules);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.match(schema, /device_tokens/, "firestore_schema.md must still document device_tokens");
  assert.match(security, /users\/\{uid\}\.fcmTokens/, "the shipped token home must be named");
  assert.equal(
    danglingUserSubcollectionProblems("fixture.md", "stays users/{uid}/tokens/{deviceId} gated isUser(uid)", schema, rules).length,
    1,
  );
  assert.deepEqual(
    danglingUserSubcollectionProblems("fixture.md", "users/{uid}/tokens is NOT a shipped path", schema, rules),
    [],
  );
});

/** W16-R7-F09/F10: resolved defects and superseded hosts are never presented as current. */
test("the submission guide marks the Glassdoors defect resolved and the Petpooja order host current", () => {
  const guide = readFileSync(path.join(ROOT, "STORE_SUBMISSION_GUIDE.md"), "utf8");
  guide.split(/\r?\n/).forEach((line, index) => {
    if (!/Glassdoors/.test(line)) return;
    if (!/\b(?:open|defect|must be cleaned|before (?:they|it) ship)\b/i.test(line)) return;
    assert.match(
      line,
      /\b(?:RESOLVED|closed|fixed)\b/i,
      `${index + 1}: the Glassdoors defect is presented as open: ${line.trim().slice(0, 160)}`,
    );
  });
  guide.split(/\r?\n/).forEach((line, index) => {
    if (!/PETPOOJA_ORDER_URL\s*=/.test(line)) return;
    if (!/developerapi\.petpooja\.com/.test(line)) return;
    assert.match(
      line,
      /\b(?:historical|then|at the time|superseded)\b/i,
      `${index + 1}: the old Petpooja order host is presented as current: ${line.trim().slice(0, 160)}`,
    );
    assert.match(line, /47pfzh5sf2\.execute-api/, `${index + 1}: the current default host must be named`);
  });
});

/**
 * W16-R7-F11: the handoff's reproduce commands are package-scoped. The root has
 * no tsconfig and no build, so a bare root `npx tsc` / `npx vitest` / build is
 * never a valid command block.
 */
function handoffCommandProblems(text) {
  const problems = [];
  const sectionStart = text.indexOf("## 8.");
  const sectionEnd = text.indexOf("## 9.", sectionStart);
  if (sectionStart === -1 || sectionEnd === -1) return ["§8 command section missing"];
  const section = text.slice(sectionStart, sectionEnd);
  const headings = [...section.matchAll(/^### ([^\n]+)$/gm)];
  const blocks = [];
  headings.forEach((heading, index) => {
    const bodyStart = heading.index + heading[0].length;
    const bodyEnd = index + 1 < headings.length ? headings[index + 1].index : section.length;
    const body = section.slice(bodyStart, bodyEnd);
    const block = /```bash\r?\n([\s\S]*?)```/.exec(body);
    if (block) blocks.push([heading[1], block[1]]);
  });
  if (blocks.length < 3) problems.push(`expected the §8 command blocks, found ${blocks.length}`);
  for (const [heading, body] of blocks) {
    const packages = ["functions", "burgonomics-foundation-core", "burgonomics-partner"].filter((pkg) => heading.includes(pkg));
    for (const raw of body.split(/\r?\n/)) {
      const command = raw.trim();
      if (!command || command.startsWith("#")) continue;
      const scoped = /--prefix\s+\S+|^cd\s+\S+/.test(command);
      if (!scoped && packages.length !== 1) problems.push(`[${heading}] command is not package-scoped: ${command}`);
    }
  }
  return problems;
}

test("every reproduce command block in the handoff is package-scoped", () => {
  const text = readFileSync(path.join(ROOT, "PRODUCTION_HANDOFF.md"), "utf8");
  const problems = handoffCommandProblems(text);
  assert.deepEqual(problems, [], problems.join("\n"));
  const section = text.slice(text.indexOf("## 8."), text.indexOf("## 9."));
  const functionsBlock = /### Functions \(`functions\/`\)[^\n]*\r?\n```bash\r?\n([\s\S]*?)```/.exec(section);
  assert.ok(functionsBlock, "the functions command block is missing");
  for (const raw of functionsBlock[1].split(/\r?\n/)) {
    const command = raw.trim();
    if (!command || command.startsWith("#")) continue;
    assert.match(command, /--prefix functions/, `the functions block command is not scoped: ${command}`);
  }
});

/**
 * W16-R7-F06/F07: production never "silently runs mocked" (mocks engage only on
 * an explicit MOCK_*="true" and assertProductionKeys refuses to boot), and
 * VITE_PETPOOJA_ENABLED=false is a fail-closed refusal, not an offline mock.
 */
const SILENT_MOCK_CLAIM =
  /silently\s+(?:runs?|running|falls?\s+back)[^\n]{0,60}\bmocks?\b|\bmock(?:ed|s)?\b[^\n]{0,40}silently/i;
const MOCK_CLAIM_DENIAL = /\b(?:never|no|not|refuses?|fail[- ]closed)\b/i;

test("no doc claims production silently falls back to mock mode", () => {
  const problems = liveDocProblems((rel, text) =>
    lineRuleProblems(rel, text, SILENT_MOCK_CLAIM, MOCK_CLAIM_DENIAL, "claims a silent mock fallback"),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  for (const rel of ["functions/README.md", "PRODUCTION_RUNBOOK.md"]) {
    assert.match(
      readFileSync(path.join(ROOT, rel), "utf8"),
      /refuses? to boot|fail[- ]closed/i,
      `${rel}: the missing-config behavior must be a fail-closed boot refusal`,
    );
  }
});

test("VITE_PETPOOJA_ENABLED is documented as fail-closed, never as an offline mock", () => {
  const runbook = readFileSync(path.join(ROOT, "PRODUCTION_RUNBOOK.md"), "utf8");
  const lines = runbook.split(/\r?\n/).filter((line) => /VITE_PETPOOJA_ENABLED/.test(line));
  assert.ok(lines.length >= 1, "the runbook must document VITE_PETPOOJA_ENABLED");
  for (const line of lines) {
    assert.doesNotMatch(line, /\bmock\b/i, `mock wording for VITE_PETPOOJA_ENABLED: ${line.trim()}`);
  }
  const defaultLine = lines.find((line) => /default `false`/.test(line));
  assert.ok(defaultLine, "the runbook must document the default-false behavior");
  assert.match(defaultLine, /fail[- ]closed|refuses?/i, `the flag must be described as fail-closed: ${defaultLine.trim()}`);
});

// --- Wave 17 root document truth ---------------------------------------------
//
// Guards for W17-R7 F01-F09 and W17-R4-04. Each pins a fact that a root doc or
// evidence artifact stated wrongly, so the next edit fails this suite instead
// of silently re-introducing the stale fact.

/**
 * W17-R7-F01: the menu lives in the flat `products/{productId}` collection
 * (`productId = prod_<branchId>_<petpoojaItemId>`, with branchId + restId on
 * the doc). `products/branches/{branchId}/items/{itemid}` never existed.
 */
const PRODUCTS_BRANCH_PATH = /products\/branches\//;

test("the Petpooja reference documents the shipped flat product model", () => {
  const pos = readFileSync(path.join(ROOT, "references/petpooja_pos.md"), "utf8");
  assert.doesNotMatch(pos, PRODUCTS_BRANCH_PATH, "the non-existent products/branches path is back");
  assert.match(pos, /products\/\{productId\}/, "the flat products/{productId} model must be named");
  assert.match(pos, /prod_<branchId>_<petpoojaItemId>/, "the composed branch-scoped doc id must be named");
  assert.match(pos, /stock triplet/i, "the 86ing write must be documented as the stock triplet");
});

test("REGRESSION: products/branches is a legacy-only menu path", () => {
  assert.match("writes products/branches/{branchId}/items/{itemid}", PRODUCTS_BRANCH_PATH);
  assert.match(
    "historical: products/branches/{branchId}/items was never implemented",
    LEGACY_SURFACE_MARKER,
  );
});

/**
 * W17-R7-F02: the shipped route is `app.post("/petpooja/stockWebhook")`; the
 * handler is `handlePetpoojaStockWebhook`. `petpoojaStockWebhook` was a phantom
 * route name no code registers.
 */
const STOCK_WEBHOOK_PHANTOM = /\bpetpoojaStockWebhook\b/;

test("Petpooja stock-webhook docs name the shipped /petpooja/stockWebhook route", () => {
  const problems = liveDocProblems((rel, text) =>
    lineRuleProblems(rel, text, STOCK_WEBHOOK_PHANTOM, null, "names a non-existent petpoojaStockWebhook route"),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
  const index = readFileSync(path.join(ROOT, "functions/src/index.ts"), "utf8");
  assert.match(index, /app\.post\("\/petpooja\/stockWebhook"/, "the shipped route moved; update this guard");
  assert.match(readFileSync(path.join(ROOT, BACKEND_SPEC_DOC), "utf8"), /POST \/petpooja\/stockWebhook/);
});

/**
 * W17-R7-F03: the Partner privacy manifest declares eight collected data types
 * since 2026-12-17 (Precise Location removed). A historical nine is legal only
 * with its date/qualifier; the guide keeps the current count.
 */
test("the Partner privacy-manifest count is qualified, never an unqualified nine", () => {
  const changelog = readFileSync(path.join(ROOT, "references/changelog.md"), "utf8");
  changelog.split(/\r?\n/).forEach((line, index) => {
    if (!/\b9 declared types\b/i.test(line)) return;
    assert.match(
      line,
      /at the time|superseded|historical|dropped|2026-12-17/i,
      `references/changelog.md:${index + 1} states an unqualified 9-type Partner manifest: ${line.trim()}`,
    );
  });
  assert.match(
    readFileSync(path.join(ROOT, "STORE_SUBMISSION_GUIDE.md"), "utf8"),
    /declares exactly eight collected data types/,
    "the guide must keep the current eight-type Partner count",
  );
});

/**
 * W17-R7-F04: dated release snapshots presented resolved legal/manifest/
 * test-number facts as current blockers. Each doc carries the dated
 * supersession banner and every stale ask carries an inline marker.
 */
const LEGAL_SNAPSHOT_DOCS = [
  "RELEASE_STATUS_2026-12-09.md",
  "CEO_RELEASE_TIMELINE_2026-12-10.md",
  "THIRD_PARTY_INTEGRATION_EMAIL_REVIEW_2026-12-10.md",
  // W24-R7-F06: the 2026-12-14 audit snapshot still listed "grievance mailboxes"
  // as an open legal input after the 2026-12-16 owner decision routed it to the
  // monitored support@ address.
  "AUDIT_WAVE_2026-12-14.md",
];
const LEGAL_SNAPSHOT_BANNER =
  /Dated snapshot[^\n]*superseded[\s\S]{0,1600}STORE_SUBMISSION_CHECKLIST\.md`? §0[\s\S]{0,600}STORE_SUBMISSION_GUIDE\.md`? §2\/§4/i;
const STALE_LEGAL_ASK =
  /grievance officer[^\n]{0,50}(?:name|phone)|grievance mailboxes?|privacy@|nodal@|PrivacyInfo\.xcprivacy|0 test phone numbers/i;
const STALE_LEGAL_MARK =
  /superseded|not required|operational|configured 2026-12-17|done 2026-12-18|already shipped|no longer/i;

test("dated release snapshots banner resolved legal facts and mark every stale ask", () => {
  for (const doc of LEGAL_SNAPSHOT_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.match(text.slice(0, 2200), LEGAL_SNAPSHOT_BANNER, `${doc}: missing the dated supersession banner`);
    text.split(/\r?\n/).forEach((line, index) => {
      if (!STALE_LEGAL_ASK.test(line)) return;
      assert.match(
        line,
        STALE_LEGAL_MARK,
        `${doc}:${index + 1} still presents a resolved legal fact as an ask: ${line.trim().slice(0, 160)}`,
      );
    });
  }
});

/**
 * W24-R7-F01: the production hosting base is reachable (HTTP 200 observed
 * 2026-12-20) but the LIVE legal pages still serve the pre-2026-12-19 bundle as
 * of 2026-12-20 (stale privacy@/nodal@/DPO/[TO BE SUPPLIED] copy; the
 * delete-account route answers with the SPA shell). A doc may state the base /
 * reachability fact; presenting the legal CONTENT as verified live is a claim
 * only a redeploy can earn.
 */
const LEGAL_LIVE_OVERCLAIM =
  /legal (?:index|pages?)[^.;]{0,100}\b(?:verified|confirmed)\s+(?:live|on|at|20\d{2}-\d{2}-\d{2})|legal (?:index|pages?)\s+(?:is|are)\s+(?:live|verified|publishable)|(?:verified|confirmed)\s+(?:live\s+)?[^.;]{0,60}legal (?:index|pages?)/i;
const LEGAL_LIVE_QUALIFIER =
  /\b(?:stale|redeploy(?:ed|ment)?|not verified|unverified|pending|blocker|blocked|old build|pre-2026-12-19|superseded|historical|dated)\b|not publishable/i;

function legalLiveOverclaimProblems(name, text) {
  const problems = [];
  for (const block of textBlocks(text)) {
    for (const sentence of block.text.split(/(?<=[.!?])\s+/)) {
      if (!LEGAL_LIVE_OVERCLAIM.test(sentence)) continue;
      if (LEGAL_LIVE_QUALIFIER.test(sentence)) continue;
      problems.push(
        `${name}:${block.start + 1} presents the live legal content as verified: ${sentence.trim().slice(0, 160)}`,
      );
    }
  }
  return problems;
}

test("live legal content is never presented as verified before the redeploy", () => {
  const problems = liveDocProblems(legalLiveOverclaimProblems);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.equal(
    legalLiveOverclaimProblems(
      "fixture.md",
      "Production base https://burgonomics.web.app (legal index verified live 2026-12-20).",
    ).length,
    1,
    "the unqualified legal-index-verified claim must be rejected",
  );
  assert.deepEqual(
    legalLiveOverclaimProblems(
      "fixture.md",
      "The base is reachable (HTTP 200, 2026-12-20); the legal pages are not verified live and need a redeploy pending APPLE_TEAM_ID.",
    ),
    [],
    "reachability plus an explicit redeploy qualifier is allowed",
  );
});

/**
 * W17-R7-F05: review follow-ups 1-3 were fixed in root d842ca5, partner
 * 397244a, foundation e328002, partner 395c678, but a later section still
 * listed them as "now blocking".
 */
test("the audit wave marks resolved review items resolved, never still blocking", () => {
  const audit = readFileSync(path.join(ROOT, "AUDIT_WAVE_2026-12-14.md"), "utf8");
  const at = audit.indexOf("### Review follow-ups");
  assert.notEqual(at, -1, "the review follow-ups section is missing");
  const section = audit.slice(at, audit.indexOf("### Other unguarded surface", at));
  assert.doesNotMatch(section, /now blocking/i, "the resolved items are still titled as blocking");
  for (const commit of ["d842ca5", "397244a", "e328002", "395c678"]) {
    assert.ok(section.includes(commit), `the resolved section must cite ${commit}`);
  }
  for (const item of ["Internal notes", "Composer mode", "senderRole"]) {
    assert.match(
      section,
      new RegExp(`${item}[^\\n]{0,200}RESOLVED|RESOLVED[^\\n]{0,200}${item}`, "i"),
      `${item} must be marked RESOLVED`,
    );
  }
});

/**
 * W18-R7-F02: the "Other unguarded surface" note still said the support route
 * was "Not fixed yet" although the fix log records the cached-order auth gate
 * as shipped (foundation 8f130a6) and support.tsx gates on the authenticated
 * selectors.
 */
test("the audit wave names the shipped support auth fix instead of 'Not fixed yet'", () => {
  const audit = readFileSync(path.join(ROOT, "AUDIT_WAVE_2026-12-14.md"), "utf8");
  assert.doesNotMatch(audit, /Not fixed yet/i, "a resolved item is still marked 'Not fixed yet'");
  const at = audit.indexOf("### Other unguarded surface");
  assert.notEqual(at, -1, "the other-unguarded-surface section is missing");
  const section = audit.slice(at);
  assert.match(
    section,
    /8f130a6[\s\S]{0,240}support\.tsx|support\.tsx[\s\S]{0,240}8f130a6/i,
    "the support item must cite foundation 8f130a6",
  );
});

/**
 * W18-R7-F03: the 2026-12-10 WhatsApp CEO draft is paste-ready. Its stale asks
 * are resolved: a named Grievance Officer/phone is not required (owner decision
 * 2026-12-10), support@burgonomics.com is the temporary monitored mailbox
 * (2026-12-16), and the production API is deployed (2026-12-18).
 */
test("the 10 Dec WhatsApp CEO draft opens superseded and marks every stale ask", () => {
  const rel = "WHATSAPP_CEO_MESSAGE_2026-12-10.txt";
  const text = readFileSync(path.join(ROOT, rel), "utf8");
  assert.match(text.slice(0, 200), /^SUPERSEDED \(2026-12-18\)/, `${rel}: missing the supersession header`);
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/Grievance Officer|support@|privacy@|Production server is not deployed/i.test(line)) return;
    assert.match(
      line,
      /superseded/i,
      `${rel}:${index + 1} presents a superseded ask as current: ${line.trim().slice(0, 160)}`,
    );
  });
});

/**
 * W17-R7-F06: the 2026-12-07 sweep listed "GST-inclusive maths" as verified
 * sound; the owner changed the engine to GST-exclusive on 2026-12-16
 * (pricing.engine.ts taxModel "exclusive"). The item may survive only as a
 * dated snapshot, never as a current endorsement.
 */
test("the code-review sweep's GST-inclusive item is marked as a pre-2026-12-16 snapshot", () => {
  const sweep = readFileSync(path.join(ROOT, "CODE_REVIEW_SWEEP_2026-12-07.md"), "utf8");
  sweep.split(/\r?\n/).forEach((line, index) => {
    if (!/GST-inclusive maths/i.test(line)) return;
    assert.match(
      line,
      /2026-12-07 snapshot only|superseded|not current|predates/i,
      `CODE_REVIEW_SWEEP_2026-12-07.md:${index + 1} endorses GST-inclusive pricing: ${line.trim().slice(0, 160)}`,
    );
  });
});

/**
 * W17-R7-F09: the 2026-12-05 client-vs-rules audit snapshot cited token branch
 * scope and stale line numbers. It must carry the dated supersession note and
 * the corrected registry-only helper summary (the ID-token claim is never read).
 */
test("the client-vs-rules audit snapshot is superseded-marked and registry-only", () => {
  const rel = "references/audits/2026-12-05-client-vs-rules.md";
  const audit = readFileSync(path.join(ROOT, rel), "utf8");
  assert.match(audit, /Supersession note \(added 2026-12-19\)/);
  assert.match(audit, /REGISTRY-ONLY/);
  assert.match(audit, /admins\/\{uid\}\.branchIds/);
  assert.match(audit, /ID-token `branchIds` claim is NEVER consulted/);
  assert.match(audit, /1,759 lines at the 2026-12-05 snapshot/);
  // Non-vacuity: the raw snapshot wording fails the token-scope rule, the
  // corrected wording passes it.
  assert.equal(
    lineRuleProblems("fixture.md", "- ownsBranch: `branchId in token.branchIds`", TOKEN_BRANCH_SCOPE, TOKEN_SCOPE_DENIAL, "token scope").length,
    1,
  );
  assert.deepEqual(
    lineRuleProblems("fixture.md", "The ID-token `branchIds` claim is NEVER consulted.", TOKEN_BRANCH_SCOPE, TOKEN_SCOPE_DENIAL, "token scope"),
    [],
  );
});

/**
 * W17-R7-F08: tracked prompts and stage evidence must not embed the developer
 * machine's absolute path. UTF-16 logs are decoded; binaries are skipped.
 */
function readTrackedText(file) {
  const data = readFileSync(file);
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    return data.subarray(3).toString("utf8");
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return data.subarray(2).toString("utf16le");
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const swapped = Buffer.from(data.subarray(2));
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (data.subarray(0, 8000).includes(0)) return null;
  return data.toString("utf8");
}

/** Matches `C:\Users\<name>` in raw, JSON-escaped and forward-slash forms. */
const ABSOLUTE_USER_PATH_ANY =
  /\b[A-Za-z]:(?:\\\\|\\|\/)+(?:Users|Documents and Settings)(?:\\\\|\\|\/)+[^\\/\s`"')]+/;

function absoluteUserPathProblems(root, dirs) {
  const problems = [];
  const walk = (rel) => {
    const full = path.join(root, rel);
    if (!existsSync(full)) return;
    for (const entry of readdirSync(full, { withFileTypes: true })) {
      const childRel = path.posix.join(rel, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") continue;
        walk(childRel);
      } else {
        const text = readTrackedText(path.join(root, childRel));
        if (text === null) continue;
        text.split(/\r?\n/).forEach((line, index) => {
          if (!ABSOLUTE_USER_PATH_ANY.test(line)) return;
          problems.push(`${childRel}:${index + 1} absolute developer-machine path: ${line.trim().slice(0, 140)}`);
        });
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return problems;
}

test("prompts and stage evidence carry no absolute developer-machine paths", () => {
  const problems = absoluteUserPathProblems(ROOT, ["prompts", "stages"]);
  assert.deepEqual(problems, [], problems.slice(0, 20).join("\n"));
});

test("REGRESSION: an absolute path in prompt/evidence text fails; binary is skipped", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "abs-path-"));
  try {
    const localPath = ["C:", "Users", "operator", "Desktop", "Burgonomics"].join("\\");
    writeFileSync(path.join(root, "prompt.md"), `Repo: ${localPath}\n`);
    writeFileSync(path.join(root, "binary.bin"), Buffer.from([0x43, 0x3a, 0x5c, 0x00, 0x55]));
    const problems = absoluteUserPathProblems(root, ["."]);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /prompt\.md:1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- Wave 20 root document truth ---------------------------------------------
//
// Guards for W20-R7 F01-F09 (root-owned docs and tooling). Each pins a fact the
// docs stated wrongly so the next edit fails the root suite instead of
// re-introducing the stale claim.

/**
 * W20-R7-F03 (+ 2026-12-21 reconciliation): the Petpooja production state moved
 * again - HL Road is bound via `petpoojaStoreId: dzk8i3gy` (numeric alias
 * `135148` kept for reverse lookups) with all 47 POS-mapped products under
 * `dzk8i3gy`; the 56 legacy `rest_navrangpura` products remain unmapped and are
 * excluded from the storefront scope. The old 2026-12-04 snapshot
 * ("0/1568", no live branch mapping, credentials TODO) may survive only behind
 * a dated marker.
 */
const PETPOOJA_STATUS_DOCS = [
  "references/accepted-residuals.md",
  "PRODUCTION_HANDOFF.md",
  "references/known_issues.md",
];
const PETPOOJA_OLD_CLAIM =
  /0\s*\/\s*1568|No live branch ID mapping|No production merchant keys|Set in `functions\/\.env` and toggle/i;
const PETPOOJA_SNAPSHOT_MARKER = /\b(?:dated snapshot|snapshot|superseded|historical)\b|2026-12-04/i;

test("Petpooja production status registers the linked outlet, corrected binding and mapped products", () => {
  for (const doc of PETPOOJA_STATUS_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.match(text, /47\s*(?:\/|of)\s*1,?568/, `${doc}: the 47/1,568 mapping count is missing`);
    assert.match(text, /dzk8i3gy/, `${doc}: the working outbound Petpooja store id dzk8i3gy is missing`);
    assert.match(text, /135148/, `${doc}: the numeric reverse-lookup alias 135148 is missing`);
    assert.match(text, /rest_navrangpura/, `${doc}: the 56 legacy unmapped products are missing`);
    text.split(/\r?\n/).forEach((line, index) => {
      if (!PETPOOJA_OLD_CLAIM.test(line)) return;
      assert.match(
        line,
        PETPOOJA_SNAPSHOT_MARKER,
        `${doc}:${index + 1} stale Petpooja status without a dated-snapshot marker: ${line.trim().slice(0, 160)}`,
      );
    });
  }
});

/**
 * W20-R7-F04: the only real sandbox outlet is 5439 Burgonomics DEMO; the app has
 * no "Ahmedabad Central" branch. The keys request must not name it (the store
 * guide keeps the warning against claiming it).
 */
test("the keys request names the real sandbox outlet, never 'Ahmedabad Central'", () => {
  const keys = readFileSync(path.join(ROOT, "KEYS_REQUEST_FOR_BURGONOMICS.md"), "utf8");
  assert.doesNotMatch(
    keys,
    /Ahmedabad Central/,
    "KEYS_REQUEST_FOR_BURGONOMICS.md still names the non-existent demo branch",
  );
  assert.match(keys, /Burgonomics DEMO/, "the real Petpooja sandbox outlet must be named");
  const guide = readFileSync(path.join(ROOT, "STORE_SUBMISSION_GUIDE.md"), "utf8");
  assert.match(guide, /demo branch called "Ahmedabad Central"/, "the guide's warning against claiming it must stay");
});

/**
 * W20-R7-F02: secret asks go through a password manager or the provider console,
 * never WhatsApp/email. A line that instructs a reply/paste/share of secrets
 * must also name the secure channel (or forbid the insecure one).
 */
const SECRET_HANDOVER_DOCS = ["KEYS_REQUEST_FOR_BURGONOMICS.md", "client-handover/FINAL_WHATSAPP_MESSAGE.md"];
const SECRET_SEND_INSTRUCTION =
  /\b(?:reply|send|share|paste|email|whatsapp|forward)\b[^\n]{0,100}\b(?:secrets?|credentials?|tokens?|api[- ]?keys?|private key|password)\b/i;
const SECURE_CHANNEL =
  /\b(?:do not|never|not|no)\b|password[-\s]?manager|secure store|provider(?:'s)? (?:own )?console|dashboard/i;

test("secret handover docs route values through a password manager, never WhatsApp/email", () => {
  for (const doc of SECRET_HANDOVER_DOCS) {
    const text = readFileSync(path.join(ROOT, doc), "utf8");
    assert.match(text, /password[-\s]?manager share/i, `${doc}: the password-manager channel must be named`);
    text.split(/\r?\n/).forEach((line, index) => {
      if (!SECRET_SEND_INSTRUCTION.test(line)) return;
      assert.match(
        line,
        SECURE_CHANNEL,
        `${doc}:${index + 1} invites sending a secret without the secure channel: ${line.trim().slice(0, 160)}`,
      );
    });
  }
});

/**
 * W20-R7-F07: functions/.github/workflows/ci.yml is never executed (GitHub only
 * discovers root workflows); it must carry the INERT LEGACY banner and point at
 * the real lane.
 */
test("the nested functions CI workflow is marked INERT LEGACY", () => {
  const nested = readFileSync(path.join(ROOT, "functions/.github/workflows/ci.yml"), "utf8");
  const head = nested.split(/\r?\n/).slice(0, 3).join("\n");
  assert.match(head, /INERT LEGACY/, "the nested workflow must open with the INERT LEGACY banner");
  assert.match(head, /\.github\/workflows\/functions-ci\.yml/, "the banner must point at the real functions CI lane");
  assert.ok(
    existsSync(path.join(ROOT, ".github/workflows/functions-ci.yml")),
    "the real functions CI workflow must exist at the root",
  );
});

/**
 * W20-R7-F09: the credentials renderer hardcoded "prepared 28 November 2026".
 * The date must come from --date or the source checklist, and the rendered
 * subtitle must change when the source date changes.
 */
test("the credentials renderer derives its date and never hardcodes one", () => {
  const script = path.join(ROOT, "scripts/render-aditya-credentials.mjs");
  assert.doesNotMatch(
    readFileSync(script, "utf8"),
    /28 November 2026/,
    "the renderer still carries a constant date",
  );
  const dir = mkdtempSync(path.join(os.tmpdir(), "credentials-render-"));
  try {
    const source = path.join(dir, "CREDENTIALS-NEEDED.md");
    const out = path.join(dir, "ADITYA-CREDENTIALS-LIST.html");
    const checklist = (date) =>
      `# Credentials needed\n\nLast updated: ${date}\n\n## Payments\n\n### 1. Razorpay live keys\n- **What it is:** Live key id and secret\n- **Why we need it:** Production payments\n- **Status:** Needed\n`;
    writeFileSync(source, checklist("2026-11-28"));
    const run = (...args) =>
      spawnSync(process.execPath, [script, ...args], {
        env: { ...process.env, BURGONOMICS_COMMS_DIR: dir },
        encoding: "utf8",
      });
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(out, "utf8"), /prepared 28 November 2026/);

    // The source date is the input: changing it changes the subtitle.
    writeFileSync(source, checklist("2026-12-05"));
    result = run();
    assert.equal(result.status, 0, result.stderr);
    const rerendered = readFileSync(out, "utf8");
    assert.match(rerendered, /prepared 5 December 2026/);
    assert.doesNotMatch(rerendered, /28 November 2026/);

    // --date overrides the source; an unparseable value fails closed.
    result = run("--date", "2027-01-02");
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(out, "utf8"), /prepared 2 January 2027/);
    result = run("--date", "not-a-date");
    assert.notEqual(result.status, 0, "an unparseable --date must fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Wave 27 R4#1: stale push blocker in the live docs -----------------------

/**
 * W27-R4-01: `PRODUCTION_HANDOFF.md` and `STORE_SUBMISSION_GUIDE.md` still
 * listed "pushing the latest app changes" as an open iOS release blocker after
 * both app repos reached clean pushed HEADs (2026-12-20). A live doc that tells
 * the owner to push again hides the real blockers (Apple Developer signing
 * secrets, `IOS_DISTRIBUTION_ENABLED=true`) in a list of things already done.
 * Dated records keep the wording as evidence.
 */
const APP_PUSH_BLOCKER =
  /push(?:ing)?\s+(?:of\s+)?(?:the\s+)?latest\s+(?:local\s+)?app\s+(?:changes|code)|latest\s+(?:local\s+)?app\s+(?:changes|code)[^\n]{0,40}\bpush/i;
const APP_PUSH_BLOCKER_HISTORICAL = /\b(?:historical|superseded)\b/i;
// A bare date is not a marker: "Push the latest app code before 2026-12-17" is a
// present-tense instruction. A dated line is history only when it also reads in
// the past tense (was/were/had been) next to the date.
const APP_PUSH_BLOCKER_DATED_PAST =
  /\b2026-12-17\b[^\n]{0,80}\b(?:was|were|had been)\b|\b(?:was|were|had been)\b[^\n]{0,80}\b2026-12-17\b/i;
/** Records where a push instruction is dated evidence of the state then, not an instruction now. */
const APP_PUSH_BLOCKER_RECORD_FILES = new Set(["references/changelog.md"]);

function stalePushBlockerProblems(name, text) {
  const problems = [];
  // The changelog is a dated log: its push lines are evidence of the state then.
  const isDatedLog = APP_PUSH_BLOCKER_RECORD_FILES.has(name);
  text.split(/\r?\n/).forEach((line, index) => {
    if (!APP_PUSH_BLOCKER.test(line)) return;
    // A SUPERSEDED banner no longer exempts the whole document: the 2026-12-16
    // build README kept a present-tense push instruction under its banner after
    // both app repos were clean and pushed. The line itself must be historical.
    if (isDatedLog || APP_PUSH_BLOCKER_HISTORICAL.test(line) || APP_PUSH_BLOCKER_DATED_PAST.test(line)) return;
    problems.push(
      `${name}:${index + 1} still lists pushing the latest app changes as an open blocker: ${line.trim().slice(0, 160)}`,
    );
  });
  return problems;
}

test("live docs never list pushing the latest app changes as an open release blocker", () => {
  const docs = [...new Set([...shippedMarkdown(ROOT), ...clientHandoverMarkdown(ROOT)])];
  const problems = docs.flatMap((doc) =>
    stalePushBlockerProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an unmarked push blocker in a live doc fails the guard", () => {
  const stale =
    "It is BLOCKED on the owner's Apple Developer signing secrets, " +
    "`IOS_DISTRIBUTION_ENABLED=true`, and pushing the latest app changes to the app repos.";
  assert.equal(stalePushBlockerProblems("PRODUCTION_HANDOFF.md", stale).length, 1);

  // A bare date is not a historical marker: this is still an instruction.
  assert.equal(
    stalePushBlockerProblems("PRODUCTION_HANDOFF.md", "Push the latest app code before 2026-12-17.").length,
    1,
    "a bare date next to a present-tense instruction must not exempt it",
  );
  // Past tense beside the date is a dated record.
  assert.deepEqual(
    stalePushBlockerProblems(
      "PRODUCTION_HANDOFF.md",
      "On 2026-12-17 the latest app code was still waiting to be pushed.",
    ),
    [],
  );

  // The dated changelog keeps its wording as evidence.
  assert.deepEqual(
    stalePushBlockerProblems(
      "references/changelog.md",
      "Signed IPA/archive still requires Apple Developer Program signing secrets and a push of the latest local app code.",
    ),
    [],
  );
  // A SUPERSEDED banner alone no longer exempts a present-tense instruction...
  assert.equal(
    stalePushBlockerProblems(
      "client-handover/release-builds/2026-12-16/README.md",
      "> **SUPERSEDED** by `client-handover/release-builds/2026-12-17/README.md`\npushing the latest local app code to GitHub.",
    ).length,
    1,
    "a bare push instruction under a superseded banner must still fail",
  );
  // ...but the same note marked historical, or the reversed word order, is
  // still caught by the detector and accepted only with that marker.
  assert.equal(
    stalePushBlockerProblems("README.md", "the latest local app changes still needed pushing").length,
    1,
    "the reversed word order must be detected",
  );
  assert.deepEqual(
    stalePushBlockerProblems(
      "client-handover/release-builds/2026-12-16/README.md",
      "> **SUPERSEDED** by `client-handover/release-builds/2026-12-17/README.md`\nHistorical: pushing the latest local app code was still required on 2026-12-17.",
    ),
    [],
  );
  // The real 2026-12-16 README states the pushed-HEAD truth instead.
  const releaseReadme = readFileSync(
    path.join(ROOT, "client-handover/release-builds/2026-12-16/README.md"),
    "utf8",
  );
  assert.match(releaseReadme, /both app repos are at clean, pushed HEADs/i);
  assert.deepEqual(
    stalePushBlockerProblems("client-handover/release-builds/2026-12-16/README.md", releaseReadme),
    [],
    "the 2026-12-16 README must not regress to an open push blocker",
  );
  assert.deepEqual(
    stalePushBlockerProblems(
      "PRODUCTION_HANDOFF.md",
      "Historical (2026-12-17): pushing the latest app changes was still required.",
    ),
    [],
  );
});

// --- Wave 29 R4 P3#1: native plugin ownership in the deployment doc ----------

/**
 * W29-R4-P3-1: `_config/deployment_strategy.md` lists native Capacitor plugins
 * under a section covering BOTH apps, and attributed `@capacitor/geolocation`
 * ("delivery address verification") to the pair. The Partner app ships no
 * geolocation plugin: `burgonomics-partner/package.json` has no
 * `@capacitor/geolocation`, its iOS Info.plist has no NSLocation usage
 * description and its Android manifest strips ACCESS_COARSE/FINE_LOCATION.
 * A plugin only one app depends on must name that app, and geolocation must
 * never be attributed to Partner (a negation beside the name is a denial).
 */
const DEPLOYMENT_STRATEGY_DOC = "_config/deployment_strategy.md";
const PLUGIN_OWNER_PACKAGES = {
  customer: "burgonomics-foundation-core/package.json",
  partner: "burgonomics-partner/package.json",
};
const PLUGIN_SECTION = /### Native Permissions & Plugins\r?\n([\s\S]*?)(?=\r?\n---|\r?\n## |$)/;
const APP_MENTION = {
  customer: /customer|burgonomics-foundation-core/i,
  partner: /partner|burgonomics-partner/i,
};
const GEO_NEGATION = /\b(?:no|not|never|without|absent|strips?|removed?|lacks?)\b/i;

/** Capacitor plugin names a package.json declares, or null when it is not checked out. */
function declaredCapacitorPlugins(root, rel) {
  const file = path.join(root, rel);
  if (!existsSync(file)) return null;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  return new Set(
    Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((name) => name.startsWith("@capacitor/")),
  );
}

function nativePluginOwnershipProblems(text, pluginsByApp) {
  const problems = [];
  const section = PLUGIN_SECTION.exec(text)?.[1] ?? "";
  if (!section) return [`${DEPLOYMENT_STRATEGY_DOC}: no 'Native Permissions & Plugins' section`];

  const bullets = section.split(/\r?\n/).filter((line) => /^-\s+`@capacitor\//.test(line));
  if (bullets.length === 0) problems.push(`${DEPLOYMENT_STRATEGY_DOC}: the native plugin list is empty`);

  for (const line of bullets) {
    const plugin = /`(@capacitor\/[^`]+)`/.exec(line)?.[1];
    if (!plugin) continue;
    const owners = Object.entries(pluginsByApp)
      .filter(([, plugins]) => plugins?.has(plugin))
      .map(([app]) => app);
    const named = Object.keys(APP_MENTION).filter((app) => APP_MENTION[app].test(line));
    // A bullet with no app name speaks for the whole section (both apps).
    if (owners.length === 1) {
      const [owner] = owners;
      if (named.length !== 1 || named[0] !== owner) {
        problems.push(
          `${DEPLOYMENT_STRATEGY_DOC}: ${plugin} is shipped by the ${owner} app only, but its bullet does not scope it to that app: ${line.trim().slice(0, 160)}`,
        );
      }
    }
    for (const app of named) {
      if (owners.length > 0 && !owners.includes(app)) {
        problems.push(
          `${DEPLOYMENT_STRATEGY_DOC}: ${plugin} is attributed to the ${app} app, which does not depend on it: ${line.trim().slice(0, 160)}`,
        );
      }
    }
  }

  // The W29 finding itself: a line may name Partner next to geolocation only
  // to deny it (no plugin, no usage description, stripped permissions).
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/geolocation|GPS/i.test(line)) return;
    if (!APP_MENTION.partner.test(line)) return;
    if (GEO_NEGATION.test(line)) return;
    problems.push(
      `${DEPLOYMENT_STRATEGY_DOC}:${index + 1} attributes geolocation to the Partner app: ${line.trim().slice(0, 160)}`,
    );
  });
  return problems;
}

test("deployment_strategy.md scopes each native plugin to the app that ships it", () => {
  const text = readFileSync(path.join(ROOT, DEPLOYMENT_STRATEGY_DOC), "utf8");
  const pluginsByApp = Object.fromEntries(
    Object.entries(PLUGIN_OWNER_PACKAGES).map(([app, rel]) => [app, declaredCapacitorPlugins(ROOT, rel)]),
  );
  const problems = nativePluginOwnershipProblems(text, pluginsByApp);
  assert.deepEqual(problems, [], problems.join("\n"));

  // The geolocation split is why this guard exists: pin both sides when the
  // checkouts are present so a package change forces a deliberate doc edit.
  if (pluginsByApp.customer) {
    assert.equal(
      pluginsByApp.customer.has("@capacitor/geolocation"),
      true,
      "customer app lost @capacitor/geolocation; update the doc guard deliberately",
    );
  }
  if (pluginsByApp.partner) {
    assert.equal(
      pluginsByApp.partner.has("@capacitor/geolocation"),
      false,
      "partner app gained @capacitor/geolocation; update the doc guard deliberately",
    );
  }
});

test("REGRESSION: an unscoped or Partner-attributed geolocation bullet fails", () => {
  const plugins = { customer: new Set(["@capacitor/geolocation"]), partner: new Set() };

  const unscoped = [
    "### Native Permissions & Plugins",
    "- `@capacitor/geolocation`: Accurate GPS coordinates for delivery address verification.",
  ].join("\n");
  const unscopedProblems = nativePluginOwnershipProblems(unscoped, plugins);
  assert.ok(
    unscopedProblems.some((p) => /shipped by the customer app only/.test(p)),
    unscopedProblems.join("\n"),
  );

  const attributed = [
    "### Native Permissions & Plugins",
    "- `@capacitor/geolocation`: Partner delivery address verification.",
  ].join("\n");
  const attributedProblems = nativePluginOwnershipProblems(attributed, plugins);
  assert.ok(
    attributedProblems.some((p) => /attributed to the partner app/.test(p)),
    attributedProblems.join("\n"),
  );
  assert.ok(
    attributedProblems.some((p) => /attributes geolocation to the Partner app/.test(p)),
    attributedProblems.join("\n"),
  );

  // A negation beside Partner is a denial, not an attribution.
  assert.deepEqual(
    nativePluginOwnershipProblems(
      [
        "### Native Permissions & Plugins",
        "- `@capacitor/push-notifications`: FCM native push token registration (both apps).",
        "Partner has no geolocation plugin; GPS is Customer-only.",
      ].join("\n"),
      plugins,
    ),
    [],
  );
});

// --- W34-R7-1: the Petpooja client flag flips only after vendor proof --------

/**
 * W34-R7-1: PRODUCTION_RUNBOOK.md step 5 said "Flip clients:
 * `VITE_PETPOOJA_ENABLED=true` in both apps" unconditionally, while
 * PRODUCTION_LAUNCH_INPUTS.md documents `VITE_PETPOOJA_ENABLED=false` until the
 * vendor endpoint persists orders. An operator following the runbook would
 * enable the live gateway before `save_order` was proven to persist orders.
 * Every `=true` instruction must carry its condition, and the launch inputs must
 * keep the fail-closed `=false` default.
 */
const PETPOOJA_FLAG_TRUE = /VITE_PETPOOJA_ENABLED[`*_]*\s*=\s*[`*_]*true/i;
const PETPOOJA_FLAG_FALSE = /VITE_PETPOOJA_ENABLED[`*_]*\s*=\s*[`*_]*false/i;
const PETPOOJA_FLIP_CONDITION =
  /\b(?:only\s+(?:after|when|once)|until|not\s+before|conditional(?:ly)?|after\s+(?:the\s+)?(?:vendor|petpooja)|once\s+(?:the\s+)?(?:vendor|petpooja))\b/i;

function petpoojaFlagProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!PETPOOJA_FLAG_TRUE.test(line)) return;
    if (PETPOOJA_FLIP_CONDITION.test(line)) return;
    problems.push(
      `${name}:${index + 1} flips VITE_PETPOOJA_ENABLED=true unconditionally: ${line.trim().slice(0, 160)}`,
    );
  });
  return problems;
}

test("the Petpooja client flag is documented as conditional in the runbook and launch inputs", () => {
  const runbook = readFileSync(path.join(ROOT, "PRODUCTION_RUNBOOK.md"), "utf8");
  const launchInputs = readFileSync(path.join(ROOT, "PRODUCTION_LAUNCH_INPUTS.md"), "utf8");
  assert.deepEqual(petpoojaFlagProblems("PRODUCTION_RUNBOOK.md", runbook), []);
  assert.deepEqual(petpoojaFlagProblems("PRODUCTION_LAUNCH_INPUTS.md", launchInputs), []);

  // Non-vacuity: the runbook really carries the (conditional) flip, the launch
  // inputs really carry the fail-closed default with its "until" rule, and the
  // runbook cross-references both the owner item and the rollback.
  assert.match(runbook, PETPOOJA_FLAG_TRUE, "the runbook must keep the flip instruction");
  assert.match(runbook, PETPOOJA_FLIP_CONDITION, "the runbook flip must state its condition");
  assert.match(launchInputs, PETPOOJA_FLAG_FALSE);
  assert.match(launchInputs, /VITE_PETPOOJA_ENABLED=false[^\n]*until/i);
  assert.match(runbook, /PRODUCTION_LAUNCH_INPUTS\.md/, "the runbook must cross-reference the owner item");
  assert.match(runbook, /Rollback/, "the runbook must cross-reference its rollback line");
});

test("REGRESSION: an unconditional VITE_PETPOOJA_ENABLED=true line fails", () => {
  const stale = "5. **Flip clients**: `VITE_PETPOOJA_ENABLED=true` in both apps → rebuild → deploy hosting:";
  const problems = petpoojaFlagProblems("PRODUCTION_RUNBOOK.md", stale);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /unconditionally/);
  assert.deepEqual(
    petpoojaFlagProblems(
      "PRODUCTION_RUNBOOK.md",
      "5. **Flip clients (conditional)**: set `VITE_PETPOOJA_ENABLED=true` ONLY after Petpooja confirms `save_order` persists orders; until then keep `VITE_PETPOOJA_ENABLED=false`.",
    ),
    [],
  );
});

// --- W34-R7-2: orders.pricing documents the shipped PricingBreakdown ---------

/**
 * W34-R7-2: references/firestore_schema.md still showed the pre-2026-12-16
 * pricing shape (subtotal/taxGst/packingCharge/couponDiscount/totalPayable),
 * called delivery a caller quote with "no server threshold" and said the grand
 * total was whole-rupee server-rounded. pricing.engine.ts now returns the
 * exclusive-GST PricingBreakdown (paise-exact, server courier quote, Rs.300
 * free-delivery threshold) and razorpay.service.ts stamps it verbatim.
 */
const PRICING_ENGINE = "functions/src/modules/payments/pricing.engine.ts";
const OBSOLETE_PRICING_FIELDS = ["subtotal", "taxGst", "packingCharge", "couponDiscount", "totalPayable"];
const OBSOLETE_PRICING_WORDING = [
  [/no\s+server\s+threshold/i, "claims delivery has no server threshold"],
  [/whole[\s-]?rupee|whole\s*₹/i, "claims whole-rupee totals"],
  [/server[-\s]rounded/i, "claims server-rounded totals"],
];
const REQUIRED_PRICING_FIELDS = [
  "taxModel",
  "foodSubtotal",
  "packagingFee",
  "deliveryFee",
  "gst",
  "discount",
  "grandTotal",
  "freeDeliveryApplied",
  "freeDeliveryThresholdPaise",
  "split",
];

/** Field declarations at one exact indentation level. */
function blockFields(lines, indent) {
  const pattern = new RegExp(`^ {${indent}}([A-Za-z_][A-Za-z0-9_]*)\\??:`);
  return lines.map((line) => pattern.exec(line)?.[1]).filter(Boolean);
}

/** Fields of a `key: { ... };` sub-block at `indent`, or []. */
function nestedBlockFields(lines, key, indent) {
  const start = lines.findIndex((line) => new RegExp(`^ {${indent}}${key}:\\s*\\{`).test(line));
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && new RegExp(`^ {${indent}}\\};`).test(line));
  return blockFields(lines.slice(start, end === -1 ? lines.length : end), indent + 2);
}

/** The `pricing: { ... }` block of the Order interface, or null. */
function pricingSchemaBlock(schemaText) {
  const lines = schemaText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s{2}pricing:\s*\{/.test(line));
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && /^\s{2}\};/.test(line));
  if (end === -1) return null;
  return lines.slice(start, end + 1);
}

/** Top-level and split keys of the PricingBreakdown interface in pricing.engine.ts. */
function pricingBreakdownKeys(root) {
  const source = readFileSync(path.join(root, PRICING_ENGINE), "utf8");
  const body = /export interface PricingBreakdown \{([\s\S]*?)\n\}/.exec(source)?.[1];
  assert.ok(body, "pricing.engine.ts must declare PricingBreakdown");
  const lines = body.split(/\r?\n/);
  return { top: blockFields(lines, 2), split: nestedBlockFields(lines, "split", 2) };
}

function pricingSchemaProblems(schemaText, breakdown) {
  const problems = [];
  const lines = pricingSchemaBlock(schemaText);
  if (!lines) return ["orders.pricing block is missing"];
  const fields = blockFields(lines, 4);
  if (fields.length === 0) problems.push("orders.pricing declares no fields");
  for (const field of fields) {
    if (!breakdown.top.includes(field)) problems.push(`orders.pricing.${field} is not a PricingBreakdown key`);
  }
  for (const field of breakdown.top) {
    if (!fields.includes(field)) problems.push(`PricingBreakdown.${field} is not documented in orders.pricing`);
  }
  for (const field of OBSOLETE_PRICING_FIELDS) {
    if (fields.includes(field)) problems.push(`orders.pricing.${field} is an obsolete pre-exclusive-GST field`);
  }
  for (const field of REQUIRED_PRICING_FIELDS) {
    if (!fields.includes(field)) problems.push(`orders.pricing is missing ${field}`);
  }
  const splitFields = nestedBlockFields(lines, "split", 4);
  for (const field of splitFields) {
    if (!breakdown.split.includes(field)) problems.push(`orders.pricing.split.${field} is not a PricingBreakdown split key`);
  }
  for (const field of breakdown.split) {
    if (!splitFields.includes(field)) problems.push(`PricingBreakdown.split.${field} is not documented`);
  }
  const flat = lines.join("\n");
  for (const [pattern, message] of OBSOLETE_PRICING_WORDING) {
    if (pattern.test(flat)) problems.push(`orders.pricing ${message}`);
  }
  for (const [pattern, message] of [
    [/exclusive/i, "does not state the exclusive-GST model"],
    [/paise/i, "does not state paise-exact amounts"],
    [/30[_,]?000|Rs\.?\s*300/i, "does not state the Rs.300 free-delivery threshold"],
    [/server[-\s]?side|server courier quote/i, "does not state the server-side quote/threshold"],
    [/taxModel/, "does not document the taxModel stamp"],
  ]) {
    if (!pattern.test(flat)) problems.push(`orders.pricing ${message}`);
  }
  return problems;
}

test("orders.pricing documents exactly the PricingBreakdown fields", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const breakdown = pricingBreakdownKeys(ROOT);
  assert.ok(breakdown.top.length >= 15, `expected the PricingBreakdown keys, found ${breakdown.top.length}`);
  assert.ok(breakdown.split.length >= 7, `expected the split keys, found ${breakdown.split.length}`);
  const problems = pricingSchemaProblems(schema, breakdown);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the obsolete pricing block fails, the shipped one passes", () => {
  const breakdown = pricingBreakdownKeys(ROOT);
  const stale = [
    "interface Order {",
    "  pricing: {",
    "    // delivery = caller quote, ₹0 takeaway/dinein (no server threshold) ·",
    "    // grand total rounded to whole ₹.",
    "    subtotal: number;",
    "    taxGst: number;                     // 5% GST",
    "    packingCharge: number;              // server default ₹15.00 flat",
    "    deliveryFee: number;",
    "    couponDiscount: number;",
    "    loyaltyDiscount: number;",
    "    totalPayable: number;               // whole rupees (server-rounded)",
    "  };",
    "}",
  ].join("\n");
  const problems = pricingSchemaProblems(stale, breakdown);
  for (const field of OBSOLETE_PRICING_FIELDS) {
    assert.ok(problems.some((p) => p.includes(`orders.pricing.${field}`)), `${field}: ${problems.join("\n")}`);
  }
  assert.ok(problems.some((p) => /no server threshold/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /whole-rupee/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /server-rounded/.test(p)), problems.join("\n"));

  // A field that is only a substring of a real key is still obsolete: the
  // parser matches whole declared names, so foodSubtotal never reads as subtotal.
  assert.ok(breakdown.top.includes("foodSubtotal"));
  assert.ok(!breakdown.top.includes("subtotal"));
});

// --- W34-R7-3: documented seed-admin commands carry the required flags --------

/**
 * W34-R7-3: PRODUCTION_LAUNCH_INPUTS.md documented the seedFirstAdmin plan as
 * `... --uid <uid> --outlets <outlets.json> --project burgonomics-prod`, but
 * resolveSeedAdminOptions refuses without --email and --phone (or
 * SEED_ADMIN_EMAIL/SEED_ADMIN_PHONE). The documented command could never run.
 * Every root-doc seed-admin command must carry both flags (or state the env
 * fallback on the same command).
 */
const SEED_ADMIN_COMMAND = /backfill:seed-admin/;
const SEED_ADMIN_ENV_FALLBACK = [/SEED_ADMIN_EMAIL/, /SEED_ADMIN_PHONE/];

function seedAdminCommandProblems(name, text) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  let found = 0;
  lines.forEach((line, index) => {
    if (!SEED_ADMIN_COMMAND.test(line)) return;
    found += 1;
    // Join backslash continuations, like the deploy-command guard.
    let statement = line;
    let next = index;
    while (/\\\s*$/.test(statement) && next + 1 < lines.length) {
      next += 1;
      statement += ` ${lines[next].trim()}`;
    }
    const missing = ["--email", "--phone"].filter(
      (flag) => !new RegExp(`(?:^|\\s)${flag}\\b`).test(statement),
    );
    const envFallback = SEED_ADMIN_ENV_FALLBACK.every((pattern) => pattern.test(statement));
    if (missing.length && !envFallback) {
      problems.push(
        `${name}:${index + 1} seed-admin command lacks ${missing.join(" and ")} (or the SEED_ADMIN_EMAIL/SEED_ADMIN_PHONE fallback)`,
      );
    }
  });
  return { problems, found };
}

test("every documented seed-admin command passes --email and --phone (or the env fallback)", () => {
  const tracked = trackedMarkdown(ROOT);
  const docs = readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name))
    .filter((entry) => !tracked || tracked.has(entry.name))
    .map((entry) => entry.name);
  const results = docs.map((doc) => ({
    doc,
    ...seedAdminCommandProblems(doc, readFileSync(path.join(ROOT, doc), "utf8")),
  }));
  const problems = results.flatMap((result) => result.problems);
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(
    results.some((result) => result.found > 0),
    "expected at least one documented seed-admin command (the guard must not pass vacuously)",
  );
  // The launch-inputs plan command is the one this guard exists for.
  assert.match(
    readFileSync(path.join(ROOT, "PRODUCTION_LAUNCH_INPUTS.md"), "utf8"),
    /backfill:seed-admin[^\n]*--email[^\n]*--phone/,
  );
});

test("REGRESSION: the incomplete seed-admin command is rejected; complete and env-fallback forms pass", () => {
  const stale =
    "(`npm --prefix functions run backfill:seed-admin -- --uid <uid> --outlets <outlets.json> --project burgonomics-prod`)";
  const { problems, found } = seedAdminCommandProblems("PRODUCTION_LAUNCH_INPUTS.md", stale);
  assert.equal(found, 1);
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /lacks --email and --phone/);

  const complete =
    'npm --prefix functions run backfill:seed-admin -- --uid <uid> --email "<owner email>" --phone "<E.164 phone>" --outlets ./outlets.json --project burgonomics-prod';
  assert.deepEqual(seedAdminCommandProblems("PRODUCTION_LAUNCH_INPUTS.md", complete).problems, []);

  const multiline = [
    "npm --prefix functions run backfill:seed-admin -- \\",
    '  --uid "<uid>" --email "<owner email>" \\',
    '  --phone "<E.164 phone>" --outlets ./outlets.json',
  ].join("\n");
  assert.deepEqual(seedAdminCommandProblems("PRODUCTION_LAUNCH_INPUTS.md", multiline).problems, []);

  const envFallback =
    "SEED_ADMIN_EMAIL=<owner email> SEED_ADMIN_PHONE=<E.164 phone> npm --prefix functions run backfill:seed-admin -- --uid <uid> --outlets ./outlets.json";
  assert.deepEqual(seedAdminCommandProblems("PRODUCTION_LAUNCH_INPUTS.md", envFallback).problems, []);
});

// --- Wave 35 root doc/tooling truth (R4 P2 / R7 P3-1..P3-4) -----------------

/**
 * W35-R4-1: `menuService.resolveVerifiedMenuScope(storeId)` resolves the
 * Delivery menu scope through the outlet-config endpoint first
 * (`outletConfigService.getMenuScope`, cached per store) and only on failure
 * through the legacy `stores/{storeId}.petpoojaRestId` field as an UNCACHED
 * transitional fallback. It never falls back to the raw store id; an unresolved
 * store returns `MENU_SCOPE_UNRESOLVED` and callers fail closed. The retired
 * `resolveRestId` helper and store-id fallback docs must not return.
 */
function menuScopeBlocks(text) {
  const blocks = [];
  let current = [];
  let start = 0;
  const flush = () => {
    if (current.length) {
      blocks.push({ start, text: current.join(" ").replace(/\s+/g, " ") });
    }
    current = [];
  };
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === "") {
      flush();
      return;
    }
    // Blockquote paragraphs are contiguous `>` lines; strip the marker so a
    // wrapped sentence is judged as one text run.
    const clean = line.replace(/^\s{0,3}>\s?/, "").trim();
    if (!current.length) start = index;
    current.push(clean);
  });
  flush();
  return blocks;
}

function staleMenuScopeProblems(name, text) {
  const problems = [];
  for (const block of menuScopeBlocks(text)) {
    if (/\bresolveRestId\b/.test(block.text)) {
      problems.push(`${name}:${block.start + 1} names the retired resolveRestId helper: ${block.text.slice(0, 160)}`);
    }
    for (const match of block.text.matchAll(/\bfall(?:s|ing)?\s+back\s+to\s+the\s+(?:raw\s+)?store\s?id\b/gi)) {
      const prefix = block.text.slice(0, match.index);
      if (/\b(?:never|not|no\s+longer|does\s+not|doesn't|must\s+not|cannot)\b[^.;]*$/i.test(prefix)) continue;
      problems.push(
        `${name}:${block.start + 1} claims the menu scope falls back to the raw store id: ${block.text.slice(0, 160)}`,
      );
    }
  }
  return problems;
}

test("shipped root/reference docs describe the current verified menu scope, never resolveRestId/store-id fallback", () => {
  const docs = shippedMarkdown(ROOT).filter((rel) => !rel.includes("/") || rel.startsWith("references/"));
  for (const required of ["PRODUCTION_RUNBOOK.md", "references/petpooja_save_order_api.md"]) {
    assert.ok(docs.includes(required), `${required} must be in the scanned menu-scope doc set`);
  }
  const problems = docs.flatMap((rel) =>
    staleMenuScopeProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  // Current truth must be stated where operators and implementers read it.
  for (const rel of ["PRODUCTION_RUNBOOK.md", "references/petpooja_save_order_api.md"]) {
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    for (const token of [
      "resolveVerifiedMenuScope",
      "getMenuScope",
      "readLegacyStoreRestId",
      "MENU_SCOPE_UNRESOLVED",
    ]) {
      assert.ok(text.includes(token), `${rel} must name ${token}`);
    }
  }
});

test("REGRESSION: stale resolveRestId/store-id fallback wording fails; the corrected wording passes", () => {
  const staleRunbook = [
    "> `burgonomics-foundation-core` `menuService.resolveRestId` reads it, falls back",
    "> to the store id only when it is EMPTY, then queries",
    "> `products.where(\"restId\", \"==\", …)`",
  ].join("\n");
  const staleProblems = staleMenuScopeProblems("PRODUCTION_RUNBOOK.md", staleRunbook);
  assert.equal(staleProblems.length, 2, staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /resolveRestId/.test(p)), staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /falls back to the raw store id/.test(p)), staleProblems.join("\n"));

  const staleApi =
    "resolves a store's product scope from it (`resolveRestId`, falling back to the store id only when empty)";
  assert.equal(staleMenuScopeProblems("references/petpooja_save_order_api.md", staleApi).length, 2);

  const rawStoreId = "resolveVerifiedMenuScope falls back to the raw storeId when absent";
  assert.equal(staleMenuScopeProblems("fixture.md", rawStoreId).length, 1);

  const corrected = [
    "`menuService.resolveVerifiedMenuScope(storeId)` first calls",
    "`outletConfigService.getMenuScope(storeId)` — the outlet-config HTTP endpoint is",
    "the source of truth (cached per store). Only if that fails does it try",
    "`readLegacyStoreRestId(storeId)`, reading `stores/{storeId}.petpoojaRestId` as an",
    "**uncached** transitional fallback; it NEVER falls back to the raw store id.",
    "If neither resolves it returns `MENU_SCOPE_UNRESOLVED` and callers fail closed.",
  ].join("\n");
  assert.deepEqual(staleMenuScopeProblems("fixture.md", corrected), []);
});

/** Order status vocabulary emitted by functions/src/modules/orders/orderStatus.ts. */
const ORDER_STATUS_SOURCE = "functions/src/modules/orders/orderStatus.ts";

function orderStatusVocabulary(root) {
  const source = readFileSync(path.join(root, ORDER_STATUS_SOURCE), "utf8");
  const codes = new Set([...source.matchAll(/\bcode:\s*"([A-Z][A-Z0-9_]*)"/g)].map((match) => match[1]));
  const meta = /interface DeliveryStatusMeta \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? "";
  const kindDecl = /kind:\s*([^;]+);/.exec(meta)?.[1] ?? "";
  const kinds = new Set([...kindDecl.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]));
  return { codes, kinds };
}

/** The persisted `status: { ... }` object inside the Order interface, plus its leading doc comment. */
function orderStatusSchemaBlock(schemaText) {
  const lines = schemaText.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ {2}status:\s*\{/.test(line));
  if (start === -1) return null;
  let blockStart = start;
  while (blockStart > 0 && /^ {2}\/\//.test(lines[blockStart - 1])) blockStart -= 1;
  const end = lines.findIndex((line, index) => index > start && /^ {2}\};/.test(line));
  if (end === -1) return null;
  return lines.slice(blockStart, end + 1).join("\n");
}

const RETIRED_ORDER_STATUS_UNION =
  /status:\s*'pending'\s*\|\s*'accepted'\s*\|\s*'preparing'\s*\|\s*'ready'\s*\|\s*'out_for_delivery'\s*\|\s*'delivered'\s*\|\s*'cancelled'/;

function orderStatusSchemaProblems(schemaText, vocabulary) {
  const problems = [];
  if (RETIRED_ORDER_STATUS_UNION.test(schemaText)) {
    problems.push("Order.status still documents the retired lowercase string union");
  }
  const block = orderStatusSchemaBlock(schemaText);
  if (!block) return [...problems, "orders.status persisted object block is missing"];
  const codeDecl = /code:[\s\S]*?;/.exec(block)?.[0] ?? "";
  const documentedCodes = new Set(
    [...codeDecl.matchAll(/['"]([A-Z][A-Z0-9_]*)['"]/g)].map((match) => match[1]),
  );
  for (const code of vocabulary.codes) {
    if (!documentedCodes.has(code)) problems.push(`Order.status.code is missing ${code}`);
  }
  for (const code of documentedCodes) {
    if (!vocabulary.codes.has(code)) problems.push(`Order.status.code documents unknown ${code}`);
  }
  const kindDecl = /kind:\s*([^;]+);/.exec(block)?.[1] ?? "";
  const documentedKinds = new Set([...kindDecl.matchAll(/['"]([a-z_]+)['"]/g)].map((match) => match[1]));
  for (const kind of vocabulary.kinds) {
    if (!documentedKinds.has(kind)) problems.push(`Order.status.kind is missing ${kind}`);
  }
  for (const kind of documentedKinds) {
    if (!vocabulary.kinds.has(kind)) problems.push(`Order.status.kind documents unknown ${kind}`);
  }
  if (!/PARTNER_TO_DELIVERY/.test(block)) {
    problems.push("Order.status must explain the PARTNER_TO_DELIVERY partner-input mapping");
  }
  if (!/bare[- ]string/i.test(block)) {
    problems.push("Order.status must note legacy bare-string status values are tolerated");
  }
  return problems;
}

/** §1 of order_flow.md must name the fulfillment forks and defer to the schema. */
function orderFlowVocabularyProblems(text) {
  const start = text.indexOf("## 1.");
  const end = start === -1 ? -1 : text.indexOf("\n## 2.", start);
  const section = start === -1 ? "" : text.slice(start, end === -1 ? undefined : end);
  if (!section) return ["references/order_flow.md §1 state machine is missing"];
  const problems = [];
  if (!/references\/firestore_schema\.md/.test(section)) {
    problems.push("references/order_flow.md §1 must point at references/firestore_schema.md for the full Order.status vocabulary");
  }
  for (const code of ["PICKED_UP", "COMPLETED"]) {
    if (!section.includes(code)) {
      problems.push(`references/order_flow.md §1 omits the persisted ${code} status literal`);
    }
  }
  return problems;
}

test("Order.status documents the persisted DeliveryStatusMeta vocabulary from orderStatus.ts", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const vocabulary = orderStatusVocabulary(ROOT);
  assert.equal(
    vocabulary.codes.size,
    10,
    `expected 10 emitted status codes, found ${[...vocabulary.codes].join(", ")}`,
  );
  for (const code of [
    "PLACED",
    "CONFIRMED",
    "PREPARING",
    "READY_FOR_PICKUP",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
    "CANCELLED",
    "READY_TO_SERVE",
    "COMPLETED",
    "PICKED_UP",
  ]) {
    assert.ok(vocabulary.codes.has(code), `orderStatus.ts must still emit ${code}`);
  }
  assert.deepEqual(
    [...vocabulary.kinds].sort(),
    ["cancelled", "completed", "failed", "in_progress", "unknown", "upcoming"],
  );
  assert.deepEqual(orderStatusSchemaProblems(schema, vocabulary), []);

  // R7 item 6: order_flow.md's "written literals" paragraph omitted the
  // takeaway PICKED_UP and dine-in COMPLETED forks orderStatus.ts persists.
  const orderFlow = readFileSync(path.join(ROOT, "references/order_flow.md"), "utf8");
  assert.deepEqual(orderFlowVocabularyProblems(orderFlow), []);
  const staleOrderFlow = [
    "## 1. Order State Machine",
    "These are the written literals from orderStatus.ts (PLACED/CONFIRMED/PREPARING/",
    "READY_FOR_PICKUP/OUT_FOR_DELIVERY/DELIVERED/CANCELLED, plus the dine-in READY_TO_SERVE fork).",
    "## 2. Next",
  ].join("\n");
  assert.ok(
    orderFlowVocabularyProblems(staleOrderFlow).length >= 2,
    "the old omission of PICKED_UP/COMPLETED and the schema pointer must fail",
  );
});

test("REGRESSION: the retired lowercase Order.status union and missing/unknown codes fail", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const vocabulary = orderStatusVocabulary(ROOT);

  const stale = schema.replace(
    /  status: \{[\s\S]*?\n  \};/,
    "  status: 'pending' | 'accepted' | 'preparing' | 'ready' | 'out_for_delivery' | 'delivered' | 'cancelled';",
  );
  assert.notEqual(stale, schema, "fixture must restore the retired lowercase union");
  const staleProblems = orderStatusSchemaProblems(stale, vocabulary);
  assert.ok(staleProblems.some((p) => /retired lowercase string union/.test(p)), staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /persisted object block is missing/.test(p)), staleProblems.join("\n"));

  const missingCode = schema.replace("\n      | 'PICKED_UP'", "");
  assert.notEqual(missingCode, schema, "fixture must drop PICKED_UP");
  assert.ok(
    orderStatusSchemaProblems(missingCode, vocabulary).some((p) => /missing PICKED_UP/.test(p)),
    orderStatusSchemaProblems(missingCode, vocabulary).join("\n"),
  );

  const unknownCode = schema.replace("| 'PICKED_UP'", "| 'PICKED_UP' | 'SHIPPED'");
  assert.notEqual(unknownCode, schema, "fixture must add an unknown code");
  assert.ok(
    orderStatusSchemaProblems(unknownCode, vocabulary).some((p) => /unknown SHIPPED/.test(p)),
    orderStatusSchemaProblems(unknownCode, vocabulary).join("\n"),
  );
});

/** All TypeScript source text under functions/src (read-only corpus for literal pins). */
function functionsSourceCorpus(root) {
  const dir = path.join(root, "functions", "src");
  const files = [];
  const walk = (absolute) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const full = path.join(absolute, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  };
  walk(dir);
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

function paymentAuditSection(schemaText) {
  const heading = "### `payment_audits/{auditId}`";
  const start = schemaText.indexOf(heading);
  if (start === -1) return null;
  const after = schemaText.slice(start + heading.length);
  const next = after.search(/\n### /);
  return heading + (next === -1 ? after : after.slice(0, next));
}

const PAYMENT_AUDIT_ACTIONS = [
  "payment_captured",
  "refund_processed",
  "coupon_released_after_gateway_refusal",
];
const PAYMENT_AUDIT_RETIRED = [
  "payment_verified",
  "refund_initiated",
  "dispute_logged",
  "gstAmount",
  "brandRoyaltyPaise",
];
const PAYMENT_AUDIT_DOC_PREFIXES = ["aud_evt_", "aud_payout_evt_", "aud_rfnd_", "aud_mint_"];

function paymentAuditDocProblems(schemaText, functionsSource) {
  const problems = [];
  const section = paymentAuditSection(schemaText);
  if (!section) return ["payment_audits schema section is missing"];
  for (const literal of PAYMENT_AUDIT_RETIRED) {
    if (new RegExp(`\\b${literal}\\b`).test(section)) {
      problems.push(`payment_audits still documents retired literal ${literal}`);
    }
  }
  const actions = new Set(
    [...section.matchAll(/\baction:\s*['"]([a-z0-9_]+)['"]/g)].map((match) => match[1]),
  );
  for (const action of PAYMENT_AUDIT_ACTIONS) {
    if (!actions.has(action)) problems.push(`payment_audits is missing documented action ${action}`);
  }
  for (const action of actions) {
    if (!functionsSource.includes(`"${action}"`) && !functionsSource.includes(`'${action}'`)) {
      problems.push(`payment_audits action ${action} does not exist in functions/src`);
    }
  }
  for (const prefix of PAYMENT_AUDIT_DOC_PREFIXES) {
    if (!section.includes(prefix)) problems.push(`payment_audits is missing doc-id prefix ${prefix}`);
    if (!functionsSource.includes(prefix)) {
      problems.push(`payment_audits doc-id prefix ${prefix} does not exist in functions/src`);
    }
  }
  return problems;
}

test("payment_audits documents the real heterogeneous writers and action literals in functions/src", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const source = functionsSourceCorpus(ROOT);
  assert.deepEqual(paymentAuditDocProblems(schema, source), []);
  for (const prefix of PAYMENT_AUDIT_DOC_PREFIXES) {
    assert.ok(source.includes(prefix), `functions/src must still write ${prefix} rows`);
  }
  for (const action of PAYMENT_AUDIT_ACTIONS) {
    assert.ok(source.includes(`"${action}"`), `functions/src must still write action ${action}`);
  }
});

test("REGRESSION: retired payment_audits fields/actions and phantom actions fail", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const source = functionsSourceCorpus(ROOT);

  const retiredBlock = [
    "### `payment_audits/{auditId}`",
    "```typescript",
    "interface PaymentAudit {",
    "  event: 'payment_verified' | 'refund_initiated' | 'dispute_logged';",
    "  gstAmount: number;",
    "  brandRoyaltyPaise: number;",
    "}",
    "```",
  ].join("\n");
  const staleSchema = schema.replace(paymentAuditSection(schema), retiredBlock);
  assert.notEqual(staleSchema, schema, "fixture must restore the retired interface");
  const staleProblems = paymentAuditDocProblems(staleSchema, source);
  for (const literal of PAYMENT_AUDIT_RETIRED) {
    assert.ok(
      staleProblems.some((p) => p.includes(`retired literal ${literal}`)),
      `${literal}: ${staleProblems.join("\n")}`,
    );
  }
  assert.ok(
    staleProblems.some((p) => /missing documented action payment_captured/.test(p)),
    staleProblems.join("\n"),
  );

  const phantomAction = schema.replace("action: 'refund_processed'", "action: 'refund_magic'");
  assert.notEqual(phantomAction, schema, "fixture must rename a documented action");
  assert.ok(
    paymentAuditDocProblems(phantomAction, source).some((p) =>
      /action refund_magic does not exist in functions\/src/.test(p),
    ),
    paymentAuditDocProblems(phantomAction, source).join("\n"),
  );
});

function productsSchemaBlock(schemaText) {
  const heading = "### `products/{productId}`";
  const start = schemaText.indexOf(heading);
  if (start === -1) return null;
  const after = schemaText.slice(start + heading.length);
  const next = after.search(/\n### /);
  return heading + (next === -1 ? after : after.slice(0, next));
}

const PRODUCT_REQUIRED_FIELDS = ["branchId", "restId", "inStock", "isAvailable", "available"];

function productsSchemaProblems(schemaText) {
  const problems = [];
  const block = productsSchemaBlock(schemaText);
  if (!block) return ["products schema block is missing"];
  for (const field of PRODUCT_REQUIRED_FIELDS) {
    if (!new RegExp(`^ {2}${field}\\??:`, "m").test(block)) {
      problems.push(`products schema is missing field ${field}`);
    }
  }
  if (!/prod_<branchId>_<petpoojaItemId>/.test(block)) {
    problems.push("products schema must document the Petpooja-synced doc id prod_<branchId>_<petpoojaItemId>");
  }
  if (!/stock triplet/i.test(block)) {
    problems.push("products schema must document the inStock/isAvailable/available stock triplet");
  }
  return problems;
}

test("products schema documents branch/menu join keys and the stock triplet", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  assert.deepEqual(productsSchemaProblems(schema), []);
  const block = productsSchemaBlock(schema);
  assert.match(block, /inStock[\s\S]{0,200}isAvailable[\s\S]{0,200}available|isAvailable[\s\S]{0,200}inStock/i);
});

test("REGRESSION: a products schema without branchId/restId/stock triplet fails", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const stale = schema.replace(
    productsSchemaBlock(schema),
    [
      "### `products/{productId}`",
      "```typescript",
      "interface Product {",
      "  id: string;",
      "  name: string;",
      "  price: number;",
      "  available: boolean;",
      "}",
      "```",
    ].join("\n"),
  );
  assert.notEqual(stale, schema, "fixture must drop the new product fields");
  const problems = productsSchemaProblems(stale);
  for (const field of ["branchId", "restId", "inStock", "isAvailable"]) {
    assert.ok(problems.some((p) => p.includes(`missing field ${field}`)), `${field}: ${problems.join("\n")}`);
  }
  assert.ok(problems.some((p) => /prod_<branchId>_<petpoojaItemId>/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /stock triplet/.test(p)), problems.join("\n"));
});

function residualSection(text, startHeading, nextHeading) {
  const start = text.indexOf(startHeading);
  if (start === -1) return null;
  const end = text.indexOf(nextHeading, start);
  return end === -1 ? text.slice(start) : text.slice(start, end);
}

function residualTtlProblems(text) {
  const problems = [];
  if (/no\s+TTL\s+policies/i.test(text)) {
    problems.push(
      "accepted-residuals.md claims 'no TTL policies' although TTL is enabled on rate_limits and petpooja_webhook_replays",
    );
  }
  const section11 = residualSection(text, "## 11.", "## 12.");
  if (!section11 || !/TTL[\s\S]{0,120}Enabled/i.test(section11)) {
    problems.push("§11 no longer records TTL enabled on rate_limits; re-check §18");
  }
  const section18 = residualSection(text, "## 18.", "## 19.");
  if (!section18) return [...problems, "§18 DR posture section is missing"];
  if (!/rate_limits/.test(section18)) problems.push("§18 must state TTL is enabled on rate_limits");
  if (!/petpooja_webhook_replays/.test(section18)) {
    problems.push("§18 must state TTL is enabled on petpooja_webhook_replays");
  }
  if (!/no\s+TTL\s+on\s+(?:the\s+)?audit\/snapshot\/quote/i.test(section18)) {
    problems.push("§18 must state there is no TTL on the audit/snapshot/quote collections");
  }
  return problems;
}

test("accepted-residuals §18 narrows TTL to rate_limits and petpooja_webhook_replays", () => {
  const text = readFileSync(path.join(ROOT, "references/accepted-residuals.md"), "utf8");
  assert.deepEqual(residualTtlProblems(text), []);
  const section18 = residualSection(text, "## 18.", "## 19.");
  assert.match(section18, /rate_limits/);
  assert.match(section18, /petpooja_webhook_replays/);
  assert.doesNotMatch(text, /no\s+TTL\s+policies/i);

  // Negative fixture: the old blanket claim while §11 stays enabled fails.
  const stale = text.replace(
    /Firestore TTL is enabled only[\s\S]*?audit\/snapshot\/quote collections\./,
    "no TTL policies",
  );
  assert.notEqual(stale, text, "fixture must restore the blanket no-TTL claim");
  const staleProblems = residualTtlProblems(stale);
  assert.ok(staleProblems.some((p) => /no TTL policies/.test(p)), staleProblems.join("\n"));
  assert.ok(
    staleProblems.some((p) => /must state TTL is enabled on rate_limits/.test(p)),
    staleProblems.join("\n"),
  );

  // A §18 that drops rate_limits fails even without the blanket sentence.
  const missingRateLimits = text.replace("`rate_limits`", "`unrelated_collection`");
  assert.notEqual(missingRateLimits, text, "fixture must drop rate_limits from §18");
  assert.ok(
    residualTtlProblems(missingRateLimits).some((p) => /rate_limits/.test(p)),
    residualTtlProblems(missingRateLimits).join("\n"),
  );
});

// --- Wave 36 R4: TTL posture in PRODUCTION_LAUNCH_INPUTS.md -----------------

/**
 * R4-P3-1: PRODUCTION_LAUNCH_INPUTS.md repeated accepted-residuals' retired
 * blanket "no TTL policies anywhere" line while §11/§18 and firestore_schema
 * record TTL enabled on rate_limits and petpooja_webhook_replays. The DR
 * snapshot must state the narrowed truth: TTL only on those two collections,
 * none on the audit/snapshot/quote collections.
 */
function launchInputsTtlProblems(text) {
  const problems = [];
  if (/no\s+TTL\s+policies/i.test(text)) {
    problems.push(
      "PRODUCTION_LAUNCH_INPUTS.md claims 'no TTL policies' although TTL is enabled on rate_limits and petpooja_webhook_replays",
    );
  }
  if (
    !/TTL\s+is\s+enabled\s+only\s+on[\s\S]{0,160}?rate_limits[\s\S]{0,80}?petpooja_webhook_replays/i.test(text)
  ) {
    problems.push(
      "PRODUCTION_LAUNCH_INPUTS.md must state Firestore TTL is enabled only on rate_limits and petpooja_webhook_replays",
    );
  }
  if (!/no\s+TTL\s+on\s+(?:the\s+)?audit\/snapshot\/quote/i.test(text)) {
    problems.push(
      "PRODUCTION_LAUNCH_INPUTS.md must state there is no TTL on the audit/snapshot/quote collections",
    );
  }
  return problems;
}

test("PRODUCTION_LAUNCH_INPUTS.md narrows TTL to rate_limits and petpooja_webhook_replays, never blanket no-TTL", () => {
  const text = readFileSync(path.join(ROOT, "PRODUCTION_LAUNCH_INPUTS.md"), "utf8");
  assert.deepEqual(launchInputsTtlProblems(text), []);
  assert.match(text, /Firestore TTL is enabled only on `rate_limits` and `petpooja_webhook_replays`/);
  assert.match(text, /no TTL on the audit\/snapshot\/quote collections/);

  // Negative fixture: the old blanket line must fail every check.
  const stale = text.replace(
    /No export jobs to Cloud Storage; Firestore TTL is enabled only on[\s\S]*?audit\/snapshot\/quote collections\./,
    "No export jobs to Cloud Storage, no TTL policies anywhere.",
  );
  assert.notEqual(stale, text, "fixture must restore the old blanket no-TTL line");
  const staleProblems = launchInputsTtlProblems(stale);
  assert.ok(staleProblems.some((p) => /no TTL policies/.test(p)), staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /rate_limits/.test(p)), staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /audit\/snapshot\/quote/.test(p)), staleProblems.join("\n"));
});

// --- Wave 36 R4: backend_upgrade_spec status transitions use shipped meta ---

/**
 * R4-P3-2: backend_upgrade_spec.md documented `status.kind =
 * "out_for_delivery"` / `"delivered"` for provider webhooks, values outside
 * DeliveryStatusMeta. STARTED_DELIVERY writes status.code = "OUT_FOR_DELIVERY"
 * with kind "in_progress"; DELIVERED writes status.code = "DELIVERED" with
 * kind "completed" and terminal: true (orderStatus.ts / dispatch.webhooks.ts).
 */
function backendSpecStatusProblems(name, text, vocabulary) {
  const problems = [];
  let kindAssignments = 0;
  let codeAssignments = 0;
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/status\.kind\s*=\s*["']([a-z_]+)["']/g)) {
      kindAssignments += 1;
      if (!vocabulary.kinds.has(match[1])) {
        problems.push(
          `${name}:${index + 1} status.kind = "${match[1]}" is outside the shipped DeliveryStatusMeta kind union`,
        );
      }
    }
    for (const match of line.matchAll(/status\.code\s*=\s*["']([A-Z][A-Z0-9_]*)["']/g)) {
      codeAssignments += 1;
      if (!vocabulary.codes.has(match[1])) {
        problems.push(
          `${name}:${index + 1} status.code = "${match[1]}" is outside the shipped Order.status code vocabulary`,
        );
      }
    }
  });
  if (kindAssignments === 0 || codeAssignments === 0) {
    problems.push(
      `${name}: provider webhook status transitions must document status.code/status.kind assignments (vacuous guard)`,
    );
  }
  const startedLine = lines.find((line) => /`?STARTED_DELIVERY`?/.test(line) && /status\./.test(line));
  if (
    !startedLine ||
    !/status\.code\s*=\s*["']OUT_FOR_DELIVERY["']/.test(startedLine) ||
    !/status\.kind\s*=\s*["']in_progress["']/.test(startedLine)
  ) {
    problems.push(
      `${name}: STARTED_DELIVERY must set status.code = "OUT_FOR_DELIVERY" with status.kind = "in_progress"`,
    );
  }
  const deliveredLine = lines.find((line) => /`?DELIVERED`?\s*(?:→|->)/.test(line) && /status\./.test(line));
  if (
    !deliveredLine ||
    !/status\.code\s*=\s*["']DELIVERED["']/.test(deliveredLine) ||
    !/status\.kind\s*=\s*["']completed["']/.test(deliveredLine) ||
    !/terminal\s*[:=]\s*true/.test(deliveredLine)
  ) {
    problems.push(
      `${name}: DELIVERED must set status.code = "DELIVERED" with status.kind = "completed" and terminal: true`,
    );
  }
  return problems;
}

test("backend_upgrade_spec provider webhook transitions use shipped Order.status code/kind values", () => {
  const name = "references/backend_upgrade_spec.md";
  const text = readFileSync(path.join(ROOT, name), "utf8");
  const vocabulary = orderStatusVocabulary(ROOT);
  assert.deepEqual(backendSpecStatusProblems(name, text, vocabulary), []);

  const stale = text
    .replace(
      '`STARTED_DELIVERY` → Sets `status.code = "OUT_FOR_DELIVERY"` with `status.kind = "in_progress"`.',
      '`STARTED_DELIVERY` → Sets `status.kind = "out_for_delivery"`.',
    )
    .replace(
      '`DELIVERED` → Sets `status.code = "DELIVERED"` with `status.kind = "completed"` and `terminal: true`.',
      '`DELIVERED` → Sets `status.kind = "delivered"`.',
    );
  assert.notEqual(stale, text, "fixture must restore the old invalid status.kind lines");
  const staleProblems = backendSpecStatusProblems(name, stale, vocabulary);
  assert.ok(staleProblems.some((p) => /out_for_delivery/.test(p)), staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /"delivered"/.test(p)), staleProblems.join("\n"));
  assert.ok(staleProblems.some((p) => /STARTED_DELIVERY must set/.test(p)), staleProblems.join("\n"));
});

// --- Wave 36 R7: Order.dispatchStatus documents the full DispatchStatus union -

const DISPATCH_TYPES_SOURCE = "functions/src/modules/dispatch/types.ts";

function dispatchStatusMembers(root) {
  const source = readFileSync(path.join(root, DISPATCH_TYPES_SOURCE), "utf8");
  const decl = /export\s+type\s+DispatchStatus\s*=([\s\S]*?);/.exec(source)?.[1] ?? "";
  const cleaned = decl.replace(/\/\/[^\n]*/g, "");
  return new Set([...cleaned.matchAll(/["']([a-z_]+)["']/g)].map((match) => match[1]));
}

function dispatchStatusSchemaProblems(schemaText, members) {
  const line = schemaText.split(/\r?\n/).find((entry) => /^\s*dispatchStatus\?\s*:/.test(entry));
  if (!line) return ["Order.dispatchStatus schema line is missing"];
  const problems = [];
  const unionText = line.replace(/\/\/.*$/, "");
  const documented = new Set([...unionText.matchAll(/["']([a-z_]+)["']/g)].map((match) => match[1]));
  for (const member of members) {
    if (!documented.has(member)) problems.push(`Order.dispatchStatus is missing ${member}`);
  }
  for (const member of documented) {
    if (!members.has(member)) problems.push(`Order.dispatchStatus documents unknown ${member}`);
  }
  if (documented.size === 0) problems.push("Order.dispatchStatus documents no union members (vacuous guard)");
  return problems;
}

test("Order.dispatchStatus documents the exact seven-member DispatchStatus union from dispatch/types.ts", () => {
  const schema = readFileSync(path.join(ROOT, "references/firestore_schema.md"), "utf8");
  const members = dispatchStatusMembers(ROOT);
  assert.deepEqual(
    [...members].sort(),
    [
      "cancelled_by_store",
      "dispatch_failed",
      "dispatch_pending",
      "dispatched",
      "manual_pending",
      "needs_reconciliation",
      "needs_review",
    ],
  );
  assert.deepEqual(dispatchStatusSchemaProblems(schema, members), []);

  // Negative fixture: a newly documented member missing must fail.
  const missing = schema.replace(" | 'needs_reconciliation' | 'needs_review';", " | 'needs_review';");
  assert.notEqual(missing, schema, "fixture must drop needs_reconciliation from the dispatchStatus union");
  const missingProblems = dispatchStatusSchemaProblems(missing, members);
  assert.ok(
    missingProblems.some((p) => /missing needs_reconciliation/.test(p)),
    missingProblems.join("\n"),
  );

  // Negative fixture: a member not in dispatch/types.ts must fail.
  const extra = schema.replace(
    "'needs_reconciliation' | 'needs_review';",
    "'needs_reconciliation' | 'needs_review' | 'rider_cancelled';",
  );
  assert.notEqual(extra, schema, "fixture must add an unknown dispatchStatus member");
  assert.ok(
    dispatchStatusSchemaProblems(extra, members).some((p) => /unknown rider_cancelled/.test(p)),
    dispatchStatusSchemaProblems(extra, members).join("\n"),
  );
});

// --- Wave 36 R4: R18 dated historical banner and resolved partner assetlinks -

const R18_DOC = "R18-ios-release-preparation.md";
const R18_BANNER = />\s*\*\*Historical record \(2026-10-23; reconciled 2026-12-20\):\*\*/i;
const R18_PARTNER_MISSING_CLAIMS = [
  /Partner site publishes no/i,
  /partner publish dir has no[\s\S]{0,80}?assetlinks\.json/i,
  /\bpartner\b[^\n]{0,80}\bhas no\b[^\n]{0,80}\bassetlinks\.json/i,
  /\bpartner Android App Links cannot verify\b/i,
];

function r18HistoricalProblems(text) {
  const problems = [];
  const head = text.slice(0, 1200);
  if (!R18_BANNER.test(head)) {
    problems.push(
      `${R18_DOC}: must open with the dated historical/reconciled banner 'Historical record (2026-10-23; reconciled 2026-12-20)'`,
    );
  }
  if (!/PRODUCTION_RUNBOOK\.md/.test(head) || !/STORE_SUBMISSION_GUIDE\.md/.test(head)) {
    problems.push(`${R18_DOC}: banner must name PRODUCTION_RUNBOOK.md and STORE_SUBMISSION_GUIDE.md as current truth`);
  }
  if (!/assetlinks\.json/i.test(head) || !/\bnow\b|\bships?\b/i.test(head)) {
    problems.push(`${R18_DOC}: banner must state that partner assetlinks.json now ships`);
  }
  for (const pattern of R18_PARTNER_MISSING_CLAIMS) {
    const match = pattern.exec(text);
    if (match) {
      problems.push(
        `${R18_DOC}: present-tense claim that the partner lacks assetlinks.json: "${match[0].slice(0, 100)}"`,
      );
    }
  }
  return problems;
}

test("R18 is banner-marked historical and no longer claims the partner lacks assetlinks.json", () => {
  const text = readFileSync(path.join(ROOT, R18_DOC), "utf8");
  assert.deepEqual(r18HistoricalProblems(text), []);

  const finding7 = text.split(/\r?\n/).find((line) => /^\|\s*7\s*\|/.test(line)) ?? "";
  assert.match(finding7, /RESOLVED/, "finding 7 must be marked RESOLVED");
  assert.match(finding7, /assetlinks\.json/, "finding 7 must name the shipped partner assetlinks.json");
  assert.doesNotMatch(finding7, /publishes no|Reported only/i, "finding 7 must not keep the old no-assetlinks verdict");

  const item5 = text.indexOf("5. **Partner `assetlinks.json`**");
  assert.notEqual(item5, -1, "§5 item 5 (partner assetlinks) must remain present and marked resolved");
  const item5End = text.indexOf("\n## ", item5);
  const item5Text = text.slice(item5, item5End === -1 ? undefined : item5End);
  assert.match(item5Text, /RESOLVED/i, "§5 item 5 must be marked RESOLVED");
  assert.match(item5Text, /assetlinks\.json/, "§5 item 5 must name the shipped partner assetlinks.json");
  assert.doesNotMatch(item5Text, /\bhas no\b|cannot verify/i, "§5 item 5 must not keep the old partner-missing claim");

  // Negative fixture: the old unbannered claims fail both banner and claim checks.
  const stale = [
    "# R18 — iOS Release Preparation (credential-free source repairs)",
    "",
    "| 7 | Partner site publishes no `assetlinks.json` | **PROVEN defect, out of ownership** | Reported only, not touched |",
    "",
    "5. **Partner `assetlinks.json`** — the partner publish dir has no",
    "   `assetlinks.json` at all, so partner Android App Links cannot verify. Out of",
    "   this lane's ownership; recorded as finding 7.",
  ].join("\n");
  const staleProblems = r18HistoricalProblems(stale);
  assert.ok(
    staleProblems.some((p) => /dated historical\/reconciled banner/.test(p)),
    staleProblems.join("\n"),
  );
  assert.ok(
    staleProblems.some((p) => /present-tense claim/.test(p)),
    staleProblems.join("\n"),
  );
});

// --- Wave 36 R4: root docs use cap:sync:android for the Partner release path -

/**
 * R4-P3-4: Partner's Android release procedure must run
 * `npm run cap:sync:android` (rebuilds the mobile bundle and runs the Android
 * preflight before syncing), never bare `npx cap sync android`.
 * Customer blocks may use the equivalent pair or their own
 * `npm run cap:sync:android`; prose warnings are allowed.
 */
function partnerBareCapSyncProblems(name, text) {
  const problems = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let fenceApp = null;
  lines.forEach((line, index) => {
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      fenceApp = null;
      return;
    }
    if (inFence) {
      const mentionsCustomer = /\b(?:Customer(?: App)?|burgonomics-foundation-core)\b/i.test(line);
      const mentionsPartner = /\b(?:Partner(?: POS)? App|burgonomics-partner)\b/i.test(line);
      if (mentionsCustomer && !mentionsPartner) fenceApp = "customer";
      if (mentionsPartner && !mentionsCustomer) fenceApp = "partner";
      if (/\bnpx\s+cap\s+sync\s+android\b/.test(line) && fenceApp === "partner") {
        problems.push(
          `${name}:${index + 1} Partner release instruction runs bare npx cap sync android; use npm run cap:sync:android (rebuilds mobile + Android preflight)`,
        );
      }
      return;
    }
    if (
      /\bnpx\s+cap\s+sync\s+android\b/.test(line) &&
      /\bPartner\b/i.test(line) &&
      !/\b(?:never|do not|don't|must not|should not|avoid|instead of|warning|not)\b/i.test(line)
    ) {
      problems.push(
        `${name}:${index + 1} prose instructs a bare npx cap sync android for the Partner: ${line.trim().slice(0, 160)}`,
      );
    }
  });
  return problems;
}

test("shipped root docs never instruct a bare npx cap sync android for the Partner release path", () => {
  const docs = shippedMarkdown(ROOT).filter((rel) => !rel.includes("/"));
  for (const required of ["RELEASE_AND_INTEGRATION_GUIDE.md", "STORE_SUBMISSION_GUIDE.md"]) {
    assert.ok(docs.includes(required), `${required} must be in the scanned root-doc set`);
  }
  const problems = docs.flatMap((rel) =>
    partnerBareCapSyncProblems(rel, readFileSync(path.join(ROOT, rel), "utf8")),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  for (const rel of ["RELEASE_AND_INTEGRATION_GUIDE.md", "STORE_SUBMISSION_GUIDE.md"]) {
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    const partnerAt = text.indexOf("cd ../../burgonomics-partner");
    assert.notEqual(partnerAt, -1, `${rel}: Partner Android release block is missing`);
    const block = text.slice(partnerAt, partnerAt + 260);
    assert.match(block, /^cd \.\.\/\.\.\/burgonomics-partner\s*\nnpm run cap:sync:android\b/, rel);
    assert.match(
      block,
      /npm run cap:sync:android[\s\S]{0,80}?\bcd android\b[\s\S]{0,40}?\.\/gradlew bundleRelease/,
      `${rel}: Partner block must run cap:sync:android, cd android, ./gradlew bundleRelease in order`,
    );
    assert.doesNotMatch(
      block,
      /\bnpx\s+cap\s+sync\s+android\b/,
      `${rel}: Partner block must not run bare cap sync android`,
    );
  }

  // Negative fixture: the old build:mobile + bare cap sync android procedure fails.
  const stale = [
    "```powershell",
    "# 2. Partner POS App (.aab)",
    "cd ../../burgonomics-partner",
    "npm run build:mobile",
    "npx cap sync android",
    "cd android",
    "./gradlew bundleRelease",
    "```",
  ].join("\n");
  const staleProblems = partnerBareCapSyncProblems("fixture.md", stale);
  assert.ok(
    staleProblems.some((p) => /bare npx cap sync android/.test(p)),
    staleProblems.join("\n"),
  );

  // Prose warning is legal.
  assert.deepEqual(
    partnerBareCapSyncProblems(
      "fixture.md",
      "Never run `npx cap sync android` directly for the Partner; use `npm run cap:sync:android` instead.",
    ),
    [],
  );
});
