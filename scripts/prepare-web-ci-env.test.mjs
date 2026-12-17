/**
 * Contract for the committed, non-secret web E2E env fixture.
 *
 * The web-e2e lane builds both apps with `--mode staging` on a runner with no
 * developer `.env`. Without a fixture the apps fail closed at module load and
 * every public-route test times out; with a real `.env` copied in, the same
 * tests would be a credential leak. These checks prove both halves of the fix:
 * the workflow generates for both apps before either build, and the generator
 * writes only deliberately non-live values without ever reading an existing
 * `.env`.
 *
 * Run: node --test scripts/prepare-web-ci-env.test.mjs
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SCRIPT_REL = "scripts/prepare-web-ci-env.mjs";
const SCRIPT = path.join(ROOT, SCRIPT_REL);
const WORKFLOW = readFileSync(path.join(ROOT, ".github/workflows/web-e2e.yml"), "utf8")
  .replace(/\r\n?/g, "\n")
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");
const APPS = ["burgonomics-foundation-core", "burgonomics-partner"];
const CANARY = "CANARY_WEB_CI_ENV_MUST_NOT_BE_COPIED";

function runGenerator(script, targetDirectory, cwd = ROOT, { args = [], env = {} } = {}) {
  return spawnSync(process.execPath, [script, targetDirectory, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CI: "", ...env },
  });
}

function readFixture(directory) {
  return {
    ".env": readFileSync(path.join(directory, ".env"), "utf8"),
    ".env.staging": readFileSync(path.join(directory, ".env.staging"), "utf8"),
  };
}

function scratchDirectory() {
  return mkdtempSync(path.join(os.tmpdir(), "web-ci-env-contract-"));
}

/**
 * A scratch checkout root with one allowed app dir, so a positive run uses the
 * same relative target the workflow passes. Absolute scratch paths are only
 * used by the negative "no absolute targets" check.
 */
function scratchApp() {
  const root = scratchDirectory();
  const appDir = path.join(root, APPS[0]);
  mkdirSync(appDir);
  return { root, appDir };
}

test("web-e2e workflow generates a fixture for both apps before either staging build", () => {
  const calls = APPS.map((app) => `run: node ${SCRIPT_REL} ${app}`);
  for (const call of calls) {
    assert.equal(
      WORKFLOW.split(call).length - 1,
      1,
      `workflow must invoke the generator exactly once with: ${call}`,
    );
  }

  const builds = APPS.map(
    (app) =>
      `run: npm run build -- --mode staging\n        working-directory: ${app}`,
  );
  for (const build of builds) {
    assert.ok(WORKFLOW.includes(build), `missing staging build step: ${build}`);
  }

  for (let index = 0; index < APPS.length; index += 1) {
    const generatedAt = WORKFLOW.indexOf(calls[index]);
    assert.ok(generatedAt > -1, `${APPS[index]} fixture step is missing`);
    for (const build of builds) {
      const buildAt = WORKFLOW.indexOf(build);
      assert.ok(buildAt > -1);
      assert.ok(
        generatedAt < buildAt,
        `${APPS[index]} fixture must be generated before ${build}`,
      );
    }
  }
});

test("fixture is SDK-shaped but cannot reach a live project, key or endpoint", () => {
  const { root, appDir } = scratchApp();
  try {
    const result = runGenerator(SCRIPT, APPS[0], root, { env: { CI: "true" } });
    assert.equal(result.status, 0, `generator failed: ${result.stderr}`);

    const files = readFixture(appDir);
    assert.equal(files[".env"], files[".env.staging"]);
    const values = Object.fromEntries(
      files[".env"]
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    );

    const expected = {
      VITE_APP_ENV: "staging",
      VITE_FIREBASE_AUTH_DOMAIN: "ci-web.invalid",
      VITE_FIREBASE_PROJECT_ID: "ci-web",
      VITE_FIREBASE_STORAGE_BUCKET: "ci-web.invalid",
      VITE_FIREBASE_MESSAGING_SENDER_ID: "1234567890",
      VITE_FIREBASE_APP_ID: "1:1234567890:web:abcdef123456",
      VITE_RAZORPAY_KEY_ID: "rzp_test_ci_compile_only",
      VITE_PUSH_ENABLED: "false",
      VITE_FCM_ENABLED: "false",
    };
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(values[key], value, `${key} is not the committed fake value`);
    }
    for (const key of [
      "VITE_API_BASE_URL",
      "VITE_API_BASE",
      "VITE_FUNCTIONS_API_URL",
      "VITE_PAYMENTS_API_BASE_URL",
    ]) {
      assert.equal(values[key], "https://ci-web.invalid/api", `${key} is not the fake API base`);
    }
    assert.match(values.VITE_FIREBASE_API_KEY, /^A/);
    assert.equal(values.VITE_FIREBASE_API_KEY.length, 39);

    const forbidden = [
      /rzp_live_/i,
      /burgonomics-[a-z0-9]+/i,
      /^AIza/im,
      /cloudfunctions\.net/i,
      /\.firebaseapp\.com|\.firebasestorage\.app/i,
    ];
    for (const text of Object.values(files)) {
      for (const pattern of forbidden) {
        assert.doesNotMatch(text, pattern, `fixture contains a live-looking value: ${pattern}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generator never reads an existing .env and never echoes it", () => {
  const source = readFileSync(SCRIPT, "utf8");
  assert.doesNotMatch(
    source,
    /readFile|readFileSync|createReadStream|dotenv/i,
    "the generator must not read a developer .env",
  );
  // The only ambient variable it may consult is CI (the write guard). Any other
  // process.env read could pull a developer secret into the fixture.
  const ambient = [...source.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(ambient)], ["CI"], "the generator must only read process.env.CI");

  const { root, appDir } = scratchApp();
  try {
    // A pre-existing .env is a canary: if the generator read it, the secret
    // would land in either output file or in the step's stdout/stderr.
    const canary = `${CANARY}=${CANARY}\n`;
    writeFileSync(path.join(appDir, ".env"), canary, "utf8");
    writeFileSync(path.join(appDir, ".env.staging"), canary, "utf8");

    const result = runGenerator(SCRIPT, APPS[0], root, { env: { CI: "true" } });
    assert.equal(result.status, 0, `generator failed: ${result.stderr}`);
    assert.ok(!result.stdout.includes(CANARY));
    assert.ok(!result.stderr.includes(CANARY));
    for (const text of Object.values(readFixture(appDir))) {
      assert.ok(!text.includes(CANARY), "generator copied an existing .env value");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generator fails closed for a live key, a real id or any non-allowlisted value", () => {
  const source = readFileSync(SCRIPT, "utf8");
  const { root, appDir } = scratchApp();
  try {
    const liveKey = source.replace(
      '"rzp_test_ci_compile_only"',
      '"rzp_live_injected_for_contract_test"',
    );
    const realProject = source.replace(
      'VITE_FIREBASE_PROJECT_ID: "ci-web"',
      'VITE_FIREBASE_PROJECT_ID: "burgonomics-7faa8"',
    );
    const arbitraryProject = source.replace(
      'VITE_FIREBASE_PROJECT_ID: "ci-web"',
      'VITE_FIREBASE_PROJECT_ID: "my-prod-123"',
    );
    assert.notEqual(liveKey, source, "live-key injection did not match the fixture");
    assert.notEqual(realProject, source, "project-id injection did not match the fixture");
    assert.notEqual(arbitraryProject, source, "arbitrary-id injection did not match the fixture");

    for (const [label, variant] of [
      ["live Razorpay key", liveKey],
      ["real project id", realProject],
      ["arbitrary prod project id", arbitraryProject],
    ]) {
      const script = path.join(root, `${label.replace(/\W+/g, "-")}.mjs`);
      writeFileSync(script, variant, "utf8");
      const result = runGenerator(script, APPS[0], root);
      assert.equal(result.status, 1, `${label} must fail closed`);
      assert.match(result.stderr, /Refusing to write/);
      // Validation runs before any write: a bad value leaves no fixture at all.
      assert.equal(existsSync(path.join(appDir, ".env")), false);
      assert.equal(existsSync(path.join(appDir, ".env.staging")), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generator only accepts the two known app dirs, never an escape or absolute path", () => {
  const { root, appDir } = scratchApp();
  try {
    const absoluteTarget = appDir;
    const colonTarget = String.raw`C:\Users\someone\my-app`;
    const escapes = [
      "../burgonomics-partner",
      "burgonomics-foundation-core/../burgonomics-partner",
      "..\\burgonomics-partner",
    ];
    const targets = [absoluteTarget, colonTarget, "some-other-app", ...escapes];

    for (const target of targets) {
      const result = runGenerator(SCRIPT, target, root);
      assert.equal(result.status, 1, `target must be rejected: ${target}`);
      assert.match(result.stderr, /Refusing unknown target/);
    }

    // The absolute target was a real, writable directory: rejection happened
    // before any write, so it stayed untouched.
    assert.equal(existsSync(path.join(appDir, ".env")), false);
    assert.equal(existsSync(path.join(appDir, ".env.staging")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: outside CI the generator refuses to overwrite a real checkout's .env", () => {
  const { root, appDir } = scratchApp();
  try {
    // A developer checkout: these files are real configuration, not fixtures.
    const realEnv = "VITE_FIREBASE_PROJECT_ID=burgonomics-7faa8\n";
    writeFileSync(path.join(appDir, ".env"), realEnv, "utf8");
    writeFileSync(path.join(appDir, ".env.staging"), realEnv, "utf8");

    const refused = runGenerator(SCRIPT, APPS[0], root);
    assert.equal(refused.status, 1, "a non-CI run must refuse to write");
    assert.match(refused.stderr, /outside CI/);
    assert.match(refused.stderr, /CI=true|--force/);
    // Nothing was overwritten.
    assert.equal(readFileSync(path.join(appDir, ".env"), "utf8"), realEnv);
    assert.equal(readFileSync(path.join(appDir, ".env.staging"), "utf8"), realEnv);
    assert.equal(existsSync(path.join(appDir, ".env")), true);

    // An explicit --force is the deliberate local opt-in and reports the key
    // names it overwrote (never the values).
    const forced = runGenerator(SCRIPT, APPS[0], root, { args: ["--force"] });
    assert.equal(forced.status, 0, `--force run failed: ${forced.stderr}`);
    assert.match(forced.stdout, /Overwrote burgonomics-foundation-core\/\.env/);
    assert.match(forced.stdout, /Overwritten keys: VITE_APP_ENV/);
    assert.ok(!forced.stdout.includes("burgonomics-7faa8"), "must not echo an overwritten value");
    assert.match(readFileSync(path.join(appDir, ".env"), "utf8"), /VITE_APP_ENV=staging/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

