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
