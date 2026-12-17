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
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const found = new Set();
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
      found.add(path.join(root, entry.name));
    }
  }
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".md")) found.add(full);
    }
  };
  walk(path.join(root, "client-handover"));
  walk(path.join(root, "docs"));
  walk(path.join(root, "references"));
  const functionsReadme = path.join(root, "functions/README.md");
  if (existsSync(functionsReadme)) found.add(functionsReadme);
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
];
const RETIREMENT_NOTE = /\b(retired|retirement|decommission\w*|no longer|legacy|not part of|replaced by|sunset)\b/i;

function retiredCapabilityProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!/\b(Porter|Route|loyalty|Grill\s?Coins)\b/i.test(line)) return;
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

test("REGRESSION: a current Porter/Route/loyalty claim fails the retirement guard", () => {
  const doc = [
    "- **Logistics**: Porter API (real-time bike courier quotes & dispatch).",
    "- **Payment Gateway**: Razorpay PG + Razorpay Route (automated royalty splits).",
    "- Earn loyalty points on every order.",
  ].join("\n");
  assert.equal(retiredCapabilityProblems("fixture.md", doc).length, 3);
  // "Router" is a package name, not the Razorpay Route rail.
  assert.deepEqual(retiredCapabilityProblems("fixture.md", "- Built with TanStack Router."), []);
});

/**
 * W5-R7-F11 / W6-R7-F5: the entrypoint docs used absolute
 * `file:///c:/Users/DELL/...` links (broken for every other operator and the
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
  return docs;
}

function docLinkProblems(doc, text, root) {
  const problems = [];
  if (/file:\/\/\//i.test(text)) problems.push(`${doc}: absolute file:/// link is back`);
  const targets = [...text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)].map((match) => match[1].trim());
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
    "- **Rules**: See [GEMINI.md](file:///c:/Users/DELL/Desktop/Burgonomics/GEMINI.md)",
    "- **Router**: See [CONTEXT.md](CONTEXT.md)",
    "- **Missing**: See [gone.md](gone/missing.md)",
  ].join("\n");
  const problems = docLinkProblems("AGENTS.md", doc, ROOT);
  assert.ok(problems.some((p) => /file:\/\/\//.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /does not exist: gone\/missing\.md/.test(p)), problems.join("\n"));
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
  const found = new Set();
  const addMarkdown = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) addMarkdown(full);
      else if (entry.name.endsWith(".md")) found.add(full);
    }
  };
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".md") && !LOCAL_ONLY_DOCS.has(entry.name)) {
      found.add(path.join(root, entry.name));
    }
  }
  for (const dir of ["_config", "references", "client-handover", "docs", "scripts"]) addMarkdown(path.join(root, dir));
  const functionsReadme = path.join(root, "functions", "README.md");
  if (existsSync(functionsReadme)) found.add(functionsReadme);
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
