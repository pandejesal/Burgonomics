"use strict";
/**
 * Static contract tests for the root GitHub Actions lanes (no YAML dependency).
 *
 *   node --test scripts/deploy-workflow-contracts.test.cjs
 *
 * Pins three round-7 findings that a YAML shape change could undo silently:
 *   - W5-R7-F7: every cross-repo checkout sets `persist-credentials: false`.
 *   - W5-R7-F8: the rules-drift compare step receives RULES_SYNC_TOKEN (the
 *     script reads it for private mirrors; docs/script agree on the name).
 *   - W5-R7-F9: the production lane's live-key / OTP / Petpooja gates apply
 *     only when functions are in scope, while the typed-target and service
 *     account gates stay unconditional (fail-closed for every scope).
 *   - W5-R2-F1/F3: the hosting lane verifies the LIVE sites after deploy and
 *     installs both app repos with --ignore-scripts.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOW_DIR = path.join(ROOT, ".github", "workflows");

const readWorkflow = (name) =>
  fs.readFileSync(path.join(WORKFLOW_DIR, name), "utf8").replace(/\r\n?/g, "\n");

/** Comment lines carry prose that looks like code; strip them for assertions. */
const stripComments = (text) =>
  text
    .split("\n")
    .filter((line) => line.trimStart()[0] !== "#")
    .join("\n");

const CODE = {
  androidRelease: stripComments(readWorkflow("android-release-aab.yml")),
  deployHosting: stripComments(readWorkflow("deploy-hosting.yml")),
  deployProduction: stripComments(readWorkflow("deploy-production.yml")),
  deployStaging: stripComments(readWorkflow("deploy-staging.yml")),
  functionsCi: stripComments(readWorkflow("functions-ci.yml")),
  harnessGate: stripComments(readWorkflow("customer-emulator-harness-gate.yml")),
  rootGuards: stripComments(readWorkflow("root-guards.yml")),
};

/** One YAML list item (a workflow step) per block, at 6-space indentation. */
function stepBlocks(text) {
  const blocks = [];
  let current = [];
  for (const line of text.split("\n")) {
    if (/^ {6}- /.test(line)) {
      if (current.length) blocks.push(current.join("\n"));
      current = [line];
    } else if (current.length) {
      current.push(line);
    }
  }
  if (current.length) blocks.push(current.join("\n"));
  return blocks;
}

test("deploy writers reject dotenv-deforming secret values (newline/CR, '#', quotes) before writing functions/.env", () => {
  for (const [name, writer] of [
    ["deploy-production.yml", stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets")],
    ["deploy-staging.yml", stepNamed(CODE.deployStaging, "Functions env gate + write functions/.env")],
  ]) {
    assert.ok(writer, `${name}: functions/.env writer missing`);
    // A newline/CR would inject assignments. A '#' silently TRUNCATES the
    // value (dotenv stops at the first '#'), and a quote is stripped, so the
    // deployed revision would receive a different secret than CI validated.
    assert.match(writer, /contains a newline, CR, '#' or a quote/, `${name}: dotenv-deforming refusal missing`);
    assert.match(writer, /case "\$\{!v:-\}" in/, `${name}: env value inspection loop missing`);
  }
});

test("the per-outlet Petpooja token MAP is deployable: quotes allowed only for valid JSON, injection still refused", () => {
  for (const [name, writer] of [
    ["deploy-production.yml", stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets")],
    ["deploy-staging.yml", stepNamed(CODE.deployStaging, "Functions env gate + write functions/.env")],
  ]) {
    assert.ok(writer, `${name}: functions/.env writer missing`);
    // The generic guard rejects quotes, but PETPOOJA_WEBHOOK_TOKENS is a JSON
    // map (quotes required). It gets its own branch that still refuses
    // newline/CR/# and requires a flat string->string object.
    assert.match(writer, /if \[ "\$v" = "PETPOOJA_WEBHOOK_TOKENS" \]; then/, `${name}: token-map branch missing`);
    assert.match(writer, /must be one line of JSON without '#/, `${name}: token-map line guard missing`);
    assert.match(writer, /PETPOOJA_TOKENS_JSON=/, `${name}: token-map JSON validation missing`);
  }
});

test("hosting lane prefers per-app mobile env/secrets and falls back to the shared names", () => {
  const yml = readWorkflow("deploy-hosting.yml");
  const customerAt = yml.indexOf("Build customer publish dir");
  const partnerAt = yml.indexOf("Build partner publish dir");
  assert.ok(customerAt !== -1 && partnerAt !== -1, "both build steps must exist");
  const customerBlock = yml.slice(customerAt, partnerAt);
  assert.match(
    customerBlock,
    /MOBILE_PRODUCTION_ENV:\s*\$\{\{\s*secrets\.MOBILE_PRODUCTION_ENV_CUSTOMER\s*\|\|\s*secrets\.MOBILE_PRODUCTION_ENV\s*\}\}/,
  );
  assert.match(
    customerBlock,
    /GOOGLE_SERVICES_JSON_BASE64:\s*\$\{\{\s*secrets\.GOOGLE_SERVICES_JSON_CUSTOMER\s*\|\|\s*secrets\.GOOGLE_SERVICES_JSON_BASE64\s*\}\}/,
  );
  const partnerBlock = yml.slice(partnerAt, yml.indexOf("Validate mobile hosting", partnerAt));
  assert.match(
    partnerBlock,
    /MOBILE_PRODUCTION_ENV:\s*\$\{\{\s*secrets\.MOBILE_PRODUCTION_ENV_PARTNER\s*\|\|\s*secrets\.MOBILE_PRODUCTION_ENV\s*\}\}/,
  );
  assert.match(
    partnerBlock,
    /GOOGLE_SERVICES_JSON_BASE64:\s*\$\{\{\s*secrets\.GOOGLE_SERVICES_JSON_PARTNER\s*\|\|\s*secrets\.GOOGLE_SERVICES_JSON_BASE64\s*\}\}/,
  );
});

test("hosting pre-build secret gate checks both customer and partner env and google-services secrets", () => {
  const gate = stepNamed(CODE.deployHosting, "Firebase service-account gate");
  assert.ok(gate, "deploy-hosting.yml: Firebase service-account gate missing");
  for (const [envVar, secretName] of [
    ["CUSTOMER_MOBILE_PRODUCTION_ENV", "MOBILE_PRODUCTION_ENV_CUSTOMER"],
    ["CUSTOMER_GOOGLE_SERVICES_JSON_BASE64", "GOOGLE_SERVICES_JSON_CUSTOMER"],
    ["PARTNER_MOBILE_PRODUCTION_ENV", "MOBILE_PRODUCTION_ENV_PARTNER"],
    ["PARTNER_GOOGLE_SERVICES_JSON_BASE64", "GOOGLE_SERVICES_JSON_PARTNER"],
  ]) {
    assert.match(
      gate,
      new RegExp(`${envVar}:\\s*\\$\\{\\{\\s*secrets\\.${secretName}\\s*\\|\\|\\s*secrets\\.`),
      `hosting gate must wire ${envVar} from ${secretName}`,
    );
    assert.match(
      gate,
      new RegExp(`if \\[ -z "\\$\\{${envVar}:-\\}" \\]; then`),
      `hosting gate must fail closed when ${envVar} is empty`,
    );
  }
});

test("hosting lane gates both published bundles on the boot budget before deploy", () => {
  const blocks = stepBlocks(CODE.deployHosting);
  const stepIndex = (fragment) =>
    blocks.findIndex((block) => block.includes(fragment));
  const customerBuild = stepIndex("Build customer publish dir");
  const customerBudget = stepIndex("- name: Release gate -- customer mobile boot budget");
  const partnerBuild = stepIndex("Build partner publish dir");
  const partnerBudget = stepIndex("- name: Release gate -- partner boot budget");
  const validate = stepIndex("Validate mobile hosting");
  const deploy = stepIndex("Deploy hosting only");

  assert.ok(customerBuild >= 0 && partnerBuild >= 0, "both app build steps must exist");
  assert.ok(customerBudget > customerBuild, "customer boot budget must run after its build");
  assert.ok(partnerBudget > partnerBuild, "partner boot budget must run after its build");
  assert.ok(validate > partnerBudget, "hosting validation must run after both budgets");
  assert.ok(deploy > validate, "deploy must run after validation");

  assert.match(blocks[customerBudget], /npm run test:budget:mobile:prod/);
  assert.match(blocks[customerBudget], /working-directory:\s*burgonomics-foundation-core/);
  assert.match(blocks[partnerBudget], /npm run check:budget/);
  assert.match(blocks[partnerBudget], /working-directory:\s*burgonomics-partner/);
});

function stepNamed(text, nameFragment) {
  return stepBlocks(text).find((block) => block.includes(`- name: ${nameFragment}`));
}

/** Checkout steps that name a foreign/other repository. */
function repositoryCheckouts(text) {
  return stepBlocks(text)
    .filter((block) => /uses:\s*actions\/checkout@/.test(block))
    .filter((block) => /^\s+repository:/m.test(block));
}

// --- W5-R7-F7 --------------------------------------------------------------

function missingPersistCredentials(workflowName, text) {
  return repositoryCheckouts(text)
    .filter((block) => !/persist-credentials:\s*false/.test(block))
    .map((block) => `${workflowName}: checkout of ${/repository:\s*(\S+)/.exec(block)?.[1] ?? "?"} persists credentials`);
}

test("every cross-repo checkout sets persist-credentials: false", () => {
  const workflows = fs.readdirSync(WORKFLOW_DIR).filter((name) => name.endsWith(".yml"));
  const problems = workflows.flatMap((name) => missingPersistCredentials(name, stripComments(readWorkflow(name))));
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(repositoryCheckouts(CODE.harnessGate).length >= 1, "the harness gate should have a repository checkout");
});

test("REGRESSION: a repository checkout without persist-credentials: false is rejected", () => {
  const fixture = [
    "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
    "        with:",
    "          repository: pandejesal/Burgonomics-App",
    "          path: burgonomics-foundation-core",
  ].join("\n");
  assert.equal(missingPersistCredentials("fixture.yml", fixture).length, 1);
  assert.deepEqual(
    missingPersistCredentials(
      "fixture.yml",
      `${fixture}\n          persist-credentials: false`,
    ),
    [],
  );
});

/**
 * W21-R4-01 + W23-R4-01: `partner-repo-guards.test.mjs`'s cross-repo checks
 * (BOTH hosting-CSP tests, and the SERVER .env-key cross-check against
 * functions/src) skip unless ../firebase.json / ../functions exist, and the
 * partner repo's CI checks out only the partner repo. Root CI already checks
 * both repos out, so it must run all three there; the pattern must name every
 * cross-repo test, not just the first one.
 */
const CROSS_REPO_PARTNER_GUARD_NAMES = [
  "hosting CSP",
  "meta-only CSP",
  "SERVER keys name real backend settings",
];

const PARTNER_GUARD_FILE = path.join(ROOT, "burgonomics-partner", "scripts", "partner-repo-guards.test.mjs");

/**
 * Titles declared by the partner guard file's top-level `test('...')` calls,
 * including the multiline `test(\n  '...'` shape. `node --test` filters these
 * titles with the workflow's `--test-name-pattern` regex, so a renamed title
 * silently runs fewer tests (or none) while the workflow string still looks
 * complete.
 */
function partnerGuardTestTitles(text) {
  return [...text.matchAll(/^\s*test\(\s*(?:\r?\n\s*)?(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/gm)].map(
    (match) => match[2],
  );
}

/** Names from CROSS_REPO_PARTNER_GUARD_NAMES that no partner test title matches. */
function unmatchedCrossRepoGuardNames(titles) {
  // Each name is one alternation arm of the workflow pattern, so test it on its
  // own: a title matching a different arm must not mask a renamed one.
  return CROSS_REPO_PARTNER_GUARD_NAMES.filter((name) => {
    let matcher;
    try {
      matcher = new RegExp(name);
    } catch {
      return true;
    }
    return !titles.some((title) => matcher.test(title));
  });
}

test("root guard suites run the partner↔root hosting CSP + SERVER env guards in the monorepo checkout", () => {
  const step = stepNamed(CODE.rootGuards, "Partner↔root hosting CSP");
  assert.ok(step, "root-guards.yml must run the partner cross-repo guards");
  const command =
    /node --test --test-name-pattern "[^"]+" burgonomics-partner\/scripts\/partner-repo-guards\.test\.mjs/.exec(
      step,
    )?.[0] ?? "";
  assert.match(
    command,
    /^node --test --test-name-pattern "[^"]+" burgonomics-partner\/scripts\/partner-repo-guards\.test\.mjs$/,
    "the step must run the partner guard file with a name pattern",
  );
  // node:test exits 0 when a name pattern matches nothing; the workflow must
  // assert the named guards actually ran.
  assert.match(
    step,
    /printf '%s\\n' "\$output" \| grep -q/,
    "the step must grep the captured output for the expected guard names",
  );
  assert.ok(
    (step.match(/grep -q /g) ?? []).length >= CROSS_REPO_PARTNER_GUARD_NAMES.length,
    "the step must assert every cross-repo partner guard actually ran",
  );
  const pattern = /--test-name-pattern "([^"]+)"/.exec(command)?.[1] ?? "";
  for (const name of CROSS_REPO_PARTNER_GUARD_NAMES) {
    assert.ok(pattern.includes(name), `the name pattern must run the "${name}" guard, not just the first: ${pattern}`);
  }
  assert.ok(pattern.split("|").length >= CROSS_REPO_PARTNER_GUARD_NAMES.length, `expected an alternation: ${pattern}`);
  // W24-R4-F01: the pattern is only a string until it is matched against the
  // partner file's real test titles. When the partner checkout is present, every
  // entry must match at least one title (and exactly the three cross-repo tests),
  // so a rename cannot silently reduce the lane to zero tests while this test
  // still checks the workflow string. A standalone root clone has no partner
  // checkout: the workflow-side checks above still apply.
  if (fs.existsSync(PARTNER_GUARD_FILE)) {
    const titles = partnerGuardTestTitles(fs.readFileSync(PARTNER_GUARD_FILE, "utf8"));
    assert.ok(
      titles.length >= CROSS_REPO_PARTNER_GUARD_NAMES.length,
      `expected the partner guard test titles, found ${titles.length}`,
    );
    const unmatched = unmatchedCrossRepoGuardNames(titles);
    assert.deepEqual(unmatched, [], `the workflow pattern matches no partner test title for: ${unmatched.join(", ")}`);
    const matched = titles.filter((title) => new RegExp(pattern).test(title));
    assert.equal(
      matched.length,
      CROSS_REPO_PARTNER_GUARD_NAMES.length,
      `the workflow pattern must match exactly the ${CROSS_REPO_PARTNER_GUARD_NAMES.length} cross-repo guards; matched: ${matched.join(" | ")}`,
    );
  }
  // REGRESSION: the old first-test-only pattern would leave the meta-only CSP
  // (and the SERVER .env cross-check) unrun.
  assert.ok(!"root partner hosting CSP".includes("meta-only CSP"));
  assert.ok(
    repositoryCheckouts(CODE.rootGuards).some(
      (block) =>
        /repository:\s*pandejesal\/Burgonomics-Partner/.test(block) &&
        /path:\s*burgonomics-partner/.test(block),
    ),
    "the partner checkout must stay in the job that runs the cross-repo guard",
  );
});

test("REGRESSION: a renamed partner guard title leaves its workflow pattern entry matching nothing", () => {
  const titles = [
    "the root partner hosting CSP header allows every reCAPTCHA origin the partner meta sponsors",
    "the reviewed meta-only CSP difference is exactly the pinned set",
    "partner .env.example SERVER keys name real backend settings",
  ];
  const pattern = CROSS_REPO_PARTNER_GUARD_NAMES.join("|");
  assert.deepEqual(unmatchedCrossRepoGuardNames(titles), []);
  const renamed = titles.map((title) => title.replace("meta-only CSP", "meta CSP"));
  assert.deepEqual(
    unmatchedCrossRepoGuardNames(renamed),
    ["meta-only CSP"],
    "renaming the meta-only CSP test must be detected, not silently unrun",
  );
});

// --- W5-R7-F8 --------------------------------------------------------------

test("the rules-drift compare step receives RULES_SYNC_TOKEN", () => {
  const block = stepNamed(CODE.functionsCi, "Compare firestore.rules across the three repositories");
  assert.ok(block, "drift compare step missing");
  assert.match(block, /run:\s*node scripts\/firestore-rules-drift\.mjs/);
  assert.match(block, /RULES_REF:\s*\$\{\{\s*vars\.FIRESTORE_RULES_REF\s*\}\}/);
  assert.match(block, /RULES_SYNC_TOKEN:\s*\$\{\{\s*secrets\.RULES_SYNC_TOKEN\s*\}\}/);
});

// --- W5-R7-F9 --------------------------------------------------------------

const FUNCTIONS_SCOPE =
  /inputs\.deploy_scope\s*==\s*'functions'\s*\|\|\s*inputs\.deploy_scope\s*==\s*'both'/;

test("the live-key gate is functions-scoped but still blocks every functions deploy", () => {
  const block = stepNamed(CODE.deployProduction, "Live-key gate");
  assert.ok(block, "live-key gate missing");
  assert.match(block, /node scripts\/release\/check-live-keys\.mjs/, "live-key gate must still run the checker");
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(block)?.[1] ?? "";
  assert.match(condition, /!inputs\.petpooja_only/, "live-key gate must keep the Petpooja-only exemption");
  assert.match(condition, FUNCTIONS_SCOPE, "live-key gate must run only for functions/both scopes");
});

test("the OTP/Petpooja .env writer is functions-scoped and guarded separately", () => {
  const writer = stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets");
  assert.ok(writer, "env writer missing");
  assert.match(writer, /OTP_HMAC_SECRET/, "OTP gate must still live in the writer");
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(writer)?.[1] ?? "";
  assert.match(condition, FUNCTIONS_SCOPE, "env writer must run only for functions/both scopes");

  const scopeGuard = stepNamed(CODE.deployProduction, "Petpooja-only profile requires a functions deploy");
  assert.ok(scopeGuard, "petpooja_only scope guard missing");
  assert.match(scopeGuard, /if:\s*\$\{\{\s*inputs\.petpooja_only\s*\}\}/);
  assert.ok(
    CODE.deployProduction.indexOf(scopeGuard) < CODE.deployProduction.indexOf(writer),
    "the petpooja_only scope guard must run before the env writer",
  );
});

test("typed-target and service-account gates stay unconditional for every scope", () => {
  const target = stepNamed(CODE.deployProduction, "Assert typed target is burgonomics-prod");
  assert.ok(target, "typed-target gate missing");
  assert.doesNotMatch(target, /\n\s+if:/, "typed-target assertion must run for every deploy_scope");
  assert.match(target, /assert-project\.mjs "\$expected"/);

  const sa = stepNamed(CODE.deployProduction, "Firebase service-account gate");
  assert.ok(sa, "service-account gate missing");
  assert.doesNotMatch(sa, /\n\s+if:/, "service-account gate must run for every deploy_scope");

  const preflight = stepNamed(CODE.deployProduction, "Firestore composite-index preflight");
  assert.ok(preflight, "index preflight missing");
  assert.match(
    preflight,
    /if:\s*\$\{\{\s*inputs\.deploy_scope\s*==\s*'functions'\s*\|\|\s*inputs\.deploy_scope\s*==\s*'both'\s*\}\}/,
    "index preflight must stay functions-scoped",
  );
});

test("a firestore-scope deploy proves the composite shapes AFTER the manifest ships", () => {
  // `--only firestore` deploys rules AND indexes, but the preflight above runs
  // only for functions/both. A firestore-only dispatch therefore changed the
  // index set with no shape check at all - a removed/misdeclared composite only
  // surfaced as a FAILED_PRECONDITION in production later.
  const post = stepNamed(CODE.deployProduction, "Post-deploy composite-index check (firestore/both scope)");
  assert.ok(post, "post-deploy index check missing");
  assert.match(
    post,
    /if:\s*\$\{\{\s*inputs\.deploy_scope\s*==\s*'firestore'\s*\|\|\s*inputs\.deploy_scope\s*==\s*'both'\s*\}\}/,
    "the post-deploy index check must cover firestore and both scopes",
  );
  assert.match(post, /verify-firestore-indexes\.mjs --project burgonomics-prod/, "the check must run the real preflight");
  assert.match(post, /for attempt in 1 2 3 4 5 6 7 8 9 10; do/, "a freshly built index needs a bounded retry loop");
  assert.match(post, /sleep 60/, "the retry loop must wait between attempts");
  // Exit 2 = the probe could not RUN (credentials/permissions/network). It
  // must fail immediately with that diagnosis instead of a 10-minute wait
  // that ends with "indexes are not READY".
  assert.match(post, /code=\$\?/, "the post-deploy check must capture the exit code");
  assert.match(post, /if \[ "\$code" -eq 2 \]/, "exit 2 must be separated from a missing index");
  assert.match(post, /could not run \(exit 2/, "exit 2 must say the probe could not run");
});

test("the firestore-only deploy path never needs a Razorpay key", () => {
  const deploy = stepNamed(CODE.deployProduction, "Deploy (explicit production project + config)");
  assert.ok(deploy, "deploy step missing");
  const firestoreCase = deploy
    .split("\n")
    .filter((line) => /^\s+firestore\)/.test(line))
    .join("\n");
  assert.match(firestoreCase, /firebase deploy --config firebase\.json --project burgonomics-prod --only firestore/);
  assert.doesNotMatch(firestoreCase, /RAZORPAY/i, "the rules-only case must not require a Razorpay key");
  assert.doesNotMatch(firestoreCase, /OTP_HMAC/i, "the rules-only case must not require OTP_HMAC_SECRET");
});

/**
 * W9-R7-F7: both deploy lanes ended with an unconditional `curl /api/health`.
 * A `firestore`- or `storage`-only run therefore probed a functions endpoint it
 * never touched: the step could go red (false red, no evidence about the rules)
 * or green (a green that proves nothing about the ruleset). The probe is
 * functions-scoped, and the rules scopes record their own deploy evidence.
 */
const RULES_SCOPE_ONLY =
  /inputs\.deploy_scope\s*!=\s*'functions'\s*&&\s*inputs\.deploy_scope\s*!=\s*'both'/;

test("manual deploy lanes prove storage.rules in the emulator for storage/both scopes", () => {
  for (const [name, text] of DEPLOY_LANES) {
    assert.deepEqual(storageEmulatorGateProblems(name, text), [], storageEmulatorGateProblems(name, text).join("\n"));
  }
});

test("REGRESSION: a manual storage deploy without the storage emulator gate is rejected", () => {
  const stale = [
    "  test:",
    "    steps:",
    "      - name: Checkout",
    "        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
    "      - name: Targeted env + workflow contract tests",
    "        run: npx vitest run",
    "  deploy-production:",
    "    needs: test",
  ].join("\n");
  const problems = storageEmulatorGateProblems("fixture.yml", stale);
  assert.ok(problems.some((p) => /Set up JDK 21/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /Storage rules suite/.test(p)), problems.join("\n"));
});

function storageEmulatorGateProblems(name, text) {
  const problems = [];
  let jobStart = text.indexOf("\n  test:\n");
  if (jobStart >= 0) jobStart += 1;
  else if (text.startsWith("  test:\n")) jobStart = 0;
  const jobEnd = text.indexOf("\n  deploy-", jobStart);
  if (jobStart < 0 || jobEnd < 0) return [`${name}: credential-free test job not found`];
  const testJob = text.slice(jobStart, jobEnd);
  const scopeCondition =
    /if:\s*\$\{\{\s*inputs\.deploy_scope == 'storage' \|\| inputs\.deploy_scope == 'both'\s*\}\}/;
  const jdk = stepNamed(testJob, "Set up JDK 21 (storage rules emulator)");
  const cli = stepNamed(testJob, "Install Firebase CLI (storage rules emulator, pinned)");
  const suite = stepNamed(testJob, "Storage rules suite (emulator)");
  if (!jdk) problems.push(`${name}: missing Set up JDK 21 (storage rules emulator) step`);
  else {
    if (!/uses:\s*actions\/setup-java@cf277c60eb25467037889841efdb72551f06f6c3 # v4/.test(jdk)) {
      problems.push(`${name}: JDK step must pin actions/setup-java to the reviewed v4 SHA`);
    }
    if (!/distribution:\s*temurin/.test(jdk) || !/java-version:\s*"21"/.test(jdk)) {
      problems.push(`${name}: JDK step must select Temurin 21`);
    }
    if (!scopeCondition.test(jdk)) problems.push(`${name}: JDK step must run only for storage/both scopes`);
  }
  if (!cli) problems.push(`${name}: missing pinned Firebase CLI step for the storage emulator`);
  else {
    if (!/run:\s*npm install --global firebase-tools@15\.34\.2 --ignore-scripts/.test(cli)) {
      problems.push(`${name}: CLI step must install pinned firebase-tools with --ignore-scripts`);
    }
    if (!scopeCondition.test(cli)) problems.push(`${name}: CLI step must run only for storage/both scopes`);
  }
  if (!suite) problems.push(`${name}: missing Storage rules suite (emulator) step`);
  else {
    if (!/run:\s*npm run test:storage-rules/.test(suite)) {
      problems.push(`${name}: suite step must run npm run test:storage-rules`);
    }
    if (!/working-directory:\s*functions/.test(suite)) {
      problems.push(`${name}: suite step must run from functions/`);
    }
    if (!scopeCondition.test(suite)) problems.push(`${name}: suite step must run only for storage/both scopes`);
    if (/continue-on-error\s*:\s*true/.test(suite)) {
      problems.push(`${name}: storage rules emulator proof cannot be continue-on-error`);
    }
    const deps = stepNamed(testJob, "Install functions dependencies");
    if (!deps) problems.push(`${name}: missing Install functions dependencies step before storage suite`);
    else {
      const depsAt = testJob.indexOf(deps);
      const jdkAt = jdk ? testJob.indexOf(jdk) : -1;
      const cliAt = cli ? testJob.indexOf(cli) : -1;
      const suiteAt = testJob.indexOf(suite);
      if (!(depsAt < suiteAt)) problems.push(`${name}: functions deps must install before the storage suite`);
      if (!(jdkAt >= 0 && jdkAt < suiteAt)) problems.push(`${name}: JDK 21 setup must precede the storage suite`);
      if (!(cliAt >= 0 && cliAt < suiteAt)) problems.push(`${name}: CLI install must precede the storage suite`);
    }
  }
  if (!/needs:\s*test/.test(text)) problems.push(`${name}: deploy job must need the test job`);
  return problems;
}

test("functions dependency installs never run lifecycle scripts", () => {
  for (const [name, text] of [
    ["functions-ci.yml", CODE.functionsCi],
    ["deploy-production.yml", CODE.deployProduction],
    ["deploy-staging.yml", CODE.deployStaging],
  ]) {
    const installs = text.split("\n").filter((line) => /\bnpm\s+ci\b/.test(line));
    assert.ok(installs.length > 0, `${name}: expected at least one npm ci step`);
    for (const line of installs) {
      assert.match(line, /--ignore-scripts/, `${name}: npm ci without --ignore-scripts: ${line.trim()}`);
    }
  }
});

test("the post-deploy health probe runs only for functions/both scopes", () => {
  for (const [name, text, host] of [
    ["deploy-production.yml", CODE.deployProduction, "asia-south1-burgonomics-prod.cloudfunctions.net"],
    ["deploy-staging.yml", CODE.deployStaging, "asia-south1-burgonomics-7faa8.cloudfunctions.net"],
  ]) {
    const probe = stepBlocks(text).find(
      (block) => /- name: Post-deploy health check/.test(block) && block.includes(host),
    );
    assert.ok(probe, `${name}: health probe step missing`);
    const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(probe)?.[1] ?? "";
    assert.match(condition, FUNCTIONS_SCOPE, `${name}: the health probe must be functions/both-scoped`);

    const note = stepBlocks(text).find((block) =>
      /- name: Record rules-scope verification note/.test(block),
    );
    assert.ok(note, `${name}: the rules-scope evidence step is missing`);
    assert.match(
      /if:\s*(\$\{\{[^\n]+\}\})/.exec(note)?.[1] ?? "",
      RULES_SCOPE_ONLY,
      `${name}: the rules-scope note must run only when functions are out of scope`,
    );
    assert.doesNotMatch(note, /curl\s+-/, `${name}: a rules-scope step must not probe HTTP`);
    assert.match(note, /GITHUB_STEP_SUMMARY/, `${name}: the rules-scope evidence must be recorded`);
    assert.ok(
      text.indexOf(note) > text.indexOf(probe ?? ""),
      `${name}: the rules-scope note must follow the deploy`,
    );
  }
});

test("production full functions deploys verify the store surface beyond /health", () => {
  const probe = stepNamed(CODE.deployProduction, "Post-deploy store surface check");
  assert.ok(probe, "store-surface probe step missing");
  assert.match(probe, /production-rollout\.mjs --verify-store-surface/);
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(probe)?.[1] ?? "";
  assert.match(condition, /!inputs\.petpooja_only/);
  assert.match(condition, FUNCTIONS_SCOPE);
  assert.doesNotMatch(probe, /petpooja_only\s*==\s*true/);
});

test("REGRESSION: an unconditional post-deploy health probe is rejected", () => {
  const fixture = [
    "      - name: Post-deploy health check",
    "        run: |",
    "          curl -fsS https://asia-south1-burgonomics-prod.cloudfunctions.net/api/health",
  ].join("\n");
  const block = stepBlocks(fixture)[0];
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(block)?.[1] ?? "";
  assert.doesNotMatch(condition, FUNCTIONS_SCOPE, "fixture must model the pre-fix unconditional probe");
});

test("REGRESSION: an unconditional live-key gate would be rejected", () => {
  const fixture = [
    "      - name: Live-key gate (RZP_LIVE / RAZORPAY_* must be live, never mock)",
    "        if: ${{ !inputs.petpooja_only }}",
    "        run: node scripts/release/check-live-keys.mjs",
  ].join("\n");
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(fixture)?.[1] ?? "";
  assert.doesNotMatch(condition, FUNCTIONS_SCOPE, "fixture must model the pre-fix unconditional gate");
});

/**
 * W6-R7-F11: staging's functions/.env writer was unconditional, so a
 * firestore-only or storage-only rules deploy demanded OTP_HMAC_SECRET and a
 * complete Petpooja configuration it would never read. It must be
 * functions-scoped exactly like production, while the petpooja_only scope
 * guard stays a separate, always-reachable step (a rules-only
 * petpooja_only dispatch must be refused, not silently skipped).
 */
test("the staging .env writer is functions-scoped with an always-reachable petpooja guard", () => {
  const writer = stepNamed(CODE.deployStaging, "Functions env gate + write functions/.env");
  assert.ok(writer, "staging env writer missing");
  assert.match(writer, /OTP_HMAC_SECRET/, "the staging OTP gate must stay in the writer");
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(writer)?.[1] ?? "";
  assert.match(condition, FUNCTIONS_SCOPE, "staging env writer must run only for functions/both scopes");

  const scopeGuard = stepNamed(CODE.deployStaging, "Petpooja-only profile requires a functions deploy");
  assert.ok(scopeGuard, "staging petpooja_only scope guard missing");
  assert.match(scopeGuard, /if:\s*\$\{\{\s*inputs\.petpooja_only\s*\}\}/);
  assert.doesNotMatch(scopeGuard, FUNCTIONS_SCOPE, "the scope guard must never be functions-gated itself");
  assert.ok(
    CODE.deployStaging.indexOf(scopeGuard) < CODE.deployStaging.indexOf(writer),
    "the petpooja_only scope guard must run before the staging env writer",
  );

  // Typed-target and service-account gates stay unconditional for every scope.
  for (const name of ["Assert typed target is burgonomics-7faa8", "Firebase service-account gate"]) {
    const block = stepNamed(CODE.deployStaging, name);
    assert.ok(block, `staging gate missing: ${name}`);
    assert.doesNotMatch(block, /\n\s+if:/, `${name} must run for every deploy_scope`);
  }

  // The rules-only deploy path must not touch Razorpay/OTP/Petpooja env at all.
  const deploy = stepNamed(CODE.deployStaging, "Deploy (hardcoded staging project + staging config");
  assert.ok(deploy, "staging deploy step missing");
  const firestoreCase = deploy
    .split("\n")
    .filter((line) => /^\s+firestore\)/.test(line))
    .join("\n");
  assert.match(firestoreCase, /firebase deploy --config firebase\.staging\.json --project burgonomics-7faa8 --only firestore/);
  assert.doesNotMatch(firestoreCase, /RAZORPAY|OTP_HMAC|PETPOOJA_/i);
});

test("REGRESSION: an unconditional staging .env writer is rejected", () => {
  const fixture = [
    "      - name: Functions env gate + write functions/.env",
    "        run: |",
    "          printf 'OTP_HMAC_SECRET=%s\\n' \"$OTP_HMAC_SECRET\" > functions/.env",
  ].join("\n");
  const block = fixture;
  const condition = /if:\s*(\$\{\{[^\n]+\}\})/.exec(block)?.[1] ?? "";
  assert.doesNotMatch(condition, FUNCTIONS_SCOPE, "fixture must model the pre-fix unconditional staging writer");
});

// --- W10-R7-F9: typed target confirmation is never interpolated -------------

/**
 * W10-R7-F9: `confirm_project` is free text from `workflow_dispatch`, and all
 * three deploy lanes pasted it straight into the shell:
 *
 *     run: node scripts/release/assert-project.mjs burgonomics-prod "${{ inputs.confirm_project }}"
 *
 * A crafted value can close the quote and append commands on an
 * approval-gated, secret-bearing runner. The fixed shape passes the input
 * through an env var, compares it to the lane's allowlisted id, and fails
 * closed on blank/anything else before the checker sees it — nothing from the
 * expression is ever interpolated into the script body.
 */
const CONFIRM_LANES = [
  ["deploy-hosting.yml", CODE.deployHosting, "burgonomics-prod", "Assert typed target is burgonomics-prod"],
  ["deploy-production.yml", CODE.deployProduction, "burgonomics-prod", "Assert typed target is burgonomics-prod"],
  [
    "deploy-staging.yml",
    CODE.deployStaging,
    "burgonomics-7faa8",
    "Assert typed target is burgonomics-7faa8 (staging, never burgonomics-prod)",
  ],
];

/** Every `run:` scalar body in a workflow (block scalars and one-liners). */
function runBodies(text) {
  const bodies = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(\s*)run:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const indent = match[1].length;
    const inline = match[2].trim();
    // W25-R4-F04: YAML block scalar indicators are `|`/`>` with an optional
    // chomping indicator (`+`/`-`) and explicit indentation digit, in either
    // order, plus an optional trailing comment. The old exact-match on "|"/">"
    // treated `run: >-` (used by the deploy lanes) as a one-liner, so its body
    // was never scanned.
    const blockScalar = /^[|>](?:[+-]\d?|\d[+-]?)?(?:\s+#.*)?$/.test(inline);
    if (inline !== "" && !blockScalar) {
      bodies.push({ line: i + 1, text: match[2] });
      continue;
    }
    let body = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() !== "" && line.search(/\S/) <= indent) break;
      body.push(line);
    }
    bodies.push({ line: i + 1, text: body.join("\n") });
  }
  return bodies;
}

function confirmGateProblems(name, stepBlock, expectedId, workflowText) {
  const problems = [];
  if (!stepBlock) return [`${name}: typed-target confirmation step missing`];
  if (!/CONFIRM_PROJECT:\s*\$\{\{\s*inputs\.confirm_project\s*\}\}/.test(stepBlock)) {
    problems.push(`${name}: confirm_project must be passed through an env var`);
  }
  const runBody = stepBlock.slice(stepBlock.indexOf("run:"));
  if (/\$\{\{\s*inputs\.confirm_project\s*\}\}/.test(runBody)) {
    problems.push(`${name}: confirm_project is interpolated into the run script`);
  }
  if (!new RegExp(`expected="${expectedId}"`).test(stepBlock)) {
    problems.push(`${name}: the gate does not pin the allowlisted target ${expectedId}`);
  }
  if (!/"\$expected"\)\s*;;/.test(stepBlock)) {
    problems.push(`${name}: no exact-match allowlist arm ("$expected")`);
  }
  const emptyArm = /""\)\s*echo\s+"::error::confirm_project is empty[^\n]*exit 1/.test(stepBlock);
  const otherArm = /\*\)\s*echo\s+"::error::confirm_project is not the allowlisted[^\n]*exit 1/.test(stepBlock);
  if (!emptyArm) problems.push(`${name}: a blank confirm_project must fail closed`);
  if (!otherArm) problems.push(`${name}: any non-allowlisted confirm_project must fail closed`);
  if (!/assert-project\.mjs "\$expected" "\$CONFIRM_PROJECT"/.test(stepBlock)) {
    problems.push(`${name}: the typed value must reach assert-project.mjs as an argument, after the allowlist`);
  }
  if (workflowText && /\$\{\{\s*inputs\.confirm_project\s*\}\}/.test(
    runBodies(workflowText)
      .map((body) => body.text)
      .join("\n"),
  )) {
    problems.push(`${name}: confirm_project still appears inside a run script`);
  }
  return problems;
}

test("every deploy lane validates the typed project through env + allowlist, never interpolation", () => {
  const problems = CONFIRM_LANES.flatMap(([name, text, expected, stepName]) =>
    confirmGateProblems(name, stepNamed(text, stepName), expected, text),
  );
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the old interpolated confirm_project shape is rejected", () => {
  const stale = [
    "      - name: Assert typed target is burgonomics-prod",
    '        run: node scripts/release/assert-project.mjs burgonomics-prod "${{ inputs.confirm_project }}"',
  ].join("\n");
  const problems = confirmGateProblems("deploy-production.yml", stale, "burgonomics-prod", stale);
  assert.ok(problems.some((p) => /passed through an env var/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /interpolated into the run script/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /blank confirm_project must fail closed/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /non-allowlisted confirm_project must fail closed/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /appears inside a run script/.test(p)), problems.join("\n"));

  // A gate that trusts the input without an allowlist is rejected too.
  const noAllowlist = [
    "      - name: Assert typed target is burgonomics-prod",
    "        env:",
    "          CONFIRM_PROJECT: ${{ inputs.confirm_project }}",
    "        run: |",
    "          node scripts/release/assert-project.mjs burgonomics-prod \"$CONFIRM_PROJECT\"",
  ].join("\n");
  const noAllowlistProblems = confirmGateProblems("deploy-production.yml", noAllowlist, "burgonomics-prod", noAllowlist);
  assert.ok(noAllowlistProblems.some((p) => /does not pin the allowlisted target/.test(p)), noAllowlistProblems.join("\n"));
});

test("REGRESSION: a run block with a chomping indicator is scanned as a script body", () => {
  const workflow = [
    "      - name: Gate",
    "        run: |-",
    '          echo "${{ inputs.confirm_project }}"',
    "      - name: Folded with comment",
    "        run: >- # folded block",
    "          echo done",
    "      - name: One-liner",
    "        run: echo plain",
  ].join("\n");
  const bodies = runBodies(workflow);
  assert.equal(bodies.length, 3, JSON.stringify(bodies));
  assert.match(bodies[0].text, /\$\{\{\s*inputs\.confirm_project\s*\}\}/);
  assert.match(bodies[1].text, /echo done/);
  assert.equal(bodies[2].text, "echo plain");
});

test("REGRESSION: a run block with an explicit indentation indicator (|2-) is scanned too", () => {
  // W26-R4 P3: the block-scalar regex only accepted the `|-2` order, so `|2-`
  // (indent digit first, then chomping) was treated as a one-liner and its body
  // was never scanned for interpolated inputs.
  const workflow = [
    "      - name: Gate",
    "        run: |2-",
    '          echo "${{ inputs.confirm_project }}"',
    "      - name: Folded with explicit indent and comment",
    "        run: >2- # either order is valid YAML",
    "          echo done",
  ].join("\n");
  const bodies = runBodies(workflow);
  assert.equal(bodies.length, 2, JSON.stringify(bodies));
  assert.match(bodies[0].text, /\$\{\{\s*inputs\.confirm_project\s*\}\}/);
  assert.match(bodies[1].text, /echo done/);
});

// --- W5-R2-F1 / F3 ---------------------------------------------------------

test("the hosting lane verifies the live sites after deploy", () => {
  const deployAt = CODE.deployHosting.indexOf(
    "firebase deploy --config firebase.json --project burgonomics-prod --only hosting",
  );
  const verifyAt = CODE.deployHosting.indexOf("node scripts/verify-live-hosting.mjs");
  assert.ok(deployAt !== -1, "hosting deploy command missing");
  assert.ok(verifyAt !== -1, "post-deploy live verification step missing");
  assert.ok(verifyAt > deployAt, "live verification must run AFTER the deploy");
  const block = stepNamed(CODE.deployHosting, "Verify live customer + partner hosting");
  assert.ok(block, "verification step must be named so it is reviewable");
  assert.match(block, /run:\s*node scripts\/verify-live-hosting\.mjs/);
});

test("the hosting lane never installs app dependencies without --ignore-scripts", () => {
  const installs = CODE.deployHosting
    .split("\n")
    .filter((line) => /\bnpm\s+(?:ci|install)\b/.test(line))
    // A pinned global CLI install is not a project install and is exempt.
    .filter((line) => !/--global\b|(?:^|\s)-g(?:\s|$)/.test(line));
  assert.ok(installs.length >= 2, "expected both app-repo installs");
  for (const line of installs) {
    assert.match(line, /--ignore-scripts/, `install on the secret-bearing runner lacks --ignore-scripts: ${line.trim()}`);
  }
});

// --- W8-R7-F10 -------------------------------------------------------------

test("functions CI listens only to the real branch, never the retired ui-sweep", () => {
  const pushBlock = /^on:\n(?:[\s\S]*?)^\s{2}push:\n((?:\s{4,}.*\n)+)/m.exec(CODE.functionsCi)?.[1] ?? "";
  assert.ok(pushBlock, "functions-ci.yml must declare an on.push block");
  const branches = [...pushBlock.matchAll(/^\s*-\s*([A-Za-z0-9._/-]+)\s*$/gm)].map((match) => match[1]);
  assert.deepEqual(branches, ["main"], `push branches must be exactly [main]: ${branches.join(", ")}`);
  assert.ok(!/ui-sweep/.test(pushBlock), "the dead ui-sweep branch must not return");
});

test("REGRESSION: a ui-sweep push filter is rejected", () => {
  const stale = ["on:", "  push:", "    branches:", "      - main", "      - ui-sweep", ""].join("\n");
  const pushBlock = /^on:\n(?:[\s\S]*?)^\s{2}push:\n((?:\s{4,}.*\n)+)/m.exec(stale)?.[1] ?? "";
  const branches = [...pushBlock.matchAll(/^\s*-\s*([A-Za-z0-9._/-]+)\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(branches, ["main", "ui-sweep"]);
});

// --- R4-2: the operator docs state the real partner release-build rule ------

/**
 * `burgonomics-partner/scripts/release-config.ts` requires the production
 * project id (exactly `burgonomics-prod`, no override, staging refused),
 * requires `VITE_API_BASE` on the exact production Cloud Functions host, and
 * treats `VITE_FUNCTIONS_API_URL`/`VITE_PETPOOJA_PROXY_URL` as optional-but-
 * pinned. The runbook and launch-inputs docs still described the old
 * either/or rule (`VITE_FIREBASE_PROJECT_ID` OR `VITE_FUNCTIONS_API_URL`, and
 * `VITE_API_BASE` only "if set"), which reads as permission to build without
 * the API base the app cannot boot without.
 */
const PARTNER_BUILD_RULE_DOCS = ["PRODUCTION_RUNBOOK.md", "PRODUCTION_LAUNCH_INPUTS.md"];
const PARTNER_BUILD_RULE_STALE = [
  [/VITE_FIREBASE_PROJECT_ID`?[^.]{0,60}\bor\b[^.]{0,60}VITE_FUNCTIONS_API_URL/i, "project id presented as an either/or with the functions URL"],
  [/VITE_API_BASE`?\s+if set/i, "VITE_API_BASE presented as optional"],
];

function partnerBuildRuleProblems(name, text) {
  const flat = text.replace(/\s+/g, " ");
  const problems = [];
  for (const [pattern, label] of PARTNER_BUILD_RULE_STALE) {
    if (pattern.test(flat)) problems.push(`${name}: stale partner build rule (${label})`);
  }
  if (!/VITE_FIREBASE_PROJECT_ID/.test(flat) || !/burgonomics-prod/.test(flat)) {
    problems.push(`${name}: the partner build rule must pin VITE_FIREBASE_PROJECT_ID to burgonomics-prod`);
  }
  if (!/asia-south1-burgonomics-prod\.cloudfunctions\.net/.test(flat)) {
    problems.push(`${name}: the partner build rule must name the production Cloud Functions host`);
  }
  if (!/VITE_API_BASE`?\s+is required/i.test(flat)) {
    problems.push(`${name}: the partner build rule must state VITE_API_BASE is required`);
  }
  if (!/VITE_FUNCTIONS_API_URL`?[^.]{0,80}(?:optional|when set)/i.test(flat)) {
    problems.push(`${name}: the partner build rule must state VITE_FUNCTIONS_API_URL is optional but pinned when set`);
  }
  return problems;
}

test("operator docs state the real partner release-build rule, never the either/or form", () => {
  for (const doc of PARTNER_BUILD_RULE_DOCS) {
    const text = fs.readFileSync(path.join(ROOT, doc), "utf8");
    assert.deepEqual(partnerBuildRuleProblems(doc, text), [], partnerBuildRuleProblems(doc, text).join("\n"));
  }
});

test("REGRESSION: the old either/or partner build rule fails the doc guard", () => {
  const stale =
    "A production-mode `npm run build` requires a real `VITE_FIREBASE_PROJECT_ID` " +
    "or a real HTTPS `VITE_FUNCTIONS_API_URL` (and a real `VITE_API_BASE` if set).";
  const problems = partnerBuildRuleProblems("fixture.md", stale);
  assert.ok(problems.some((p) => /either\/or/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /VITE_API_BASE presented as optional/.test(p)), problems.join("\n"));

  const correct =
    "A production-mode `npm run build` requires `VITE_FIREBASE_PROJECT_ID=burgonomics-prod` " +
    "(no override). `VITE_API_BASE` is required and must be " +
    "`https://asia-south1-burgonomics-prod.cloudfunctions.net`; " +
    "`VITE_FUNCTIONS_API_URL` is optional, but when set must use that host.";
  assert.deepEqual(partnerBuildRuleProblems("fixture.md", correct), []);
});

// --- deploy_scope env indirection + dispatch-provider propagation -----------

/**
 * Both deploy lanes used to paste `${{ inputs.deploy_scope }}` straight into
 * shell bodies (`case "${{ inputs.deploy_scope }}" in`, and the error text).
 * deploy_scope is a choice input, but the same shape applied to any input is a
 * shell-injection sink on an approval-gated, secret-bearing runner. The fixed
 * shape passes it through `DEPLOY_SCOPE` and quotes `"$DEPLOY_SCOPE"`.
 */
const DEPLOY_LANES = [
  ["deploy-production.yml", CODE.deployProduction],
  ["deploy-staging.yml", CODE.deployStaging],
];

function runBodyInputInterpolations(name, text) {
  return runBodies(text)
    .filter((body) => /\$\{\{\s*inputs\.[A-Za-z0-9_.]+\s*\}\}/.test(body.text))
    .map((body) => `${name}: a run body (near stripped line ${body.line}) interpolates a workflow input`);
}

test("no workflow input is interpolated into a deploy-lane run script", () => {
  const problems = DEPLOY_LANES.flatMap(([name, text]) => runBodyInputInterpolations(name, text));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: an interpolated deploy_scope in a run body is rejected", () => {
  const fixture = [
    "      - name: Guard",
    "        run: |",
    '          case "${{ inputs.deploy_scope }}" in',
  ].join("\n");
  assert.equal(runBodyInputInterpolations("fixture.yml", fixture).length, 1);
});

function scopeIndirectionProblems(name, text) {
  const problems = [];
  for (const stepName of ["Petpooja-only profile requires a functions deploy", "Deploy ("]) {
    const step = stepNamed(text, stepName);
    if (!step) {
      problems.push(`${name}: step missing: ${stepName}`);
      continue;
    }
    if (!/DEPLOY_SCOPE:\s*\$\{\{\s*inputs\.deploy_scope\s*\}\}/.test(step)) {
      problems.push(`${name}: ${stepName} must pass deploy_scope through a DEPLOY_SCOPE env var`);
    }
    if (!/case "\$\{DEPLOY_SCOPE\}" in/.test(step)) {
      problems.push(`${name}: ${stepName} must case on the quoted "$DEPLOY_SCOPE"`);
    }
  }
  const guard = stepNamed(text, "Petpooja-only profile requires a functions deploy") ?? "";
  if (!/\$\{DEPLOY_SCOPE\}-only Petpooja-only deploy/.test(guard)) {
    problems.push(`${name}: the Petpooja-only refusal must report ${"${DEPLOY_SCOPE}"} from the env var`);
  }
  const deploy = stepNamed(text, "Deploy (") ?? "";
  if (!/unknown deploy_scope '\$\{DEPLOY_SCOPE\}'/.test(deploy)) {
    problems.push(`${name}: the unknown-scope refusal must report ${"${DEPLOY_SCOPE}"} from the env var`);
  }
  return problems;
}

test("deploy_scope reaches deploy-lane scripts through DEPLOY_SCOPE, never interpolation", () => {
  const problems = DEPLOY_LANES.flatMap(([name, text]) => scopeIndirectionProblems(name, text));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the old interpolated deploy_scope guard is rejected", () => {
  const stale = [
    "      - name: Petpooja-only profile requires a functions deploy",
    "        run: |",
    '          case "${{ inputs.deploy_scope }}" in',
    '            *) echo "refusing a ${{ inputs.deploy_scope }}-only deploy"; exit 1 ;;',
    "      - name: Deploy (fixture)",
    "        run: |",
    '          case "${{ inputs.deploy_scope }}" in',
    '            *) echo "unknown deploy_scope \'${{ inputs.deploy_scope }}\'"; exit 1 ;;',
  ].join("\n");
  const problems = scopeIndirectionProblems("fixture.yml", stale);
  assert.ok(problems.some((p) => /DEPLOY_SCOPE env var/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /quoted "\$DEPLOY_SCOPE"/.test(p)), problems.join("\n"));
});

/**
 * The production writer is the only place a CI checkout gets functions/.env
 * from, so it must carry the dispatch-provider configuration an operator has in
 * the local production profile. Names come from functions/src/config/env.ts, so
 * a new provider knob fails this contract until the workflow propagates it.
 */
const ENV_TS = fs.readFileSync(path.join(ROOT, "functions", "src", "config", "env.ts"), "utf8");
const PROVIDER_ENV_NAMES = [
  ...new Set(
    [...ENV_TS.matchAll(/process\.env\.((?:BORZO|SHADOWFAX)_[A-Z0-9_]+)/g)]
      .map((match) => match[1])
      // Mock switches are banned in production and are never written.
      .filter((name) => !name.startsWith("MOCK_")),
  ),
].sort();
const PINNED_PROVIDER_ENV_NAMES = [
  "BORZO_API_KEY",
  "BORZO_BASE_URL",
  "BORZO_CUSTOMER_ID",
  "BORZO_ENABLED",
  "BORZO_WEBHOOK_SECRET",
  "SHADOWFAX_API_KEY",
  "SHADOWFAX_BASE_URL",
  "SHADOWFAX_CLIENT_CODE",
  "SHADOWFAX_CONTRACT_VERIFIED",
  "SHADOWFAX_HMAC_CONFIRMED",
  "SHADOWFAX_ENABLED",
  "SHADOWFAX_WEBHOOK_SECRET",
];

test("env.ts still reads the pinned Borzo/Shadowfax names", () => {
  for (const name of PINNED_PROVIDER_ENV_NAMES) {
    assert.ok(PROVIDER_ENV_NAMES.includes(name), `${name} is no longer read by env.ts; update the deploy contract`);
  }
});

test("production propagates Borzo/Shadowfax config from secrets+variables with fail-closed gating", () => {
  const writer = stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets");
  assert.ok(writer, "production env writer missing");

  for (const name of PROVIDER_ENV_NAMES) {
    assert.ok(writer.includes(name), `${name} (read by env.ts) is not propagated by the production writer`);
  }

  const envSection = writer.slice(writer.indexOf("\n        env:\n"));
  assert.ok(envSection.startsWith("\n        env:\n"), "the writer env section is missing");
  for (const name of PROVIDER_ENV_NAMES) {
    const line = envSection
      .split("\n")
      .find((candidate) => new RegExp(`^\\s+${name}:`).test(candidate));
    assert.ok(line, `${name} must be passed to the writer through env`);
    assert.match(
      line,
      /\$\{\{\s*(?:secrets|vars)\./,
      `${name} must come from a repository/environment secret or variable, never a literal`,
    );
  }

  // Every propagated value is written to functions/.env.
  for (const name of PROVIDER_ENV_NAMES) {
    const written =
      name === "SHADOWFAX_CONTRACT_VERIFIED"
        ? writer.includes("printf 'SHADOWFAX_CONTRACT_VERIFIED=true\\n'")
        : name === "SHADOWFAX_HMAC_CONFIRMED"
          ? writer.includes("printf 'SHADOWFAX_HMAC_CONFIRMED=true\\n'")
          : writer.includes(`printf '${name}=%s\\n'`);
    assert.ok(written, `${name} is accepted but never written to functions/.env`);
  }

  // Normalized flags, boot-required values, and a hard refusal.
  assert.match(writer, /true\|1\|yes\|on\) borzo_enabled=true/);
  assert.match(writer, /true\|1\|yes\|on\) shadowfax_enabled=true/);
  assert.match(writer, /for v in BORZO_API_KEY BORZO_WEBHOOK_SECRET; do/);
  assert.match(writer, /for v in SHADOWFAX_API_KEY SHADOWFAX_CLIENT_CODE SHADOWFAX_WEBHOOK_SECRET; do/);
  assert.match(writer, /SHADOWFAX_CONTRACT_VERIFIED=true/);
  assert.match(writer, /SHADOWFAX_HMAC_CONFIRMED=true/);
  assert.match(writer, /missing_provider="\$\{missing_provider\} SHADOWFAX_HMAC_CONFIRMED=true"/);
  assert.match(writer, /::error::Borzo is enabled but required secret\(s\) absent/);
  assert.match(writer, /::error::Shadowfax is enabled but required value\(s\) absent/);
  assert.match(writer, /::error::Borzo is enabled[^\n]*\n\s+exit 1/);
  assert.match(writer, /::error::Shadowfax is enabled[^\n]*\n\s+exit 1/);

  // The runtime is enabled-unless-false, so the writer must always emit an
  // explicit flag; omitting it would leave a provider implicitly enabled.
  assert.ok(writer.includes(`printf 'BORZO_ENABLED=%s\\n' "$borzo_enabled"`), "BORZO_ENABLED must always be written");
  assert.ok(writer.includes(`printf 'SHADOWFAX_ENABLED=%s\\n' "$shadowfax_enabled"`), "SHADOWFAX_ENABLED must always be written");
});

test("staging propagates Borzo/Shadowfax config with fail-closed gating and pre-gates Razorpay secrets", () => {
  const writer = stepNamed(CODE.deployStaging, "Functions env gate + write functions/.env");
  assert.ok(writer, "staging env writer missing");
  for (const name of PROVIDER_ENV_NAMES) {
    assert.ok(writer.includes(name), `staging writer must propagate ${name}`);
    const envSection = writer.slice(writer.indexOf("\n        env:\n"));
    const line = envSection
      .split("\n")
      .find((candidate) => new RegExp(`^\\s+${name}:`).test(candidate));
    assert.ok(line, `${name} must be passed to the staging writer through env`);
    assert.match(line, /\$\{\{\s*(?:secrets|vars)\./);
  }
  assert.match(writer, /for v in RAZORPAY_KEY_ID RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET; do/);
  assert.match(writer, /for v in BORZO_API_KEY BORZO_WEBHOOK_SECRET; do/);
  assert.match(writer, /for v in SHADOWFAX_API_KEY SHADOWFAX_CLIENT_CODE SHADOWFAX_WEBHOOK_SECRET; do/);
  assert.ok(writer.includes(`printf 'BORZO_ENABLED=%s\\n' "$borzo_enabled"`));
  assert.ok(writer.includes(`printf 'SHADOWFAX_ENABLED=%s\\n' "$shadowfax_enabled"`));
  assert.match(writer, /printf 'SHADOWFAX_CONTRACT_VERIFIED=true/);
  assert.match(writer, /printf 'SHADOWFAX_HMAC_CONFIRMED=%s/);
  assert.doesNotMatch(writer, /--check-provider-hosts/);
});

test("the Petpooja-only profile never force-enables a dispatch provider", () => {
  const writer = stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets");
  assert.ok(writer, "production env writer missing");
  const gateStart = writer.indexOf("borzo_enabled=false");
  const writeStart = writer.indexOf("{\n            printf 'BURGONOMICS_ENV=production");
  assert.ok(gateStart !== -1 && writeStart > gateStart, "provider gate must run before the .env write");
  const gate = writer.slice(gateStart, writeStart);
  assert.doesNotMatch(gate, /petpooja_only/, "provider enablement must depend on the provider flag, not the Petpooja-only profile");
  assert.match(gate, /\[ "\$borzo_enabled" = "true" \]/);
  assert.match(gate, /\[ "\$shadowfax_enabled" = "true" \]/);

  // The Petpooja-only path itself is unchanged: it skips Razorpay/OTP and
  // writes the profile marker.
  assert.match(writer, /if \[ "\$petpooja_only" != "true" \]; then/);
  assert.ok(writer.includes("printf 'PETPOOJA_ONLY=true\\n'"), "Petpooja-only marker missing");
});

function secretInterpolationProblems(name, text) {
  return runBodies(text)
    .filter((body) => /\$\{\{\s*secrets\./.test(body.text))
    .map((body) => `${name}: a run body (near stripped line ${body.line}) interpolates a secret expression`);
}

test("no deploy-lane run script interpolates a secret expression", () => {
  const problems = DEPLOY_LANES.flatMap(([name, text]) => secretInterpolationProblems(name, text));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a run body with a secret expression is rejected", () => {
  const fixture = [
    "      - name: Leak",
    "        run: |",
    '          echo "${{ secrets.RAZORPAY_KEY_SECRET }}"',
  ].join("\n");
  assert.equal(secretInterpolationProblems("fixture.yml", fixture).length, 1);
});

test("the production writer never logs a Borzo/Shadowfax credential value", () => {
  const writer = stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets");
  assert.ok(writer, "production env writer missing");
  const writeStart = writer.indexOf("{\n            printf 'BURGONOMICS_ENV=production");
  const writeEnd = writer.indexOf("} > functions/.env");
  assert.ok(writeStart !== -1 && writeEnd > writeStart, "the redirected .env write block is missing");
  const writeBlock = writer.slice(writeStart, writeEnd);
  const credentialExpansion = /\$(?:BORZO|SHADOWFAX)_(?:API_KEY|WEBHOOK_SECRET|CLIENT_CODE|CUSTOMER_ID)\b/;
  const problems = [];
  for (const line of writer.split("\n")) {
    if (!credentialExpansion.test(line)) continue;
    if (/^\s+[A-Z0-9_]+:\s*\$\{\{/.test(line)) continue; // env binding, not a log
    if (/^\s+echo\b/.test(line)) problems.push(`a log line expands a provider credential: ${line.trim().slice(0, 120)}`);
    if (!writeBlock.includes(line)) problems.push(`a credential expansion sits outside the redirected .env write: ${line.trim().slice(0, 120)}`);
  }
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(
    writer.includes("functions/.env written (variable names only; values not printed)"),
    "the writer must state that only variable names are logged",
  );
});

// --- reserved env prefixes (firebase-tools 15.34.2) -------------------------

/**
 * firebase-tools refuses a functions/.env that assigns X_GOOGLE_*, FIREBASE_*,
 * EXT_* or KIT_*: those names belong to the Functions runtime. Both deploy
 * lanes used to write FIREBASE_PROJECT_ID/FIREBASE_REGION, which turns every
 * deploy into a CLI failure after the approval gate.
 */
const RESERVED_ENV_PREFIXES = ["X_GOOGLE_", "FIREBASE_", "EXT_", "KIT_"];

function reservedEnvPrefix(key) {
  return RESERVED_ENV_PREFIXES.find((prefix) => key.startsWith(prefix)) ?? "";
}

/** Keys a workflow run body writes with `printf 'KEY=...'`. */
function printfEnvKeys(text) {
  return [...text.matchAll(/printf\s+'([A-Za-z_][A-Za-z0-9_]*)=/g)].map((match) => match[1]);
}

/** Assignment keys in a dotenv-style file; comment lines are not assignments. */
function dotenvAssignmentKeys(text) {
  return [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((match) => match[1]);
}

test("no deploy lane writes a reserved env key into functions/.env", () => {
  const problems = [];
  for (const [name, text] of DEPLOY_LANES) {
    for (const key of printfEnvKeys(text)) {
      const prefix = reservedEnvPrefix(key);
      if (prefix) problems.push(`${name}: writes reserved env key ${key} (${prefix}*)`);
    }
  }
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a FIREBASE_ printf key is rejected", () => {
  const fixture = "printf 'FIREBASE_PROJECT_ID=burgonomics-prod\\n'";
  assert.ok(printfEnvKeys(fixture).some((key) => reservedEnvPrefix(key) === "FIREBASE_"));
});

test("functions/.env.example assigns no reserved env key", () => {
  const text = fs.readFileSync(path.join(ROOT, "functions", ".env.example"), "utf8");
  const reserved = dotenvAssignmentKeys(text).filter((key) => reservedEnvPrefix(key));
  assert.deepEqual(reserved, [], `functions/.env.example assigns reserved keys: ${reserved.join(", ")}`);
});

// --- shared OTP strength + courier host gates --------------------------------

test("deploy lanes run the shared OTP strength gate; production also validates courier hosts", () => {
  const productionWriter = stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets");
  assert.ok(productionWriter, "production env writer missing");
  assert.match(
    productionWriter,
    /node scripts\/release\/production-rollout\.mjs --check-otp --check-provider-hosts/,
    "production must run both shared gates before writing functions/.env",
  );
  const stagingWriter = stepNamed(CODE.deployStaging, "Functions env gate + write functions/.env");
  assert.ok(stagingWriter, "staging env writer missing");
  assert.match(stagingWriter, /node scripts\/release\/production-rollout\.mjs --check-otp/);
  assert.doesNotMatch(
    stagingWriter,
    /--check-provider-hosts/,
    "staging legitimately uses the vendor staging hosts",
  );
});

test("REGRESSION: the courier-host gate the workflow runs rejects the Borzo test host", async () => {
  const { providerBaseUrlProblems } = await import("./release/production-rollout.mjs");
  const problems = providerBaseUrlProblems("deploy env", {
    BORZO_BASE_URL: "https://robotapitest-in.borzodelivery.com",
  });
  assert.equal(problems.length, 1, problems.join("\n"));
  assert.match(problems[0], /robot-in\.borzodelivery\.com/);
  assert.deepEqual(
    providerBaseUrlProblems("deploy env", {
      BORZO_BASE_URL: "https://robot-in.borzodelivery.com/api/business/1.8",
    }),
    [],
  );
});

// --- owner risk acceptance legal gate ---------------------------------------

test("the production lane runs the owner risk acceptance legal gate", () => {
  const step = stepNamed(CODE.deployProduction, "Owner risk acceptance preflight");
  assert.ok(step, "the legal preflight step is missing");
  assert.match(step, /node scripts\/release\/production-rollout\.mjs --check-legal/);
  assert.doesNotMatch(step, /\n\s+if:/, "the legal gate must run for every production dispatch");
});

// --- rules-scope staff audit + Petpooja env shape gate ----------------------

test("rules-scope production and staging deploys run the staff-access preflight first", () => {
  for (const [name, text, project] of [
    ["production", CODE.deployProduction, "burgonomics-prod"],
    ["staging", CODE.deployStaging, "burgonomics-7faa8"],
  ]) {
    const step = stepNamed(text, "Staff access preflight for Firestore rules");
    assert.ok(step, `${name}: staff-access preflight step missing`);
    assert.match(
      step,
      /if: \$\{\{ inputs\.deploy_scope == 'firestore' \|\| inputs\.deploy_scope == 'both' \}\}/,
      `${name}: staff-access preflight must run for firestore/both scopes`,
    );
    assert.match(
      step,
      new RegExp(`node scripts/audit-staff-rule-access\\.mjs --project ${project}`),
      `${name}: staff-access preflight must target ${project}`,
    );
    const deployIndex = text.indexOf("name: Deploy (");
    const auditIndex = text.indexOf("name: Staff access preflight for Firestore rules");
    assert.ok(auditIndex > 0, `${name}: staff-access preflight step not found in workflow order`);
    assert.ok(deployIndex > auditIndex, `${name}: staff-access preflight must run before deploy`);
    const adcExportIndex = text.indexOf("GOOGLE_APPLICATION_CREDENTIALS=$RUNNER_TEMP/firebase-sa.json");
    assert.ok(
      adcExportIndex > 0 && adcExportIndex < auditIndex,
      `${name}: ADC credential export must precede the staff-access preflight`,
    );
  }
});

test("production env writer validates Petpooja URL/callback/token shapes before writing .env", () => {
  const writer = stepNamed(CODE.deployProduction, "Write functions/.env from gated production secrets");
  assert.ok(writer, "production env writer missing");
  const gateIndex = writer.indexOf("production-rollout.mjs --check-petpooja-env");
  const writeIndex = writer.indexOf("> functions/.env");
  assert.ok(gateIndex > 0, "the Petpooja env shape gate must be called");
  assert.ok(writeIndex > gateIndex, "the Petpooja env shape gate must run before writing functions/.env");
});

test("staging env writer validates Petpooja staging shapes and token uniqueness before writing .env", () => {
  const writer = stepNamed(CODE.deployStaging, "Functions env gate + write functions/.env");
  assert.ok(writer, "staging env writer missing");
  const gateIndex = writer.indexOf("production-rollout.mjs --check-petpooja-shapes");
  const writeIndex = writer.indexOf("> functions/.env");
  assert.ok(gateIndex > 0, "the staging Petpooja shape gate must be called");
  assert.ok(writeIndex > gateIndex, "the staging shape gate must run before writing functions/.env");
});

test("both deploy writers propagate every Petpooja secret through env bindings", () => {
  const names = [
    "PETPOOJA_ENABLED",
    "PETPOOJA_APP_KEY",
    "PETPOOJA_APP_SECRET",
    "PETPOOJA_ACCESS_TOKEN",
    "PETPOOJA_WEBHOOK_SECRET",
    "PETPOOJA_WEBHOOK_TOKENS",
    "PETPOOJA_STOCK_PUSH_ENABLED",
    "PETPOOJA_REQUIRE_REPLAY_HEADERS",
    "PETPOOJA_MENU_URL",
    "PETPOOJA_ORDER_URL",
    "PETPOOJA_STOCK_URL",
    "PETPOOJA_CANCEL_URL",
    "PETPOOJA_CALLBACK_URL",
  ];
  for (const [name, stepName] of [
    ["production", "Write functions/.env from gated production secrets"],
    ["staging", "Functions env gate + write functions/.env"],
  ]) {
    const writer = stepNamed(
      name === "production" ? CODE.deployProduction : CODE.deployStaging,
      stepName,
    );
    assert.ok(writer, `${name} env writer missing`);
    const envSection = writer.slice(writer.indexOf("\n        env:\n"));
    assert.ok(envSection.startsWith("\n        env:\n"), `${name} writer env section missing`);
    for (const envName of names) {
      const line = envSection
        .split("\n")
        .find((candidate) => new RegExp(`^\\s+${envName}:`).test(candidate));
      assert.ok(line, `${name} writer must pass ${envName} through env`);
      assert.match(
        line,
        new RegExp(`\\$\\{\\{\\s*(?:secrets|vars)\\.${envName}\\s*\\}\\}`),
        `${name} writer ${envName} must bind its secret/variable, not a literal`,
      );
    }
  }
});

test("hosting deploy decodes the service account only inside the deploy step", () => {
  assert.doesNotMatch(
    CODE.deployHosting,
    /echo\s+["']?GOOGLE_APPLICATION_CREDENTIALS=.*>>\s*"?\$GITHUB_ENV/,
    "hosting must not export GOOGLE_APPLICATION_CREDENTIALS to earlier app-build steps",
  );
  const deploy = stepNamed(CODE.deployHosting, "Deploy hosting only (explicit production project + config)");
  assert.ok(deploy, "hosting deploy step missing");
  assert.match(deploy, /GOOGLE_APPLICATION_CREDENTIALS="\$sa_path" firebase deploy --config firebase\.json --project burgonomics-prod --only hosting/);
  assert.match(deploy, /trap 'rm -f "\$sa_path"' EXIT/);
});

// --- serialising release/deploy lanes, lifecycle scripts, default-branch gates

function concurrencyQueueProblems(name, text) {
  const block = /^concurrency:\n((?: {2}.*\n)+)/m.exec(text)?.[1] ?? "";
  if (!block) return [`${name}: concurrency block missing`];
  const problems = [];
  if (!/^ {2}queue:\s*max\s*$/m.test(block)) {
    problems.push(`${name}: concurrency.queue: max missing (queued runs could be dropped/cancelled)`);
  }
  if (!/^ {2}cancel-in-progress:\s*false\s*$/m.test(block)) {
    problems.push(`${name}: concurrency.cancel-in-progress must stay false`);
  }
  return problems;
}

test("root release/deploy lanes serialise with concurrency.queue: max and never cancel in progress", () => {
  for (const name of [
    "android-release-aab.yml",
    "deploy-production.yml",
    "deploy-staging.yml",
    "deploy-hosting.yml",
  ]) {
    const problems = concurrencyQueueProblems(name, stripComments(readWorkflow(name)));
    assert.deepEqual(problems, [], problems.join("\n"));
  }
});

test("REGRESSION: a concurrency block missing queue: max or with cancel-in-progress: true is rejected", () => {
  const missingQueue = [
    "concurrency:",
    "  group: deploy-production",
    "  cancel-in-progress: false",
  ].join("\n");
  const problems = concurrencyQueueProblems("fixture.yml", missingQueue);
  assert.ok(problems.some((p) => /queue: max/.test(p)), problems.join("\n"));

  const cancels = [
    "concurrency:",
    "  group: deploy-production",
    "  cancel-in-progress: true",
    "  queue: max",
  ].join("\n");
  assert.ok(
    concurrencyQueueProblems("fixture.yml", cancels).some((p) => /cancel-in-progress/.test(p)),
  );
});

function globalFirebaseInstallProblems(name, text) {
  const problems = [];
  text.split("\n").forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    if (!/\bnpm\s+(?:install|i)\b[^\n]*\s(?:--global|-g)(?=\s|$)/.test(line)) return;
    if (!/--ignore-scripts\b/.test(line)) {
      problems.push(
        `${name}:${index + 1} global firebase-tools install still executes lifecycle scripts: ${line.trim()}`,
      );
    }
  });
  return problems;
}

test("every global firebase-tools CLI install disables lifecycle scripts", () => {
  const workflows = fs.readdirSync(WORKFLOW_DIR).filter((name) => name.endsWith(".yml"));
  const problems = workflows.flatMap((name) =>
    globalFirebaseInstallProblems(name, stripComments(readWorkflow(name))),
  );
  assert.deepEqual(problems, [], problems.join("\n"));

  let installs = 0;
  for (const name of workflows) {
    for (const line of stripComments(readWorkflow(name)).split("\n")) {
      if (/\bnpm\s+(?:install|i)\b[^\n]*\s(?:--global|-g)(?=\s|$)/.test(line)) installs += 1;
    }
  }
  assert.ok(installs >= 5, `expected the global CLI installs across root lanes, found ${installs}`);
});

test("REGRESSION: a global install without --ignore-scripts is rejected", () => {
  assert.equal(
    globalFirebaseInstallProblems(
      "fixture.yml",
      "        run: npm install --global firebase-tools@15.34.2",
    ).length,
    1,
  );
  assert.deepEqual(
    globalFirebaseInstallProblems(
      "fixture.yml",
      "        run: npm install --global firebase-tools@15.34.2 --ignore-scripts",
    ),
    [],
  );
  // The ephemeral-prefix install carries --ignore-scripts on its command line.
  assert.deepEqual(
    globalFirebaseInstallProblems(
      "fixture.yml",
      "          npm install --prefix \"$RUNNER_TEMP/ci-tool\" --ignore-scripts \\",
    ),
    [],
  );
});

const SECRET_BEARING_JOBS = [
  ["android-release-aab.yml", "build-signed-aab"],
  ["deploy-production.yml", "deploy-production"],
  ["deploy-staging.yml", "deploy-staging"],
  ["deploy-hosting.yml", "deploy-hosting"],
  ["functions-ci.yml", "firestore-rules-drift"],
];

function workflowJobs(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  const jobs = new Map();
  if (start === -1) return jobs;
  let name = null;
  let body = [];
  const flush = () => {
    if (name) jobs.set(name, body.join("\n"));
  };
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const header = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (header) {
      flush();
      name = header[1];
      body = [line];
      continue;
    }
    if (/^\S/.test(line) && line.trim() !== "") {
      flush();
      name = null;
      body = [];
      continue;
    }
    if (name) body.push(line);
  }
  flush();
  return jobs;
}

function defaultBranchGateProblems(name, jobText) {
  const problems = [];
  const jobIf =
    /^ {4}if:\s*(?:\$\{\{\s*)?(?:[^\n]*? )?github\.ref\s*==\s*format\('refs\/heads\/\{0\}',\s*github\.event\.repository\.default_branch\)(?:\s*\}\})?\s*$/m;
  if (!jobIf.test(jobText)) {
    problems.push(`${name}: secret-bearing job lacks the default-branch job-level if`);
  }
  const steps = stepBlocks(jobText);
  if (steps.length === 0) {
    problems.push(`${name}: no steps found`);
    return problems;
  }
  const preflightPattern = /- name: Require exact default-branch ref \(pre-checkout preflight\)/;
  if (!preflightPattern.test(steps[0])) {
    problems.push(`${name}: the first step must be the exact default-branch preflight (before checkout)`);
  }
  const preflightIndex = steps.findIndex((block) => preflightPattern.test(block));
  const checkoutIndex = steps.findIndex((block) => /uses:\s*actions\/checkout@/.test(block));
  if (preflightIndex === -1) problems.push(`${name}: preflight step missing`);
  if (checkoutIndex === -1) problems.push(`${name}: checkout step missing`);
  if (preflightIndex !== -1 && checkoutIndex !== -1 && preflightIndex >= checkoutIndex) {
    problems.push(`${name}: preflight must run before checkout`);
  }
  if (preflightIndex !== -1) {
    const block = steps[preflightIndex];
    if (/uses:\s*actions\/checkout@/.test(block)) {
      problems.push(`${name}: preflight must not check out the repository`);
    }
    if (!/ACTUAL_REF:\s*\$\{\{\s*github\.ref\s*\}\}/.test(block)) {
      problems.push(`${name}: preflight must read github.ref through ACTUAL_REF`);
    }
    if (!/EXPECTED_REF:\s*\$\{\{\s*format\('refs\/heads\/\{0\}',\s*github\.event\.repository\.default_branch\)\s*\}\}/.test(block)) {
      problems.push(`${name}: preflight must derive the exact default branch through EXPECTED_REF`);
    }
    if (!/"\$\{ACTUAL_REF\}" != "\$\{EXPECTED_REF\}"/.test(block)) {
      problems.push(`${name}: preflight must fail closed on any non-exact ref`);
    }
    if (!/\bexit 1\b/.test(block)) problems.push(`${name}: preflight must exit 1 on refusal`);
  }
  return problems;
}

test("secret-bearing release/deploy jobs require the exact default branch before checkout", () => {
  for (const [workflow, job] of SECRET_BEARING_JOBS) {
    const jobs = workflowJobs(stripComments(readWorkflow(workflow)));
    const jobText = jobs.get(job);
    assert.ok(jobText, `${workflow}: job ${job} missing`);
    const problems = defaultBranchGateProblems(`${workflow}:${job}`, jobText);
    assert.deepEqual(problems, [], problems.join("\n"));
  }
});

test("REGRESSION: a secret-bearing job without the job-if or pre-checkout preflight is rejected", () => {
  const stale = [
    "  deploy-production:",
    "    needs: test",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Checkout",
    "        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
  ].join("\n");
  const problems = defaultBranchGateProblems("fixture.yml:deploy-production", stale);
  assert.ok(problems.some((p) => /default-branch job-level if/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /first step must be/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /preflight step missing/.test(p)), problems.join("\n"));

  const loosePreflight = [
    "  deploy-production:",
    "    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
    "    steps:",
    "      - name: Require exact default-branch ref (pre-checkout preflight)",
    "        env:",
    "          ACTUAL_REF: ${{ github.ref }}",
    "          EXPECTED_REF: ${{ format('refs/heads/{0}', github.event.repository.default_branch) }}",
    "        run: |",
    '          case "$ACTUAL_REF" in refs/heads/*) echo ok ;; *) exit 1 ;; esac',
    "      - name: Checkout",
    "        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
  ].join("\n");
  const loose = defaultBranchGateProblems("fixture.yml:deploy-production", loosePreflight);
  assert.ok(loose.some((p) => /fail closed on any non-exact ref/.test(p)), loose.join("\n"));
});

test("customer harness gate executes base-commit validator/copier scripts, never PR-head copies", () => {
  const code = CODE.harnessGate;
  assert.match(code, /fetch-depth:\s*0/, "checkout must fetch base history for git show");
  assert.match(code, /PR_BASE_SHA:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\}\}/);
  assert.match(
    code,
    /git diff --name-only "\$PR_BASE_SHA" HEAD -- \.github\/workflows\/scripts/,
    "PR changes to the self-certifying gate scripts must be rejected",
  );
  assert.match(
    code,
    /git show "\$PR_BASE_SHA:\.github\/workflows\/scripts\/validate-customer-harness-pin\.mjs"/,
  );
  assert.match(
    code,
    /git show "\$PR_BASE_SHA:\.github\/workflows\/scripts\/root-rule-parity\.mjs"/,
  );
  assert.match(
    code,
    /VALIDATOR_SCRIPT:\s*\$\{\{\s*steps\.gate-scripts\.outputs\.validator\s*\}\}/,
  );
  assert.match(code, /PARITY_SCRIPT:\s*\$\{\{\s*steps\.gate-scripts\.outputs\.parity\s*\}\}/);
  assert.match(code, /node "\$VALIDATOR_SCRIPT"/);
  assert.match(code, /node "\$PARITY_SCRIPT"/);
  assert.doesNotMatch(
    code,
    /node \.github\/workflows\/scripts\/(?:validate-customer-harness-pin|root-rule-parity)\.mjs/,
    "no gate step may execute a PR-head gate script",
  );
});
