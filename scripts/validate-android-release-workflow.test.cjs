"use strict";
// Static pins for the ROOT signed-AAB lane + hosting lane (2026-12-16), the
// root workflows that install app-repo dependencies, and the ticketing/claims
// docs those lanes describe.
// Text and pattern assertions only (no YAML dependency at the root): the
// prepare-native-config injection must precede cap:sync, the version bump
// and cert verification must bracket signing/upload, the hosting lane must
// set TEAM_ID and run the AASA validator before deploying, app-repo installs
// must not execute dependency lifecycle scripts, and the ticketing/claims
// reference docs must name the shipped schema.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("root AAB lane injects native production config per matrix app before cap sync", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const prepare = yml.indexOf("node scripts/prepare-native-config.mjs android");
  const sync = yml.indexOf("npm run cap:sync:android");
  assert.ok(prepare !== -1 && sync !== -1 && prepare < sync, "prepare-native-config must precede cap:sync:android");
  const block = yml.slice(prepare, sync);
  assert.ok(block.includes("MOBILE_PRODUCTION_ENV: ${{ secrets.MOBILE_PRODUCTION_ENV }}"), "customer/partner env secret wiring missing");
  assert.ok(block.includes("GOOGLE_SERVICES_JSON_BASE64: ${{ secrets.GOOGLE_SERVICES_JSON_BASE64 }}"), "google-services secret wiring missing");
  assert.ok(yml.includes('environment: ${{ matrix.environment }}'), "per-app environment (android-release-*) missing");
});

test("root AAB lane uses unified JDK 21 (never 17)", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  assert.ok(yml.includes('java-version: "21"'), "JDK 21 missing");
  assert.ok(!yml.includes('java-version: "17"'), "stale JDK 17 must not return");
});

/**
 * R4-1: the AAB lane used `sed -i '/org\.gradle\.java\.home/d'` to delete a
 * committed JDK pin. A neutralizer hides a pin that reappears and silently
 * changes the toolchain; the app repos fail closed instead. The root lane must
 * grep the file, name it, and exit 1, and the sed must never come back.
 */
const JDK_PIN = /org\\?\.gradle\\?\.java\\?\.home/;

function jdkPinCheckProblems(text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    if (/\bsed\s+-i\b/.test(line) && JDK_PIN.test(line)) {
      problems.push(
        `line ${index + 1}: sed -i neutralises the JDK pin instead of failing on it: ${line.trim().slice(0, 160)}`,
      );
    }
  });
  const stepAt = text.indexOf("Ensure no Windows-only org.gradle.java.home pin");
  if (stepAt === -1) {
    problems.push("the fail-closed org.gradle.java.home check step is missing");
    return problems;
  }
  const nextStepAt = text.indexOf("- name:", stepAt);
  const block = text.slice(stepAt, nextStepAt === -1 ? stepAt + 900 : nextStepAt);
  if (!/grep -n[^\n]*org\\\.gradle\\\.java\\\.home/.test(block)) {
    problems.push("the check must grep -n gradle.properties for org.gradle.java.home");
  }
  if (!/\bexit 1\b/.test(block)) problems.push("a present JDK pin must exit 1");
  if (!/gradle\.properties/.test(block)) problems.push("the check must name gradle.properties");
  return problems;
}

test("root AAB lane fails closed on a Windows-only org.gradle.java.home pin", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const problems = jdkPinCheckProblems(yml);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the old sed neutralizer for the JDK pin is rejected", () => {
  const fixture = [
    "      - name: Remove Windows-only JAVA_HOME pin if present",
    "        run: sed -i '/org\\.gradle\\.java\\.home/d' \"${{ matrix.path }}/android/gradle.properties\"",
  ].join("\n");
  const problems = jdkPinCheckProblems(fixture);
  assert.ok(problems.some((p) => /sed -i neutralises/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /check step is missing/.test(p)), problems.join("\n"));
});

test("root AAB lane bumps version deterministically and fails on duplicates before signing", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const bump = yml.indexOf("node scripts/bump-release-version.mjs android");
  const gradle = yml.indexOf("./gradlew bundleRelease");
  assert.ok(bump !== -1 && gradle !== -1 && bump < gradle, "bump must precede bundleRelease");
  for (const input of ["version_code:", "version_name:", "version_offset:"]) {
    assert.ok(yml.includes(input), `${input} dispatch input missing`);
  }
  assert.ok(yml.includes("RELEASE_VERSION_CODE: ${{ inputs.version_code }}"), "bump input must arrive via env");
});

test("root AAB lane passes RELEASE_CERT_SHA256 to Gradle and verifies before upload", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const gradleAt = yml.indexOf("./gradlew bundleRelease");
  const gradleStepStart = yml.lastIndexOf("- name:", gradleAt);
  const gradleStepEnd = yml.indexOf("- name:", gradleAt);
  const gradleStep = yml.slice(gradleStepStart, gradleStepEnd === -1 ? undefined : gradleStepEnd);
  const certAt = yml.indexOf("RELEASE_CERT_SHA256: ${{ secrets.RELEASE_CERT_SHA256 }}");
  const certInGradle = gradleStep.indexOf(
    "RELEASE_CERT_SHA256: ${{ secrets.RELEASE_CERT_SHA256 }}",
  );
  const verifyAt = yml.indexOf("bash scripts/verify-release-cert.sh");
  const uploadAt = yml.indexOf("actions/upload-artifact@");
  assert.ok(certAt !== -1 && gradleStepStart !== -1, "cert pin missing");
  assert.ok(
    certInGradle !== -1,
    "cert pin must reach the Gradle step env, not only an earlier App Links step",
  );
  assert.ok(verifyAt !== -1 && verifyAt < uploadAt, "cert verification must precede upload");
  assert.ok(yml.includes("chmod +x gradlew"), "gradlew chmod missing");
  assert.ok(yml.includes("timeout-minutes: 60"), "bounded 60m job timeout missing");
});

/**
 * A matrix-scoped release gate must be scoped to its app (a step without the
 * `if:` runs for BOTH apps against the wrong checkout), run inside that app's
 * checkout, and sit between the build that produced the artifact and the
 * signing task that consumes it.
 */
function releaseGateProblems(text, { needle, app, after, before }) {
  const problems = [];
  const at = text.indexOf(needle);
  if (at === -1) return [`missing release-gate command: ${needle}`];
  const start = text.lastIndexOf("- name:", at);
  const next = text.indexOf("- name:", at);
  const block = text.slice(start, next === -1 ? text.length : next);
  if (!block.includes(`if: \${{ matrix.app == '${app}' }}`)) {
    problems.push(`${needle} must be scoped to matrix.app == '${app}'`);
  }
  if (!block.includes("working-directory: ${{ matrix.path }}")) {
    problems.push(`${needle} must run in the app checkout (working-directory: matrix.path)`);
  }
  const afterAt = text.indexOf(after);
  if (afterAt === -1 || afterAt > at) problems.push(`${needle} must run after ${after}`);
  const beforeAt = text.indexOf(before);
  if (beforeAt === -1 || beforeAt < at) problems.push(`${needle} must run before ${before}`);
  return problems;
}

test("root AAB lane gates the customer mobile boot budget after build, before signing", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const problems = releaseGateProblems(yml, {
    needle: "npm run test:budget:mobile:prod",
    app: "customer",
    after: "npm run cap:sync:android",
    before: "./gradlew bundleRelease",
  });
  assert.deepEqual(problems, [], problems.join("\n"));

  // The commands must be real package scripts: `test:budget:mobile` gates
  // staging dist/mobile (462 KB) and `test:budget:mobile:prod` gates
  // production dist/mobile (470 KB).
  const pkgPath = path.join(ROOT, "burgonomics-foundation-core", "package.json");
  if (fs.existsSync(pkgPath)) {
    const scripts = JSON.parse(fs.readFileSync(pkgPath, "utf8")).scripts ?? {};
    assert.match(
      scripts["test:budget:mobile"] ?? "",
      /check-boot-budget\.mjs --dist=dist\/mobile$/,
      "test:budget:mobile must measure dist/mobile with the default staging ceiling",
    );
    assert.match(
      scripts["test:budget:mobile:prod"] ?? "",
      /check-boot-budget\.mjs --dist=dist\/mobile --profile=production/,
      "test:budget:mobile:prod must measure dist/mobile with --profile=production",
    );
  }
});

test("root AAB lane decodes the signing keystore only after all app-repo code has run", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const decodeAt = yml.indexOf("Decode release keystore");
  assert.ok(decodeAt !== -1, "keystore decode step missing");
  for (const marker of [
    "Install app dependencies",
    "Bump release version",
    "Prepare native production configuration",
    "Build web bundle and sync into Android",
    "Set Android WebView origin to the production host",
    "Release gate -- partner boot budget",
    "Release gate -- customer mobile boot budget",
  ]) {
    const at = yml.indexOf(marker);
    assert.ok(at !== -1, `${marker} step missing`);
    assert.ok(at < decodeAt, `${marker} must run before the keystore is decoded`);
  }
  const gradleAt = yml.indexOf("./gradlew bundleRelease");
  assert.ok(decodeAt < gradleAt, "keystore must be decoded before bundleRelease");
});

test("root AAB lane keeps the partner boot-budget gate", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const problems = releaseGateProblems(yml, {
    needle: "npm run check:budget",
    app: "partner",
    after: "npm run cap:sync:android",
    before: "./gradlew bundleRelease",
  });
  assert.deepEqual(problems, [], problems.join("\n"));
});

/**
 * The customer repo's android lane compares the committed App Links
 * fingerprints with the certificate it signs with before decoding the
 * keystore; the root lane signs the same app and had no such check.
 */
test("root AAB lane verifies customer App Links fingerprints before signing", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const needle = "node scripts/generate-assetlinks.mjs --check --require-release-cert";
  const problems = releaseGateProblems(yml, {
    needle,
    app: "customer",
    after: "node scripts/release/check-release-secrets.mjs",
    before: "Decode release keystore",
  });
  assert.deepEqual(problems, [], problems.join("\n"));

  const at = yml.indexOf(needle);
  const block = yml.slice(yml.lastIndexOf("- name:", at), yml.indexOf("- name:", at));
  for (const secret of ["RELEASE_CERT_SHA256", "PLAY_APP_SIGNING_CERT_SHA256"]) {
    assert.ok(
      block.includes(`${secret}: \${{ secrets.${secret} }}`),
      `the App Links check must receive ${secret}`,
    );
  }
  assert.ok(
    block.includes("PLAY_APP_SIGNING_NOT_ENROLLED: ${{ vars.PLAY_APP_SIGNING_NOT_ENROLLED }}"),
    "the App Links check must receive the explicit Play App Signing not-enrolled confirmation",
  );
});

test("REGRESSION: an unscoped release gate is rejected", () => {
  const fixture = [
    "      - name: Release gate -- customer mobile boot budget",
    "        run: npm run test:budget:mobile:prod",
    "        working-directory: ${{ matrix.path }}",
    "",
  ].join("\n");
  const problems = releaseGateProblems(fixture, {
    needle: "npm run test:budget:mobile:prod",
    app: "customer",
    after: "npm run cap:sync:android",
    before: "./gradlew bundleRelease",
  });
  assert.ok(problems.some((p) => /scoped to matrix\.app/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /must run after/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /must run before/.test(p)), problems.join("\n"));
});

/**
 * W7-R7-F5: `check-release-secrets.mjs` required the keystore + passwords + alias
 * but not RELEASE_CERT_SHA256, so a missing pin was discovered only after the
 * 60-minute signed build. The gate owns it now, and the step must actually
 * receive it.
 */
test("the release-secrets gate receives the cert pin before the build", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const gateAt = yml.indexOf("node scripts/release/check-release-secrets.mjs");
  assert.ok(gateAt !== -1, "release-secrets gate step missing");
  const nextStepAt = yml.indexOf("- name:", gateAt);
  const gateBlock = yml.slice(gateAt, nextStepAt === -1 ? gateAt + 800 : nextStepAt);
  for (const secret of [
    "RELEASE_KEYSTORE_BASE64",
    "RELEASE_STORE_PASSWORD",
    "RELEASE_KEY_PASSWORD",
    "RELEASE_KEY_ALIAS",
    "RELEASE_CERT_SHA256",
  ]) {
    assert.ok(
      gateBlock.includes(`${secret}: \${{ secrets.${secret} }}`),
      `the gate must receive ${secret}`,
    );
  }
  const gradleAt = yml.indexOf("./gradlew bundleRelease");
  assert.ok(gateAt < gradleAt, "the gate must run before signing");
});

/**
 * W7-R7-F6: an empty or shell-unsafe dispatch ref reached the app checkout
 * unchecked, and nothing recorded which commit was actually signed. Mirror the
 * hosting lane: validate the ref first, then write app/ref/resolved-commit into
 * the job summary.
 */
test("root AAB lane validates the dispatch ref and records build provenance", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const validateAt = yml.indexOf("Validate app ref input");
  const checkoutAt = yml.indexOf("Checkout app sources");
  assert.ok(validateAt !== -1, "ref validation step missing");
  assert.ok(validateAt < checkoutAt, "ref validation must precede the app checkout");
  const validateBlock = yml.slice(validateAt, validateAt + 1200);
  assert.match(validateBlock, /is empty/, "an empty ref must fail with a named error");
  assert.match(validateBlock, /unsupported characters/, "an unsafe ref must fail with a named error");
  assert.ok(validateBlock.includes("[!A-Za-z0-9._/-]"), "ref characters must be allow-listed");
  assert.match(
    validateBlock,
    /signed AAB builds may only use main/,
    "a signed build must be restricted to the app default branch (main)",
  );

  const summaryAt = yml.indexOf("GITHUB_STEP_SUMMARY");
  assert.ok(summaryAt !== -1, "job summary missing");
  const summaryStart = yml.lastIndexOf("- name: Record build provenance", summaryAt);
  assert.ok(summaryStart !== -1, "provenance summary step missing");
  const nextStepAt = yml.indexOf("- name:", summaryAt);
  const summaryBlock = yml.slice(summaryStart, nextStepAt === -1 ? summaryAt + 400 : nextStepAt);
  assert.match(summaryBlock, /rev-parse HEAD/, "the resolved commit must be recorded");
  assert.match(summaryBlock, /\| App \| Input ref \| Resolved commit \|/, "summary table header missing");
  assert.ok(summaryBlock.includes("${{ matrix.app }}"), "summary must name the app");
  assert.ok(summaryBlock.includes("APP_REF: ${{ inputs.ref }}"), "summary must record the input ref");
});

/**
 * W8-R7-F6: the AAB lane was the only secret-bearing lane without a
 * credential-free guard job, so `PRODUCTION_RUNBOOK.md` §7a's "every lane runs
 * a credential-free guard job before any secret-bearing step" was false, and
 * the §11 row listed four RELEASE_* secrets while the gate also requires
 * RELEASE_CERT_SHA256 (normalised 64-hex). Pin both the workflow shape and the
 * runbook rows so neither claim can silently diverge again.
 */
test("the AAB lane gates on a credential-free test job and the runbook matches", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const testAt = yml.indexOf("\n  test:\n");
  const buildAt = yml.indexOf("\n  build-signed-aab:\n");
  assert.ok(testAt !== -1, "credential-free test job missing");
  assert.ok(buildAt > testAt, "the signing job must follow the guard job");

  const testJob = yml.slice(testAt, buildAt);
  assert.ok(!testJob.includes("${{ secrets."), "the guard job must not receive secrets");
  for (const suite of [
    "scripts/validate-android-release-workflow.test.cjs",
    "scripts/release/check-release-secrets.test.mjs",
  ]) {
    assert.ok(testJob.includes(suite), `the guard job must run ${suite}`);
  }
  const buildJob = yml.slice(buildAt);
  assert.match(
    buildJob.slice(0, 600),
    /needs:\s*(?:\[[^\]]*\btest\b[^\]]*\]|test)/,
    "the signing job must need the guard job",
  );

  const runbook = read("PRODUCTION_RUNBOOK.md");
  const laneRow = runbook
    .split(/\r?\n/)
    .find((line) => line.startsWith("| `.github/workflows/android-release-aab.yml`"));
  assert.ok(laneRow, "runbook §7a AAB row missing");
  assert.match(laneRow, /credential-free `test` job/i, "§7a row must name the credential-free test job");

  const ciRow = runbook
    .split(/\r?\n/)
    .find((line) => line.startsWith("| `android-release-aab.yml`"));
  assert.ok(ciRow, "runbook §11 AAB row missing");
  assert.match(ciRow, /Credential-free `test` job/i, "§11 row must name the credential-free test job");
  assert.match(ciRow, /RELEASE_CERT_SHA256/, "§11 row must list the cert pin");
  assert.match(ciRow, /64[-\s]?hex/i, "§11 row must state the cert-pin normalisation");
});

test("hosting lane sets TEAM_ID, builds publish dirs, validates AASA, then deploys hosting only", () => {
  const yml = read(".github/workflows/deploy-hosting.yml");
  const teamAt = yml.indexOf("TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}");
  const validateAt = yml.indexOf("node scripts/validate-mobile-hosting.cjs");
  const deployAt = yml.indexOf("firebase deploy --config firebase.json --project burgonomics-prod --only hosting");
  assert.ok(teamAt !== -1, "TEAM_ID must be wired from secrets.APPLE_TEAM_ID");
  assert.ok(validateAt !== -1 && deployAt !== -1 && validateAt < deployAt, "validator must run before deploy");
  assert.ok(!yml.includes("validate-mobile-hosting.cjs --allow-unresolved-teamid"), "production hosting must not allow unresolved TEAMID");
  assert.ok(yml.includes("environment: production"), "approval environment missing");
});

/**
 * Round-7 finding W1-R7-F10: the hosting lane had no credential-free test job,
 * used ONE ref for two different repositories, and could be dispatched with an
 * arbitrary/empty ref. It must gate on a no-secrets job, take per-app refs
 * (default main), and record what was actually built.
 */
test("hosting lane gates on a credential-free test job and takes per-app refs", () => {
  const yml = read(".github/workflows/deploy-hosting.yml");
  const testJobAt = yml.indexOf("\n  test:\n");
  const deployJobAt = yml.indexOf("\n  deploy-hosting:\n");
  assert.ok(testJobAt !== -1, "credential-free test job missing");
  assert.ok(deployJobAt > testJobAt, "deploy job must follow the test job");
  const testJob = yml.slice(testJobAt, deployJobAt);
  assert.ok(!testJob.includes("${{ secrets."), "test job must not receive secrets");
  assert.ok(
    testJob.includes("node --test") && testJob.includes("scripts/validate-mobile-hosting.test.cjs"),
    "test job must run the hosting validator suite",
  );

  // W4-R7-F1 / W6-R7-F10: firebase-deploy-config.test.mjs proves the customer
  // shell's meta CSP is a subset of the hosting CSP by reading the checked-out
  // customer index.html. A root-only checkout made this job deterministically
  // red, so both app repos must be checked out into the sibling paths — at the
  // SAME per-app ref input the deploy job builds, so the CSP parity check reads
  // the commit that is actually shipped.
  for (const [repository, dir, refExpression] of [
    ["pandejesal/Burgonomics-App", "burgonomics-foundation-core", "${{ inputs.customer_ref || 'main' }}"],
    ["pandejesal/Burgonomics-Partner", "burgonomics-partner", "${{ inputs.partner_ref || 'main' }}"],
  ]) {
    const at = testJob.indexOf(`repository: ${repository}`);
    assert.ok(at !== -1, `test job must check out ${repository} for the CSP-parity suite`);
    const block = testJob.slice(at, at + 400);
    assert.ok(
      block.includes(`ref: ${refExpression}`),
      `${repository} test-job ref must be ${refExpression} (same input as the deploy job)`,
    );
    assert.ok(!/ref: main\n/.test(block), `${repository} test-job ref must not hardcode main`);
    assert.ok(block.includes(`path: ${dir}`), `${repository} test-job path must be ${dir}`);
    assert.ok(
      block.includes("persist-credentials: false"),
      `${repository} test-job checkout must not persist credentials`,
    );
  }
  assert.ok(
    testJob.includes("scripts/firebase-deploy-config.test.mjs"),
    "the deploy-config contract (which reads the customer checkout) must stay in the test job",
  );
  assert.ok(
    yml.slice(deployJobAt).includes("needs: test"),
    "deploy job must need the test job",
  );

  // W6-R7-F10: the test job's checkouts and the deploy job's checkouts must
  // derive from the SAME per-app input, so parity is checked on the shipped
  // commit. `|| 'main'` mirrors the input default without shadowing it.
  const deployJob = yml.slice(deployJobAt);
  for (const input of ["customer_ref", "partner_ref"]) {
    assert.ok(
      testJob.includes("${{ inputs." + input + " || 'main' }}"),
      `test job must build ${input} (with the main fallback)`,
    );
    assert.ok(
      deployJob.includes(`ref: \${{ inputs.${input} }}`),
      `deploy job must build ${input}`,
    );
  }

  // Per-app refs, both defaulting to main; the old single `ref` input is gone.
  for (const input of ["customer_ref:", "partner_ref:"]) {
    const at = yml.indexOf(`      ${input}`);
    assert.ok(at !== -1, `${input} dispatch input missing`);
    const block = yml.slice(at, at + 300);
    assert.ok(block.includes("default: main"), `${input} must default to main`);
    assert.ok(block.includes("type: string"), `${input} must be a string input`);
  }
  assert.ok(!/^ {6}ref:$/m.test(yml), "the single cross-repo ref input must not return");
  assert.ok(
    yml.includes("ref: ${{ inputs.customer_ref }}") && yml.includes("ref: ${{ inputs.partner_ref }}"),
    "each app checkout must use its own ref input",
  );
  assert.ok(
    yml.includes("rev-parse HEAD") && yml.includes("GITHUB_STEP_SUMMARY"),
    "the resolved commit ids must be recorded in the job summary",
  );
});

/**
 * W6-R7-F14: `concurrency.group: android-release-aab-${{ inputs.app }}` let an
 * `app=both` run and an `app=customer` run proceed at the same time and sign
 * the same app twice. The group must be lane-wide (no input interpolation) and
 * must never cancel an in-flight signing run.
 */
test("the AAB lane serialises the whole release lane, not one app value", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const group = /^concurrency:\n(?:.*\n)*?\s+group:\s*(\S+)/m.exec(yml)?.[1] ?? "";
  assert.ok(group, "concurrency.group missing");
  assert.doesNotMatch(group, /inputs\.app/, `concurrency.group must not interpolate inputs.app: ${group}`);
  assert.match(group, /^android-release-aab$/, `concurrency.group must be the fixed lane name: ${group}`);
  assert.match(yml, /cancel-in-progress:\s*false/, "a release run must never be cancelled mid-signing");
  assert.match(yml, /^\s{2}queue:\s*max\s*$/m, "queued release runs must be retained (concurrency.queue: max)");
});

test("the AAB signing job requires the exact default branch before checkout", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const buildAt = yml.indexOf("\n  build-signed-aab:\n");
  assert.ok(buildAt !== -1, "build-signed-aab job missing");
  const nextJobAt = yml.slice(buildAt + 1).search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  const job = nextJobAt === -1 ? yml.slice(buildAt) : yml.slice(buildAt, buildAt + 1 + nextJobAt);
  assert.match(
    job,
    /^ {4}if:\s*(?:\$\{\{\s*)?github\.ref\s*==\s*format\('refs\/heads\/\{0\}',\s*github\.event\.repository\.default_branch\)(?:\s*\}\})?\s*$/m,
    "signing job must require the exact default branch at job level",
  );
  const stepsAt = job.indexOf("    steps:\n");
  assert.ok(stepsAt !== -1, "signing job steps missing");
  const steps = job.slice(stepsAt);
  const preflightAt = steps.indexOf("Require exact default-branch ref (pre-checkout preflight)");
  const checkoutAt = steps.indexOf("uses: actions/checkout@");
  assert.ok(preflightAt !== -1, "exact-ref preflight step missing");
  assert.ok(checkoutAt !== -1 && preflightAt < checkoutAt, "exact-ref preflight must be the first step before checkout");
  const between = steps.slice(0, checkoutAt);
  assert.doesNotMatch(between, /uses:\s*actions\/checkout@/, "no checkout may precede the preflight");
  const preflightBlock = steps.slice(preflightAt, steps.indexOf("\n      - ", preflightAt));
  assert.match(preflightBlock, /ACTUAL_REF:\s*\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(
    preflightBlock,
    /EXPECTED_REF:\s*\$\{\{\s*format\('refs\/heads\/\{0\}',\s*github\.event\.repository\.default_branch\)\s*\}\}/,
  );
  assert.match(preflightBlock, /\[ "\$\{ACTUAL_REF\}" != "\$\{EXPECTED_REF\}" \]/);
  assert.match(preflightBlock, /exit 1/);
});

/**
 * W4-R2-F4: the customer app repo enforces `npm ci --ignore-scripts` in its own
 * CI, but the root lanes that install the app repos (web E2E, the pinned
 * customer-harness gate, the signed-AAB lane) ran plain `npm ci` / `npm install`
 * — so a dependency postinstall executed on a runner that holds release secrets.
 * Every project install in those lanes must pass --ignore-scripts. A global CLI
 * install is not a project install and is exempt (it is pinned separately).
 */
const APP_INSTALL_WORKFLOWS = [
  ".github/workflows/web-e2e.yml",
  ".github/workflows/customer-emulator-harness-gate.yml",
  ".github/workflows/android-release-aab.yml",
  // W5-R2-F3 / W5-R7-F1: the hosting lane installs BOTH app repos on a runner
  // that holds the Firebase service account and APPLE_TEAM_ID.
  ".github/workflows/deploy-hosting.yml",
];

function bareNpmInstallProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*#/.test(line)) return;
    for (const match of line.matchAll(/\bnpm\s+(ci|install|i)\b([^\n]*)/g)) {
      const rest = match[2] ?? "";
      if (/--ignore-scripts\b/.test(rest)) continue;
      if (/--global\b|(?:^|\s)-g(?:\s|$)/.test(rest)) continue;
      problems.push(
        `${name}:${index + 1} bare npm ${match[1]} runs dependency lifecycle scripts: ${line.trim().slice(0, 160)}`,
      );
    }
  });
  return problems;
}

test("app-repo installs in root lanes never execute dependency lifecycle scripts", () => {
  const problems = APP_INSTALL_WORKFLOWS.flatMap((rel) => bareNpmInstallProblems(rel, read(rel)));
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: the hosting lane's --legacy-peer-deps install still needs --ignore-scripts", () => {
  const yml = read(".github/workflows/deploy-hosting.yml");
  // Both app installs are project installs (not a global CLI), so both must
  // suppress dependency lifecycle scripts; the customer one also carries
  // --legacy-peer-deps, which must not be read as an exemption.
  const installs = yml.split(/\r?\n/).filter((line) => /\bnpm\s+ci\b/.test(line));
  assert.ok(installs.length >= 2, "expected both app-repo installs in the hosting lane");
  for (const line of installs) {
    assert.match(line, /--ignore-scripts/, `hosting install lacks --ignore-scripts: ${line.trim()}`);
  }
  assert.equal(
    bareNpmInstallProblems("fixture.yml", "        run: npm ci --legacy-peer-deps").length,
    1,
    "a --legacy-peer-deps install without --ignore-scripts must be rejected",
  );
});

test("REGRESSION: a bare npm ci / npm install in an app-install lane is rejected", () => {
  const doc = [
    "      - name: Install customer app dependencies",
    "        run: npm ci",
    "        working-directory: burgonomics-foundation-core",
    "      - run: npm install --prefix \"$RUNNER_TEMP/ci-tool\" firebase-tools@15.34.2",
  ].join("\n");
  assert.equal(bareNpmInstallProblems("fixture.yml", doc).length, 2);
  // The global CLI install is exempt from the project-install rule (it still
  // carries --ignore-scripts on every real workflow invocation).
  assert.deepEqual(
    bareNpmInstallProblems("fixture.yml", "        run: npm install --global firebase-tools@15.34.2 --ignore-scripts"),
    [],
  );
  assert.deepEqual(
    bareNpmInstallProblems("fixture.yml", "        run: npm ci --ignore-scripts"),
    [],
  );
});

/**
 * W4-R7-F2 / F4: the reference docs must describe the shipped support-ticket
 * schema (`assignedTo.tier` on the branch -> brand_support -> developer_team
 * ladder, `attachments`) and the canonical custom-claim roles. The old text
 * invented `currentAssignee.tier`, `under_review`, `photoUrls`,
 * `escalationHistory` and roles (`branch_manager`, `kitchen_staff`, `cashier`)
 * that the backend never writes as claims.
 */
const CANONICAL_CLAIM_ROLES = [
  "brand_owner",
  "developer",
  "support",
  "regional_manager",
  "branch_owner",
  "branch_staff",
  "driver",
  "customer",
];
const TICKET_FICTIONS = [
  "currentAssignee",
  "under_review",
  "photoUrls",
  "escalationHistory",
  "support_team",
  "branch_manager",
];

test("ticketing docs describe the real support_tickets schema and tier ladder", () => {
  const firestoreSchema = read("references/firestore_schema.md");
  const blockAt = firestoreSchema.indexOf("### `support_tickets/{ticketId}`");
  assert.ok(blockAt !== -1, "firestore_schema.md must document support_tickets");
  const block = firestoreSchema.slice(blockAt, firestoreSchema.indexOf("\n### ", blockAt + 10));
  for (const field of ["assignedTo", "tier:", "attachments", "brand_support", "developer_team", "timeline"]) {
    assert.ok(block.includes(field), `support_tickets schema must include ${field}`);
  }
  for (const fiction of TICKET_FICTIONS) {
    assert.ok(!block.includes(fiction), `support_tickets schema still names ${fiction}`);
  }

  const ticketing = read("references/ticketing.md");
  for (const token of ["assignedTo.tier", "brand_support", "developer_team", "ticketInactivityReminder"]) {
    assert.ok(ticketing.includes(token), `ticketing.md must name ${token}`);
  }
  for (const fiction of TICKET_FICTIONS) {
    assert.ok(!ticketing.includes(fiction), `ticketing.md still names ${fiction}`);
  }
});

/**
 * W8-R7-F2: `stages/03_auth_roles/CONTEXT.md` and `stages/11_users/CONTEXT.md`
 * presented `branch_manager` / `kitchen_staff` / `support_agent` as the claims
 * the partner app sets, and declared phantom outputs
 * `functions/src/auth/claims.ts` and `functions/src/auth/setCustomClaims.ts`.
 * The backend writes canonical claims only (`functions/src/modules/auth/
 * claimsManager.ts`). Alias words may appear only next to an alias/display/
 * never-stored marker, and any claims file a stage declares must exist.
 */
const STAGE_CLAIM_ALIASES = ["branch_manager", "kitchen_staff", "support_agent", "cashier"];

function stageClaimAliasProblems(name, text) {
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const alias = STAGE_CLAIM_ALIASES.find((token) => new RegExp(`\\b${token}\\b`).test(line));
    if (alias && !/\balias(?:es)?\b|display|normaliz|never stored|not a claim/i.test(line)) {
      problems.push(`${name}:${index + 1} presents ${alias} as a claim value: ${line.trim().slice(0, 160)}`);
    }
    if (!/\bclaims?\b/i.test(line)) return;
    for (const match of line.matchAll(/(?:^|[\s`(])(functions\/src\/[A-Za-z0-9_./-]+\.[cm]?ts)/g)) {
      if (!fs.existsSync(path.join(ROOT, match[1]))) {
        problems.push(`${name}:${index + 1} declares a claims output that does not exist: ${match[1]}`);
      }
    }
  });
  return problems;
}

test("stage contracts use canonical claim roles and only real claims outputs", () => {
  const stages = fs
    .readdirSync(path.join(ROOT, "stages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `stages/${entry.name}/CONTEXT.md`)
    .filter((rel) => fs.existsSync(path.join(ROOT, rel)));
  assert.ok(stages.length > 0, "no stage contracts found");

  const problems = stages.flatMap((rel) => stageClaimAliasProblems(rel, read(rel)));
  assert.deepEqual(problems, [], problems.join("\n"));

  for (const doc of ["stages/03_auth_roles/CONTEXT.md", "stages/11_users/CONTEXT.md"]) {
    const text = read(doc);
    for (const role of CANONICAL_CLAIM_ROLES) {
      assert.ok(text.includes(`\`${role}\``), `${doc} must name canonical role ${role}`);
    }
    assert.ok(
      text.includes("functions/src/modules/auth/claimsManager.ts"),
      `${doc} must point at the real claims manager`,
    );
    assert.ok(!/functions\/src\/auth\//.test(text), `${doc} must not point at the phantom functions/src/auth/ tree`);
  }
});

test("REGRESSION: a stage contract storing an alias as a claim fails the guard", () => {
  const stale = [
    "   - Role selection dropdown (`branch_manager`, `kitchen_staff`, `support_agent`)",
    "- `functions/src/auth/claims.ts`",
  ].join("\n");
  const problems = stageClaimAliasProblems("stages/fixture/CONTEXT.md", stale);
  assert.ok(problems.some((p) => /branch_manager as a claim value/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /does not exist: functions\/src\/auth\/claims\.ts/.test(p)), problems.join("\n"));
});

test("backend upgrade spec names the canonical claim roles, aliases only as aliases", () => {
  const doc = read("references/backend_upgrade_spec.md");
  for (const role of CANONICAL_CLAIM_ROLES) {
    assert.ok(doc.includes(role), `backend_upgrade_spec.md must name canonical role ${role}`);
  }
  for (const line of doc.split(/\r?\n/)) {
    if (!/\b(branch_manager|kitchen_staff|cashier)\b/.test(line)) continue;
    assert.match(
      line,
      /alias|normaliz|never stored/i,
      `a stale claim name is presented as current: ${line.trim().slice(0, 160)}`,
    );
  }
});

/**
 * W5-R7-F6: `references/firestore_schema.md` calls itself the single source of
 * truth but listed a fraction of `firestore.rules`, presented the legacy
 * `branches.petpooja` credential map as current (production runs
 * BRANCH_SECRETS_STRICT=true and reads `branch_secrets/{branchId}`), and
 * omitted `driver` from the users role union.
 */
test("firestore schema names the real collections, the legacy vendor map and every claim role", () => {
  const schema = read("references/firestore_schema.md");

  for (const collection of [
    "branch_secrets",
    "rate_limits",
    "settlement_payments",
    "coupon_redemptions",
    "account_pii_anonymisation",
    "petpooja_sync_logs",
    "petpooja_webhook_replays",
    "dispatch_order_map",
    "order_ratings",
    "admin_stores",
  ]) {
    assert.ok(schema.includes(collection), `firestore_schema.md must list ${collection}`);
  }

  const branchBlock = schema.slice(
    schema.indexOf("### `branches/{branchId}`"),
    schema.indexOf("\n### `products/{productId}`"),
  );
  assert.ok(branchBlock.length > 0, "branches schema block missing");
  assert.match(
    branchBlock,
    /LEGACY[\s\S]{0,700}petpooja\??:\s*\{/i,
    "branches.petpooja must be marked LEGACY next to the field",
  );
  assert.ok(
    branchBlock.includes("branch_secrets/{branchId}"),
    "branches schema must name the canonical branch_secrets/{branchId} binding",
  );

  const usersBlock = schema.slice(schema.indexOf("### `users/{uid}`"), schema.indexOf("\n### `orders/{orderId}`"));
  assert.match(usersBlock, /role:[^\n]*'driver'/, "users.role union must include driver");
  for (const role of CANONICAL_CLAIM_ROLES) {
    assert.ok(usersBlock.includes(`'${role}'`), `users.role union must include ${role}`);
  }
});

/**
 * W9-R2-O1: the two root checkouts in `deploy-hosting.yml` (the guard job and
 * the deploy job) were the only `actions/checkout` steps in the root workflows
 * without `with: persist-credentials: false`, unlike every app checkout — the
 * GitHub token stayed in the runner's git config for the whole secret-bearing
 * job. Root jobs get the same treatment: a job that only reads the repository
 * never needs a persisted credential.
 */
function checkoutStepBlocks(text) {
  const blocks = [];
  let current = null;
  let indent = -1;
  for (const line of text.split("\n")) {
    const item = /^(\s*)-\s/.exec(line);
    if (item) {
      const itemIndent = item[1].length;
      if (current && itemIndent > indent) {
        current.push(line);
        continue;
      }
      if (current) blocks.push(current.join("\n"));
      current = [line];
      indent = itemIndent;
      continue;
    }
    if (current) current.push(line);
  }
  if (current) blocks.push(current.join("\n"));
  return blocks;
}

function workflowsMissingPersistCredentials(root) {
  const dir = path.join(root, ".github", "workflows");
  const workflows = fs.readdirSync(dir).filter((name) => name.endsWith(".yml"));
  const problems = [];
  let checkouts = 0;
  for (const name of workflows) {
    const text = fs.readFileSync(path.join(dir, name), "utf8").replace(/\r\n?/g, "\n");
    for (const block of checkoutStepBlocks(text)) {
      if (!/uses:\s*actions\/checkout@/.test(block)) continue;
      checkouts += 1;
      if (!/persist-credentials:\s*false/.test(block)) {
        problems.push(`${name}: an actions/checkout step does not set persist-credentials: false`);
      }
    }
  }
  return { problems, checkouts };
}

test("every actions/checkout in the root workflows refuses to persist credentials", () => {
  const { problems, checkouts } = workflowsMissingPersistCredentials(ROOT);
  assert.ok(checkouts >= 20, `expected the root workflow checkouts, found ${checkouts}`);
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("REGRESSION: a root checkout without persist-credentials: false is rejected", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "root-checkout-"));
  try {
    fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".github", "workflows", "fixture.yml"),
      [
        "jobs:",
        "  test:",
        "    steps:",
        "      - name: Checkout",
        "        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
        "",
      ].join("\n"),
    );
    const { problems } = workflowsMissingPersistCredentials(dir);
    assert.equal(problems.length, 1, problems.join("\n"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * 2026-12-21: Firebase Phone Auth rejects the Capacitor WebView's default
 * https://localhost origin. The customer leg patches the generated
 * android/app/src/main/assets/capacitor.config.json to the authorized
 * production host after cap sync, before signing; the step is matrix-scoped to
 * customer, so the partner leg (whose app has no such constraint) never runs it.
 */
test("root AAB lane applies the production Android WebView origin for the customer only", () => {
  const yml = read(".github/workflows/android-release-aab.yml");
  const problems = releaseGateProblems(yml, {
    needle: "node scripts/apply-android-origin.mjs",
    app: "customer",
    after: "npm run cap:sync:android",
    before: "./gradlew bundleRelease",
  });
  assert.deepEqual(problems, [], problems.join("\n"));

  const at = yml.indexOf("node scripts/apply-android-origin.mjs");
  assert.ok(at !== -1, "the origin step is missing");
  assert.equal(
    yml.indexOf("node scripts/apply-android-origin.mjs", at + 1),
    -1,
    "exactly one origin step: a second one could run for the partner app",
  );
});

test("REGRESSION: an unscoped or misplaced origin step is rejected", () => {
  const fixture = [
    "      - name: Set Android WebView origin",
    "        run: node scripts/apply-android-origin.mjs",
    "        working-directory: ${{ matrix.path }}",
    "",
  ].join("\n");
  const problems = releaseGateProblems(fixture, {
    needle: "node scripts/apply-android-origin.mjs",
    app: "customer",
    after: "npm run cap:sync:android",
    before: "./gradlew bundleRelease",
  });
  assert.ok(problems.some((problem) => /scoped to matrix\.app/.test(problem)), problems.join("\n"));
  assert.ok(problems.some((problem) => /must run after/.test(problem)), problems.join("\n"));
  assert.ok(problems.some((problem) => /must run before/.test(problem)), problems.join("\n"));
});

