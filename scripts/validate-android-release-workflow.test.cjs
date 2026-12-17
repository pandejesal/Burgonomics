"use strict";
// Static pins for the ROOT signed-AAB lane + hosting lane (2026-12-16).
// Text-order assertions only (no YAML dependency at the root): the
// prepare-native-config injection must precede cap:sync, the version bump
// and cert verification must bracket signing/upload, and the hosting lane
// must set TEAM_ID and run the AASA validator before deploying.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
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
  const certAt = yml.indexOf("RELEASE_CERT_SHA256: ${{ secrets.RELEASE_CERT_SHA256 }}");
  const verifyAt = yml.indexOf("bash scripts/verify-release-cert.sh");
  const uploadAt = yml.indexOf("actions/upload-artifact@");
  assert.ok(certAt !== -1 && gradleAt !== -1 && certAt < gradleAt + 2000, "cert pin must reach the Gradle step env");
  assert.ok(verifyAt !== -1 && verifyAt < uploadAt, "cert verification must precede upload");
  assert.ok(yml.includes("chmod +x gradlew"), "gradlew chmod missing");
  assert.ok(yml.includes("timeout-minutes: 60"), "bounded 60m job timeout missing");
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
  assert.ok(
    yml.slice(deployJobAt).includes("needs: test"),
    "deploy job must need the test job",
  );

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

