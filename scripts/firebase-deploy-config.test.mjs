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
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** Directive tokens from a CSP string, e.g. connect-src -> [...]. */
function cspDirective(csp, directive) {
  const match = new RegExp(`(?:^|;)\\s*${directive}\\s+([^;]+)`, "i").exec(String(csp ?? ""));
  return match ? match[1].trim().split(/\s+/) : [];
}

function hostingCsp(site) {
  const rule = (site.headers ?? []).find((entry) =>
    (entry.headers ?? []).some((header) => String(header.key).toLowerCase() === "content-security-policy"),
  );
  return rule?.headers.find((header) => String(header.key).toLowerCase() === "content-security-policy")?.value;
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
    for (const key of ["ignore", "headers", "rewrites"]) {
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

test("documented deploy commands always name --config and --project", () => {
  const docs = [
    "_config/deployment_strategy.md",
    "PRODUCTION_RUNBOOK.md",
    "PRODUCTION_LAUNCH_INPUTS.md",
    "STORE_SUBMISSION_GUIDE.md",
  ];
  for (const doc of docs) {
    const lines = readFileSync(path.join(ROOT, doc), "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      // Only command lines (optionally indented in a fenced block); prose that
      // mentions firebase deploy mid-sentence is not matched.
      if (!/^\s*firebase deploy\b/.test(line)) return;
      assert.match(line, /--config\s+\S+/, `${doc}:${index + 1} deploy command lacks --config`);
      assert.match(line, /--project\s+\S+/, `${doc}:${index + 1} deploy command lacks --project`);
    });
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
