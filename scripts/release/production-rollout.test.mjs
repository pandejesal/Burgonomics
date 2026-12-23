import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  adcCandidatePaths,
  auditEnvSwapState,
  auditOwnerAcceptances,
  auditProductionRollout,
  isTruthyEnv,
  OWNER_ACCEPTANCE_SCHEMA_VERSION,
  otpSecretProblems,
  parseEnvText,
  parseLegalFactMissingSections,
  petpoojaEnvGateProblems,
  providerBaseUrlProblems,
  REPO_ROOT,
  requireAdc,
  reservedEnvKeyProblems,
  verifyStoreSurface,
} from "./production-rollout.mjs";

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function makeValidFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "burgonomics-rollout-"));
  const api = "https://asia-south1-burgonomics-prod.cloudfunctions.net/api";
  const commonClient = [
    "VITE_APP_ENV=production",
    "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
    "VITE_FIREBASE_API_KEY=AIzaSyFixturePublicWebKey01234567890123",
    "VITE_FIREBASE_AUTH_DOMAIN=burgonomics-prod.firebaseapp.com",
    "VITE_FIREBASE_STORAGE_BUCKET=burgonomics-prod.firebasestorage.app",
    "VITE_FIREBASE_MESSAGING_SENDER_ID=411634422858",
    "VITE_FIREBASE_APP_ID=1:411634422858:web:abcdef0000000000000001",
    `VITE_API_BASE_URL=${api}`,
    `VITE_PAYMENTS_API_BASE_URL=${api}/payments`,
  ];
  // The Partner app reads VITE_FUNCTIONS_API_URL + VITE_API_BASE, never the
  // Customer's VITE_API_BASE_URL/VITE_PAYMENTS_API_BASE_URL.
  const partnerClient = [
    "VITE_APP_ENV=production",
    "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
    "VITE_FIREBASE_API_KEY=AIzaSyFixturePublicWebKey01234567890123",
    "VITE_FIREBASE_AUTH_DOMAIN=burgonomics-prod.firebaseapp.com",
    "VITE_FIREBASE_STORAGE_BUCKET=burgonomics-prod.firebasestorage.app",
    "VITE_FIREBASE_MESSAGING_SENDER_ID=411634422858",
    "VITE_FIREBASE_APP_ID=1:411634422858:web:abcdef0000000000000002",
    `VITE_FUNCTIONS_API_URL=${api}`,
    `VITE_API_BASE=${api}`,
  ];
  write(
    path.join(root, "functions/.env.burgonomics-prod"),
    [
      "BURGONOMICS_ENV=production",
      "BRANCH_SECRETS_STRICT=true",
      "PETPOOJA_ONLY=false",
      "RAZORPAY_KEY_ID=rzp_live_TestKey123456",
      "RAZORPAY_KEY_SECRET=live-secret-value",
      "RAZORPAY_WEBHOOK_SECRET=live-webhook-secret",
      "OTP_HMAC_SECRET=0123456789abcdef0123456789abcdef",
      "PETPOOJA_ENABLED=true",
      "PETPOOJA_STOCK_PUSH_ENABLED=false",
      "PETPOOJA_APP_KEY=app-key",
      "PETPOOJA_APP_SECRET=app-secret",
      "PETPOOJA_ACCESS_TOKEN=access-token",
      "PETPOOJA_WEBHOOK_SECRET=webhook-secret",
      "PETPOOJA_MENU_URL=https://pponlineordercb.petpooja.com/mapped_restaurant_menus",
      "PETPOOJA_ORDER_URL=https://pponlineordercb.petpooja.com/save_order",
      "PETPOOJA_CANCEL_URL=https://pponlineordercb.petpooja.com/update_order_status",
      "MOCK_PAYMENT_GATEWAY=false",
    ].join("\n"),
  );
  write(
    path.join(root, "burgonomics-foundation-core/.env.production.local"),
    [...commonClient, "VITE_RAZORPAY_KEY_ID=rzp_live_TestKey123456"].join("\n"),
  );
  write(path.join(root, "burgonomics-partner/.env.production.local"), partnerClient.join("\n"));
  write(
    path.join(root, "burgonomics-foundation-core/android/app/google-services.json"),
    JSON.stringify({
      project_info: { project_id: "burgonomics-prod" },
      client: [{ client_info: { android_client_info: { package_name: "com.burgonomics" } } }],
    }),
  );
  write(
    path.join(root, "burgonomics-partner/android/app/google-services.json"),
    JSON.stringify({
      project_info: { project_id: "burgonomics-prod" },
      client: [{ client_info: { android_client_info: { package_name: "com.burgonomics.partner" } } }],
    }),
  );
  write(
    path.join(root, "burgonomics-foundation-core/ios/App/App/GoogleService-Info.plist"),
    "<plist><dict><key>BUNDLE_ID</key><string>com.burgonomics</string><key>PROJECT_ID</key><string>burgonomics-prod</string></dict></plist>",
  );
  write(
    path.join(root, "burgonomics-partner/ios/App/App/GoogleService-Info.plist"),
    "<plist><dict><key>BUNDLE_ID</key><string>com.burgonomics.partner</string><key>PROJECT_ID</key><string>burgonomics-prod</string></dict></plist>",
  );
  write(
    path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
    "**Status today: 0 facts missing, 1 facts unverified (0 release-blocking).**\n",
  );
  return root;
}

test("parseEnvText handles comments, blank lines, export and quotes", () => {
  const problems = [];
  const values = parseEnvText(
    'A=1\r\n# comment\nexport B="two words"\nC=\'three\'\nD=unquoted # comment\nE="hash # kept"\nF=no-space#truncated\n',
    problems,
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(values, {
    A: "1",
    B: "two words",
    C: "three",
    D: "unquoted",
    E: "hash # kept",
    F: "no-space",
  });
});

test("parseEnvText reports unparseable non-comment lines instead of silently ignoring them", () => {
  const problems = [];
  const values = parseEnvText("GOOD=1\nnot a dotenv line\nBAREFOO\n", problems);
  assert.deepEqual(values, { GOOD: "1" });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /line 2/);
  assert.match(problems[1], /line 3/);
  // The line itself may hold a secret: only the line number is reported.
  assert.ok(problems.every((problem) => !problem.includes("not a dotenv line")));
});

test("parseEnvText reads a quoted value across lines like dotenv, and flags an unterminated one", () => {
  const problems = [];
  const values = parseEnvText('PEM="line one\nline two"\nNEXT=ok\n', problems);
  assert.deepEqual(problems, []);
  assert.equal(values.PEM, "line one\nline two");
  assert.equal(values.NEXT, "ok");

  const broken = [];
  parseEnvText('BROKEN="never closed\n', broken);
  assert.equal(broken.length, 1);
  assert.match(broken[0], /unterminated/);
});

test("REGRESSION: export PETPOOJA_ONLY=true is parsed and blocks the full rollout", () => {
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) => text.replace("PETPOOJA_ONLY=false", "export PETPOOJA_ONLY=true"));
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((problem) => problem.includes("PETPOOJA_ONLY=true")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: an unparseable line in the production profile blocks the preflight", () => {
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) => `${text}\nthis line is not a dotenv assignment\n`);
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some(
        (problem) => problem.includes("functions/.env.burgonomics-prod") && problem.includes("not a KEY=value"),
      ),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: ALLOW_LEGACY_CLAIM_ADMIN truthy values are refused in the production profile", () => {
  for (const value of ["true", "TRUE", "1", "yes", "on", " On "]) {
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => `${text}\nALLOW_LEGACY_CLAIM_ADMIN=${value}\n`);
      const result = auditProductionRollout(root);
      assert.equal(result.ok, false, `${JSON.stringify(value)} must fail`);
      assert.ok(
        result.problems.some((problem) => problem.includes("ALLOW_LEGACY_CLAIM_ADMIN")),
        `${JSON.stringify(value)}: ${result.problems.join("\n")}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  for (const value of ["false", "0", "no", "off", ""]) {
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => `${text}\nALLOW_LEGACY_CLAIM_ADMIN=${value}\n`);
      const result = auditProductionRollout(root);
      assert.deepEqual(result.problems, [], `${JSON.stringify(value)} must be accepted as disabled`);
      assert.equal(result.ok, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("REGRESSION: reserved env prefixes in the production profile fail the preflight", () => {
  // firebase-tools 15.34.2 refuses an env file assigning X_GOOGLE_*, FIREBASE_*,
  // EXT_* or KIT_*; the runtime supplies the project/region itself.
  for (const key of ["FIREBASE_PROJECT_ID", "FIREBASE_REGION", "X_GOOGLE_ANALYTICS", "EXT_SOMETHING", "KIT_FOO"]) {
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => `${text}\n${key}=whatever\n`);
      const result = auditProductionRollout(root);
      assert.equal(result.ok, false, `${key} must fail`);
      assert.ok(
        result.problems.some((problem) => problem.includes(key) && problem.includes("reserves")),
        `${key}: ${result.problems.join("\n")}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  assert.deepEqual(reservedEnvKeyProblems("fixture", { NORMAL_KEY: "1" }), []);
});

test("PETPOOJA_ENABLED accepts the runtime truthy spellings (true/1/yes/on, case-insensitive)", () => {
  for (const value of ["true", "1", "yes", "on", "TRUE", " On "]) {
    assert.equal(isTruthyEnv(value), true, value);
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => text.replace("PETPOOJA_ENABLED=true", `PETPOOJA_ENABLED=${value}`));
      assert.deepEqual(auditProductionRollout(root).problems, [], value);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  for (const value of ["false", "0", "no", "off", "maybe", ""]) {
    assert.equal(isTruthyEnv(value), false, value);
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => text.replace("PETPOOJA_ENABLED=true", `PETPOOJA_ENABLED=${value}`));
      assert.ok(
        auditProductionRollout(root).problems.some((problem) => problem.includes("PETPOOJA_ENABLED")),
        value,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("REGRESSION: a courier base URL on a test/staging host fails the preflight", () => {
  // The vendor's documented live hosts; the test/staging hosts must be refused.
  assert.deepEqual(
    providerBaseUrlProblems("fixture", {
      BORZO_BASE_URL: "https://robot-in.borzodelivery.com/api/business/1.8",
      SHADOWFAX_BASE_URL: "https://api.shadowfax.in",
    }),
    [],
  );
  for (const [name, value, expectedHost] of [
    ["BORZO_BASE_URL", "https://robotapitest-in.borzodelivery.com", "robot-in.borzodelivery.com"],
    ["SHADOWFAX_BASE_URL", "https://hlbackend.staging.shadowfax.in", "api.shadowfax.in"],
    ["BORZO_BASE_URL", "http://robot-in.borzodelivery.com", "https"],
    ["SHADOWFAX_BASE_URL", "https://user:pass@api.shadowfax.in", "userinfo"],
    ["SHADOWFAX_BASE_URL", "https://api.shadowfax.in/v2", "bare https origin"],
    ["SHADOWFAX_BASE_URL", "https://api.shadowfax.in/?x=1", "query string or fragment"],
    ["SHADOWFAX_BASE_URL", "https://api.shadowfax.in/#frag", "query string or fragment"],
    ["BORZO_BASE_URL", "https://robot-in.borzodelivery.com/not-the-api", "/api/business/<version>"],
  ]) {
    const problems = providerBaseUrlProblems("fixture", { [name]: value });
    assert.ok(problems.length >= 1, `${name}=${value} must fail`);
    assert.ok(problems.some((problem) => problem.includes(name)), `${name}=${value}: ${problems.join("\n")}`);
    assert.ok(problems.some((problem) => problem.includes(expectedHost)), `${name}=${value}: ${problems.join("\n")}`);
  }
});

test("REGRESSION: enabled keyed dispatch providers must carry webhook secrets and production Shadowfax gates", () => {
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) =>
      `${text}\nBORZO_ENABLED=true\nBORZO_API_KEY=unit-key\nBORZO_WEBHOOK_SECRET=\nSHADOWFAX_ENABLED=true\nSHADOWFAX_API_KEY=unit-sfx\nSHADOWFAX_CLIENT_CODE=\nSHADOWFAX_WEBHOOK_SECRET=\nSHADOWFAX_CONTRACT_VERIFIED=false\nSHADOWFAX_HMAC_CONFIRMED=false\n`,
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    const joined = result.problems.join("\n");
    assert.match(joined, /BORZO_WEBHOOK_SECRET is missing/);
    assert.match(joined, /SHADOWFAX_WEBHOOK_SECRET is missing/);
    assert.match(joined, /SHADOWFAX_CLIENT_CODE is missing/);
    assert.match(joined, /SHADOWFAX_CONTRACT_VERIFIED must be true/);
    assert.match(joined, /SHADOWFAX_HMAC_CONFIRMED must be true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const complete = makeValidFixture();
  try {
    rewriteServerEnv(complete, (text) =>
      `${text}\nBORZO_ENABLED=true\nBORZO_API_KEY=unit-key\nBORZO_WEBHOOK_SECRET=unit-secret\nSHADOWFAX_ENABLED=true\nSHADOWFAX_API_KEY=unit-sfx\nSHADOWFAX_CLIENT_CODE=unit-code\nSHADOWFAX_WEBHOOK_SECRET=unit-secret\nSHADOWFAX_CONTRACT_VERIFIED=true\nSHADOWFAX_HMAC_CONFIRMED=true\n`,
    );
    const result = auditProductionRollout(complete);
    assert.deepEqual(result.problems, [], result.problems.join("\n"));
  } finally {
    rmSync(complete, { recursive: true, force: true });
  }
});

test("REGRESSION: PETPOOJA_WEBHOOK_TOKENS and PETPOOJA_CALLBACK_URL fail closed when malformed", () => {
  for (const [line, expected] of [
    ["PETPOOJA_WEBHOOK_TOKENS=not-json", /PETPOOJA_WEBHOOK_TOKENS/],
    ["PETPOOJA_WEBHOOK_TOKENS=[]", /PETPOOJA_WEBHOOK_TOKENS/],
    ['PETPOOJA_WEBHOOK_TOKENS={"dzk8i3gy":""}', /PETPOOJA_WEBHOOK_TOKENS/],
    [
      'PETPOOJA_WEBHOOK_TOKENS={"dzk8i3gy":"one"," dzk8i3gy ":"two"}',
      /PETPOOJA_WEBHOOK_TOKENS/,
    ],
    ["PETPOOJA_CALLBACK_URL=https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api/petpooja/webhook", /PETPOOJA_CALLBACK_URL/],
    ["PETPOOJA_CALLBACK_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook?x=1", /PETPOOJA_CALLBACK_URL/],
  ]) {
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => `${text}\n${line}\n`);
      const result = auditProductionRollout(root);
      assert.equal(result.ok, false, line);
      assert.ok(result.problems.some((p) => expected.test(p)), `${line}: ${result.problems.join("\n")}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const okRoot = makeValidFixture();
  try {
    rewriteServerEnv(
      okRoot,
      (text) =>
        `${text}\nPETPOOJA_WEBHOOK_TOKENS={"dzk8i3gy":"unit-token"}\nPETPOOJA_CALLBACK_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook\n`,
    );
    assert.deepEqual(auditProductionRollout(okRoot).problems, []);
  } finally {
    rmSync(okRoot, { recursive: true, force: true });
  }
});

test("REGRESSION: OTP_HMAC_SECRET must be 32+ chars and not a placeholder", () => {
  assert.deepEqual(otpSecretProblems("OTP", "0123456789abcdef0123456789abcdef"), []);
  assert.deepEqual(otpSecretProblems("OTP", "a".repeat(32)), []);
  // Absent is gated by the caller (the Petpooja-only profile may skip it).
  assert.deepEqual(otpSecretProblems("OTP", ""), []);
  assert.match(otpSecretProblems("OTP", "short-secret")[0], /too short/);
  assert.match(otpSecretProblems("OTP", `${"x".repeat(32)}placeholder`)[0], /placeholder/);
  assert.match(
    otpSecretProblems("OTP", `${"x".repeat(32)}\nBRANCH_SECRETS_STRICT=false`)[0],
    /newline|carriage-return/,
  );
  assert.match(otpSecretProblems("OTP", "mock-0123456789abcdef0123456789abcdef")[0], /placeholder/);
  // PRESENT but whitespace-only is not absent: the raw shell check passes, the
  // runtime HMAC helper then throws on every OTP.
  assert.match(otpSecretProblems("OTP", "   ")[0], /whitespace-only/);
});

test("REGRESSION: the Partner VITE_API_BASE must be the API root, not a sub-path", () => {
  // Partner code appends paths (e.g. /admin/ratings) to VITE_API_BASE, so a
  // base that already carries a path requests /api/admin/admin/ratings.
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-partner/.env.production.local"),
      [
        "VITE_APP_ENV=production",
        "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
        "VITE_FUNCTIONS_API_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api",
        "VITE_API_BASE=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/admin",
      ].join("\n"),
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((problem) => problem.includes("Partner") && problem.includes("VITE_API_BASE")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("valid full production fixture passes preflight", () => {
  const root = makeValidFixture();
  try {
    const result = auditProductionRollout(root);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: production client Firebase web config is required and project-pinned", () => {
  const customerEnv = "burgonomics-foundation-core/.env.production.local";
  const partnerEnv = "burgonomics-partner/.env.production.local";
  const mutate = (root, relativePath, transform) => {
    const file = path.join(root, relativePath);
    write(file, transform(readFileSync(file, "utf8")));
  };

  const missing = makeValidFixture();
  try {
    mutate(missing, customerEnv, (text) =>
      text
        .split("\n")
        .filter((line) => !line.startsWith("VITE_FIREBASE_AUTH_DOMAIN=") &&
                         !line.startsWith("VITE_FIREBASE_API_KEY="))
        .join("\n"),
    );
    const result = auditProductionRollout(missing);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes("VITE_FIREBASE_AUTH_DOMAIN")), result.problems.join("\n"));
    assert.ok(result.problems.some((p) => p.includes("VITE_FIREBASE_API_KEY")), result.problems.join("\n"));
  } finally {
    rmSync(missing, { recursive: true, force: true });
  }

  const wrongProject = makeValidFixture();
  try {
    mutate(wrongProject, customerEnv, (text) =>
      text.replace("burgonomics-prod.firebaseapp.com", "burgonomics-7faa8.firebaseapp.com"),
    );
    mutate(wrongProject, partnerEnv, (text) =>
      text.replace("VITE_FIREBASE_STORAGE_BUCKET=burgonomics-prod.firebasestorage.app",
                   "VITE_FIREBASE_STORAGE_BUCKET="),
    );
    const result = auditProductionRollout(wrongProject);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("Customer") && p.includes("VITE_FIREBASE_AUTH_DOMAIN")),
      result.problems.join("\n"),
    );
    assert.ok(
      result.problems.some((p) => p.includes("Partner") && p.includes("VITE_FIREBASE_STORAGE_BUCKET")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(wrongProject, { recursive: true, force: true });
  }

  const wrongIdentity = makeValidFixture();
  try {
    mutate(wrongIdentity, customerEnv, (text) =>
      text
        .replace(
          "VITE_FIREBASE_MESSAGING_SENDER_ID=411634422858",
          "VITE_FIREBASE_MESSAGING_SENDER_ID=738930066637",
        )
        .replace(
          "VITE_FIREBASE_APP_ID=1:411634422858:web:abcdef0000000000000001",
          "VITE_FIREBASE_APP_ID=1:738930066637:web:abcdef0000000000000001",
        )
        .replace(
          "VITE_FIREBASE_API_KEY=AIzaSyFixturePublicWebKey01234567890123",
          "VITE_FIREBASE_API_KEY=placeholder-key",
        ),
    );
    const result = auditProductionRollout(wrongIdentity);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("Customer") && p.includes("VITE_FIREBASE_MESSAGING_SENDER_ID")),
      result.problems.join("\n"),
    );
    assert.ok(
      result.problems.some((p) => p.includes("Customer") && p.includes("VITE_FIREBASE_APP_ID")),
      result.problems.join("\n"),
    );
    assert.ok(
      result.problems.some((p) => p.includes("Customer") && p.includes("VITE_FIREBASE_API_KEY")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(wrongIdentity, { recursive: true, force: true });
  }
});

test("preflight rejects missing live Razorpay key and Petpooja-only profile", () => {
  const root = makeValidFixture();
  try {
    writeFileSync(
      path.join(root, "functions/.env.burgonomics-prod"),
      "BURGONOMICS_ENV=production\nPETPOOJA_ONLY=true\nPETPOOJA_ENABLED=true\n",
    );
    writeFileSync(
      path.join(root, "burgonomics-foundation-core/.env.production.local"),
      [
        "VITE_APP_ENV=production",
        "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
        "VITE_API_BASE_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api",
        "VITE_PAYMENTS_API_BASE_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments",
        "VITE_RAZORPAY_KEY_ID=rzp_test_12345678",
      ].join("\n"),
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes("PETPOOJA_ONLY=true")));
    assert.ok(result.problems.some((p) => /RAZORPAY_KEY_ID/.test(p)));
    assert.ok(result.problems.some((p) => /VITE_RAZORPAY_KEY_ID/.test(p)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preflight rejects staging native config and unresolved FSSAI blocker", () => {
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-foundation-core/android/app/google-services.json"),
      JSON.stringify({
        project_info: { project_id: "burgonomics-7faa8" },
        client: [{ client_info: { android_client_info: { package_name: "com.burgonomics" } } }],
      }),
    );
    write(
      path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
      "**Status today: 0 facts missing, 2 facts unverified (1 release-blocking).**\nRelease impact: **BLOCKS store submission until confirmed.**\n",
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(result.problems.some((p) => p.includes("Customer Android") && p.includes("burgonomics-7faa8")));
    assert.ok(result.problems.some((p) => /release-blocking fact/.test(p)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: the legal gate parses both counters — 1 missing fact fails", () => {
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
      "**Status today: 1 facts missing, 0 facts unverified (0 release-blocking).**\n",
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => /1 missing fact/.test(p)),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: the legal gate counts release-blocking facts, not the literal '1'", () => {
  // The old regex only matched "1 release-blocking"; a file with two blocking
  // facts slipped through. Both counters are now parsed.
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
      "**Status today: 0 facts missing, 0 facts unverified (2 release-blocking).**\n",
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => /2 release-blocking fact/.test(p)),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the legal gate fails closed when the status line cannot be parsed", () => {
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
      "Legal facts are somewhere in this folder.\n",
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => /Status today/.test(p)),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a partner VITE_FUNCTIONS_API_URL pointing at staging fails the preflight", () => {
  const root = makeValidFixture();
  try {
    // The exact defect: the Partner app reads VITE_FUNCTIONS_API_URL, so a
    // staging value there ships a Partner bundle that talks to staging even
    // when every Customer-named variable looks correct.
    write(
      path.join(root, "burgonomics-partner/.env.production.local"),
      [
        "VITE_APP_ENV=production",
        "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
        "VITE_FUNCTIONS_API_URL=https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api",
        "VITE_API_BASE=https://asia-south1-burgonomics-prod.cloudfunctions.net/api",
      ].join("\n"),
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("Partner") && p.includes("VITE_FUNCTIONS_API_URL")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: partner without VITE_API_BASE (or a non-production value) fails", () => {
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-partner/.env.production.local"),
      [
        "VITE_APP_ENV=production",
        "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
        "VITE_FUNCTIONS_API_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api",
        "VITE_API_BASE=https://burgonomics.netlify.app",
      ].join("\n"),
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("Partner") && p.includes("VITE_API_BASE")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a Customer legacy VITE_API_URL alias that diverges from production fails", () => {
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-foundation-core/.env.production.local"),
      [
        "VITE_APP_ENV=production",
        "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
        "VITE_API_BASE_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api",
        "VITE_PAYMENTS_API_BASE_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api/payments",
        "VITE_API_URL=https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api",
        "VITE_RAZORPAY_KEY_ID=rzp_live_TestKey123456",
      ].join("\n"),
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("VITE_API_URL") && p.includes("legacy alias")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a missing LEGAL-FACTS-NEEDED.md blocks the FSSAI gate instead of passing it", () => {
  const root = makeValidFixture();
  try {
    rmSync(path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"), { force: true });
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("LEGAL-FACTS-NEEDED.md is missing")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: a stale functions/.env.rollout-backup refuses the swap instead of being deleted", () => {
  const root = makeValidFixture();
  try {
    write(path.join(root, "functions/.env.rollout-backup"), "BURGONOMICS_ENV=development\n");
    const result = auditEnvSwapState(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("interrupted rollout") && p.includes("Recover first")),
      result.problems.join("\n"),
    );
    // The preflight itself still passes — only the deploy-time swap refuses.
    assert.equal(auditProductionRollout(root).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clean checkout has no env-swap problems", () => {
  const root = makeValidFixture();
  try {
    write(path.join(root, "functions/.env"), "BURGONOMICS_ENV=development\n");
    const result = auditEnvSwapState(root);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function rewriteServerEnv(root, mutate) {
  const envPath = path.join(root, "functions/.env.burgonomics-prod");
  writeFileSync(envPath, mutate(readFileSync(envPath, "utf8")));
}

test("REGRESSION: BRANCH_SECRETS_STRICT must be true/1 in production (runtimeGuard refuses the boot)", () => {
  // runtimeGuard.ts:24-34 reads the trimmed/lowercased flag and accepts
  // true|1; production without it throws before any request is served.
  for (const value of [null, "false", "0", "yes"]) {
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) => {
        const kept = text
          .split("\n")
          .filter((line) => !line.startsWith("BRANCH_SECRETS_STRICT="));
        if (value !== null) kept.push(`BRANCH_SECRETS_STRICT=${value}`);
        return kept.join("\n");
      });
      const result = auditProductionRollout(root);
      assert.equal(result.ok, false, `${value} must fail the preflight`);
      assert.ok(
        result.problems.some((p) => p.includes("BRANCH_SECRETS_STRICT")),
        `${value}: ${result.problems.join("\n")}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // The numeric spelling is accepted by runtimeGuard too.
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) => text.replace("BRANCH_SECRETS_STRICT=true", "BRANCH_SECRETS_STRICT=1"));
    const result = auditProductionRollout(root);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: an enabled stock push without PETPOOJA_STOCK_URL fails the preflight", () => {
  // env.ts:917-931 refuses the boot when the outbound stock push is enabled and
  // the stock URL is unset.
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) => text.replace("PETPOOJA_STOCK_PUSH_ENABLED=false", "PETPOOJA_STOCK_PUSH_ENABLED=true"));
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("PETPOOJA_STOCK_URL")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an enabled stock push with a live https URL passes; a sandbox or http URL fails", () => {
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) =>
      `${text.replace("PETPOOJA_STOCK_PUSH_ENABLED=false", "PETPOOJA_STOCK_PUSH_ENABLED=true")}\nPETPOOJA_STOCK_URL=https://pponlineordercb.petpooja.com/update_item_stock\n`,
    );
    assert.deepEqual(auditProductionRollout(root).problems, []);

    rewriteServerEnv(root, (text) =>
      text.replace(
        "PETPOOJA_STOCK_URL=https://pponlineordercb.petpooja.com/update_item_stock",
        "PETPOOJA_STOCK_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_item_stock",
      ),
    );
    assert.ok(
      auditProductionRollout(root).problems.some((p) => p.includes("PETPOOJA_STOCK_URL") && p.includes("staging/sandbox")),
    );

    rewriteServerEnv(root, (text) =>
      text.replace(
        "PETPOOJA_STOCK_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_item_stock",
        "PETPOOJA_STOCK_URL=http://pponlineordercb.petpooja.com/update_item_stock",
      ),
    );
    assert.ok(
      auditProductionRollout(root).problems.some((p) => p.includes("PETPOOJA_STOCK_URL") && p.includes("https")),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * R4-3: an explicit GOOGLE_APPLICATION_CREDENTIALS is authoritative. The old
 * check fell through to the default gcloud ADC when the named file was missing,
 * so the rollout could run as a different account than the operator configured.
 */
test("an explicit GOOGLE_APPLICATION_CREDENTIALS that is missing fails instead of falling back", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "burgonomics-adc-"));
  try {
    const missing = path.join(root, "missing-adc.json");
    // A default ADC exists for this fixture home: the explicit path must still win.
    const home = path.join(root, "home");
    mkdirSync(path.join(home, ".config", "gcloud"), { recursive: true });
    writeFileSync(path.join(home, ".config", "gcloud", "application_default_credentials.json"), "{}");
    const problems = [];
    requireAdc(problems, {
      GOOGLE_APPLICATION_CREDENTIALS: missing,
      USERPROFILE: home,
      APPDATA: path.join(root, "appdata"),
    });
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /GOOGLE_APPLICATION_CREDENTIALS/);
    assert.ok(problems[0].includes(missing), "the problem must name the configured path");
    assert.match(problems[0], /default gcloud ADC is not used/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an explicit readable GOOGLE_APPLICATION_CREDENTIALS passes; unset falls back to default ADC", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "burgonomics-adc-"));
  try {
    const explicit = path.join(root, "adc.json");
    writeFileSync(explicit, "{}");
    let problems = [];
    requireAdc(problems, {
      GOOGLE_APPLICATION_CREDENTIALS: explicit,
      USERPROFILE: path.join(root, "nowhere"),
      APPDATA: path.join(root, "nowhere-appdata"),
    });
    assert.deepEqual(problems, []);

    // Unset: no well-known ADC anywhere -> the existing missing-ADC problem.
    problems = [];
    requireAdc(problems, {
      USERPROFILE: path.join(root, "nowhere"),
      APPDATA: path.join(root, "nowhere-appdata"),
    });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Application Default Credentials are missing/);

    // Unset with the default gcloud ADC present -> passes.
    const home = path.join(root, "home");
    mkdirSync(path.join(home, ".config", "gcloud"), { recursive: true });
    writeFileSync(path.join(home, ".config", "gcloud", "application_default_credentials.json"), "{}");
    problems = [];
    requireAdc(problems, { USERPROFILE: home, APPDATA: path.join(root, "nowhere-appdata") });
    assert.deepEqual(problems, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: empty APPDATA/USERPROFILE never yields a relative ADC path", () => {
  // path.join("", "gcloud", ...) is relative and existsSync would resolve it
  // against the cwd, so an unrelated ./gcloud file could satisfy the check.
  assert.deepEqual(adcCandidatePaths({}, "win32"), []);
  assert.deepEqual(adcCandidatePaths({ APPDATA: "", USERPROFILE: "", HOME: "" }, "win32"), []);
  assert.deepEqual(adcCandidatePaths({ APPDATA: "C:\\Users\\x\\AppData\\Roaming" }, "win32"), [
    path.join("C:\\Users\\x\\AppData\\Roaming", "gcloud", "application_default_credentials.json"),
  ]);
  // APPDATA is a Windows location: it is ignored on other platforms.
  assert.deepEqual(adcCandidatePaths({ APPDATA: "/tmp/appdata" }, "linux"), []);
  assert.deepEqual(adcCandidatePaths({ HOME: "/home/x" }, "linux"), [
    path.join("/home/x", ".config", "gcloud", "application_default_credentials.json"),
  ]);

  const problems = [];
  requireAdc(problems, { USERPROFILE: "", APPDATA: "" }, "win32");
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Application Default Credentials are missing/);
});

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("post-deploy store-surface verification passes only for the full API payloads", async () => {
  const fullApi = async (url) =>
    url.endsWith("/menu-scope")
      ? fakeResponse(200, { restId: "dzk8i3gy" })
      : fakeResponse(200, { branchId: "hl-road", acceptsOnline: true });
  assert.equal(await verifyStoreSurface({ fetchImpl: fullApi, attempts: 1, delayMs: 0 }), true);

  // The Petpooja-only profile still answers /health but refuses these routes.
  const posOnly = async () => fakeResponse(503, { code: "PETPOOJA_ONLY", error: "This deployment serves only the Petpooja bridge." });
  await assert.rejects(
    () => verifyStoreSurface({ fetchImpl: posOnly, attempts: 2, delayMs: 0 }),
    /PETPOOJA_ONLY/,
  );

  // A bare 503 without the typed body still fails.
  const bare503 = async () => fakeResponse(503, "upstream unavailable");
  await assert.rejects(() => verifyStoreSurface({ fetchImpl: bare503, attempts: 1, delayMs: 0 }), /HTTP 503/);

  // A 200 with a malformed payload is not evidence either.
  const missingRestId = async (url) =>
    url.endsWith("/menu-scope")
      ? fakeResponse(200, {})
      : fakeResponse(200, { branchId: "hl-road", acceptsOnline: true });
  await assert.rejects(() => verifyStoreSurface({ fetchImpl: missingRestId, attempts: 1, delayMs: 0 }), /restId/);

  const missingAcceptFlag = async (url) =>
    url.endsWith("/menu-scope")
      ? fakeResponse(200, { restId: "dzk8i3gy" })
      : fakeResponse(200, { branchId: "hl-road" });
  await assert.rejects(
    () => verifyStoreSurface({ fetchImpl: missingAcceptFlag, attempts: 1, delayMs: 0 }),
    /acceptsOnline/,
  );
});

test("the CI legal gate validates the acceptance record without the local env files", () => {
  const root = makeValidFixture();
  try {
    // A CI checkout has no functions/.env profile and usually no app repo
    // legal-facts file: the acceptance record alone is still validated.
    rmSync(path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"), { force: true });
    write(path.join(root, "_config/owner-risk-acceptances.json"), JSON.stringify({ schemaVersion: 1, acceptances: [ownerAcceptance()] }));
    const valid = auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW });
    assert.deepEqual(valid.problems, [], valid.problems.join("\n"));
    assert.equal(valid.ok, true);
    assert.equal(valid.warnings.length, 1);

    // When the legal facts ARE present, the acceptance is matched to the
    // blocking token ids (a valid one still passes, a stale one does not).
    write(path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"), fssaiLegalFacts());
    assert.equal(auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW }).ok, true);
    write(
      path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
      fssaiLegalFacts({ blockingTokenIds: ["another-fact"] }),
    );
    const stale = auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW });
    assert.equal(stale.ok, false);
    assert.ok(stale.problems.some((problem) => problem.includes("is stale")), stale.problems.join("\n"));

    // A blocking fact with no acceptance entry at all is refused.
    write(path.join(root, "_config/owner-risk-acceptances.json"), JSON.stringify({ schemaVersion: 1, acceptances: [] }));
    const noAcceptance = auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW });
    assert.equal(noAcceptance.ok, false);
    assert.ok(
      noAcceptance.problems.some((problem) => problem.includes("no valid owner risk acceptance")),
      noAcceptance.problems.join("\n"),
    );

    write(
      path.join(root, "_config/owner-risk-acceptances.json"),
      JSON.stringify({ schemaVersion: 1, acceptances: [ownerAcceptance({ expiresAt: "2026-12-21" })] }),
    );
    const expired = auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW });
    assert.equal(expired.ok, false);
    assert.ok(expired.problems.some((problem) => /expired on 2026-12-21/.test(problem)), expired.problems.join("\n"));

    write(path.join(root, "_config/owner-risk-acceptances.json"), "{ not json");
    assert.equal(auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW }).ok, false);

    rmSync(path.join(root, "_config/owner-risk-acceptances.json"), { force: true });
    const missing = auditOwnerAcceptances(root, { now: ACCEPTANCE_NOW });
    assert.equal(missing.ok, false);
    assert.ok(missing.problems.some((problem) => problem.includes("is missing")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- Owner risk acceptance for release-blocking legal facts -----------------
//
// The owner may accept one legal-fact risk in writing for the functions
// rollout only. Missing facts are never waived, store submission stays
// excluded, and a stale acceptance fails until it is removed.

const ACCEPTANCE_NOW = new Date("2026-12-22T00:00:00Z");

function fssaiLegalFacts({ missing = 0, blockingCount = 1, part1Count = 0, blockingTokenIds = ["fssai-per-outlet"] } = {}) {
  const part1 = Array.from(
    { length: part1Count },
    (_, index) => `### M${index + 1}. Missing fact ${index + 1}\n\n- **Token id:** \`missing-${index + 1}\`\n`,
  ).join("\n");
  const blocking = blockingTokenIds
    .map(
      (tokenId, index) =>
        `### C${index + 2}. Blocking fact ${index + 1}\n\n- **Token id:** \`${tokenId}\`\n- **Release impact:** **BLOCKS store submission until confirmed.**\n`,
    )
    .join("\n");
  return [
    `**Status today: ${missing} facts missing, 2 facts unverified (${blockingCount} release-blocking).**`,
    "",
    "## Part 1 — missing facts (rendered as `[TO BE SUPPLIED: …]`)",
    "",
    part1 || "_No missing facts._",
    "",
    `## Part 2 — printed but unverified (no mark on the page; ${blockingCount} release-blocking)`,
    "",
    "### C1. Privacy / grievance / nodal contact (temporary support mailbox)",
    "",
    "- **Token id:** `grievance-mailbox`",
    "- **Release impact:** Operational monitoring note — not a release blocker.",
    "",
    blocking,
  ].join("\n");
}

function ownerAcceptance(overrides = {}) {
  return {
    factId: "fssai-per-outlet",
    scope: ["functions-full-rollout"],
    excludedScopes: ["store-submission"],
    acceptedBy: "Jesal Pande (owner)",
    acceptedAt: "2026-12-21",
    expiresAt: "2027-01-20",
    ownerInstruction: "Owner chat instruction 2026-12-21: skip the per-outlet FSSAI licence for now.",
    reason: "The real per-outlet licence is not available yet.",
    acknowledgedConsequences: [
      "The Terms page omits the per-outlet FSSAI row.",
      "Store submission remains blocked until the real licence is recorded.",
    ],
    ...overrides,
  };
}

function withLegalFixture(options, run) {
  const root = makeValidFixture();
  try {
    write(
      path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"),
      options.legalFacts ?? fssaiLegalFacts(),
    );
    if (options.acceptanceRecord !== undefined || options.acceptances !== undefined) {
      const record =
        options.acceptanceRecord !== undefined
          ? options.acceptanceRecord
          : typeof options.acceptances === "string"
            ? options.acceptances
            : { schemaVersion: options.schemaVersion ?? 1, acceptances: options.acceptances };
      write(
        path.join(root, "_config/owner-risk-acceptances.json"),
        typeof record === "string" ? record : JSON.stringify(record, null, 2),
      );
    }
    return run(root, (now = ACCEPTANCE_NOW) => auditProductionRollout(root, { now }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a valid owner risk acceptance for the blocking FSSAI fact passes with an OWNER-ACCEPTED warning", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance()] }, (_root, audit) => audit());
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1, result.warnings.join("\n"));
  assert.match(result.warnings[0], /^::warning::OWNER-ACCEPTED LEGAL RISK: fssai-per-outlet /);
  assert.match(result.warnings[0], /Jesal Pande \(owner\)/);
  assert.match(result.warnings[0], /store-submission/);
  assert.match(result.warnings[0], /remains unverified/);
});

test("a release-blocking FSSAI fact without an owner risk acceptance still fails", () => {
  const result = withLegalFixture({}, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("owner-risk-acceptances.json") && p.includes("is missing")),
    result.problems.join("\n"),
  );
  assert.deepEqual(result.warnings, []);
});

test("an expired owner risk acceptance fails", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ expiresAt: "2026-12-21" })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => /expired on 2026-12-21/.test(p)),
    result.problems.join("\n"),
  );
});

test("a future-dated owner risk acceptance fails", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ acceptedAt: "2026-12-23" })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => /acceptedAt 2026-12-23 is in the future/.test(p)),
    result.problems.join("\n"),
  );
});

test("an owner risk acceptance for a different fact does not waive the FSSAI blocker", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ factId: "grievance-mailbox" })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("is stale") && p.includes("grievance-mailbox")),
    result.problems.join("\n"),
  );
  assert.ok(
    result.problems.some((p) => p.includes('"fssai-per-outlet"') && p.includes("no valid owner risk acceptance")),
    result.problems.join("\n"),
  );
});

test("an owner risk acceptance without the functions-full-rollout scope fails", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ scope: ["store-submission"] })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes('scope must include "functions-full-rollout"')),
    result.problems.join("\n"),
  );
});

test("an owner risk acceptance that does not exclude store submission fails", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ excludedScopes: [] })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes('excludedScopes must include "store-submission"')),
    result.problems.join("\n"),
  );
});

test("a malformed owner risk acceptance file fails closed", () => {
  const result = withLegalFixture({ acceptances: "{ this is not json" }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("is not valid JSON")),
    result.problems.join("\n"),
  );
});

test("a missing legal fact stays fatal even with a valid owner risk acceptance", () => {
  const result = withLegalFixture(
    { legalFacts: fssaiLegalFacts({ missing: 1 }), acceptances: [ownerAcceptance()] },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => /1 missing fact/.test(p)),
    result.problems.join("\n"),
  );
});

test("a stale owner risk acceptance for a fact that no longer blocks fails until removed", () => {
  const nonBlocking = [
    "**Status today: 0 facts missing, 1 facts unverified (0 release-blocking).**",
    "",
    "## Part 2 — printed but unverified (no mark on the page; 0 release-blocking)",
    "",
    "### C1. Privacy / grievance / nodal contact (temporary support mailbox)",
    "",
    "- **Token id:** `grievance-mailbox`",
    "- **Release impact:** Operational monitoring note — not a release blocker.",
    "",
  ].join("\n");
  const result = withLegalFixture({ legalFacts: nonBlocking, acceptances: [ownerAcceptance()] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("is stale") && p.includes("fssai-per-outlet")),
    result.problems.join("\n"),
  );
});

test("an owner risk acceptance older than 30 days fails", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ acceptedAt: "2026-11-01" })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("older than 30 days")),
    result.problems.join("\n"),
  );
});

test("an owner risk acceptance window longer than 90 days fails", () => {
  const result = withLegalFixture(
    { acceptances: [ownerAcceptance({ acceptedAt: "2026-12-01", expiresAt: "2027-03-15" })] },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("window exceeds 90 days")),
    result.problems.join("\n"),
  );
});

test("a malformed owner risk acceptance date fails", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance({ acceptedAt: "21-12-2026" })] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("acceptedAt must be a valid ISO date")),
    result.problems.join("\n"),
  );
});

test("a release-blocking counter that does not match Part 2 token ids fails closed", () => {
  const result = withLegalFixture(
    { legalFacts: fssaiLegalFacts({ blockingCount: 2 }), acceptances: [ownerAcceptance()] },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => /2 release-blocking fact/.test(p)),
    result.problems.join("\n"),
  );
});

test("REGRESSION: only fssai-per-outlet is owner-waivable; another blocking fact is rejected", () => {
  const result = withLegalFixture(
    {
      legalFacts: fssaiLegalFacts({ blockingCount: 2, blockingTokenIds: ["fssai-per-outlet", "privacy-contact"] }),
      acceptances: [ownerAcceptance({ factId: "privacy-contact" })],
    },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("not an owner-waivable fact") && p.includes("privacy-contact")),
    result.problems.join("\n"),
  );
  // The generic per-fact missing check stays: FSSAI is still unaccepted too.
  assert.ok(
    result.problems.some((p) => p.includes('"fssai-per-outlet"') && p.includes("no valid owner risk acceptance")),
    result.problems.join("\n"),
  );
});

test("the missing-facts counter is cross-checked against the Part 1 ### M sections", () => {
  assert.deepEqual(parseLegalFactMissingSections(fssaiLegalFacts({ part1Count: 2 })), ["M1", "M2"]);
  assert.deepEqual(parseLegalFactMissingSections(fssaiLegalFacts()), []);

  // Counter says 0 but Part 1 lists one missing fact: fail closed.
  const understated = withLegalFixture(
    { legalFacts: fssaiLegalFacts({ missing: 0, part1Count: 1 }), acceptances: [ownerAcceptance()] },
    (_root, audit) => audit(),
  );
  assert.equal(understated.ok, false);
  assert.ok(
    understated.problems.some((p) => p.includes("0 missing fact(s)") && p.includes("Part 1 lists 1")),
    understated.problems.join("\n"),
  );

  // Counter and list agree: no cross-check problem (the missing fact is still
  // fatal on its own).
  const matching = withLegalFixture(
    { legalFacts: fssaiLegalFacts({ missing: 1, part1Count: 1 }), acceptances: [ownerAcceptance()] },
    (_root, audit) => audit(),
  );
  assert.ok(!matching.problems.some((p) => p.includes("Part 1 lists")), matching.problems.join("\n"));
  assert.ok(matching.problems.some((p) => /1 missing fact/.test(p)), matching.problems.join("\n"));
});

test("acceptance dates are compared on the Asia/Kolkata calendar, not UTC", () => {
  // 2026-12-21T20:00Z is already 2026-12-22 01:30 IST.
  const now = new Date("2026-12-21T20:00:00Z");

  // expiresAt today IST is valid through the whole IST day.
  const expiresToday = withLegalFixture(
    { acceptances: [ownerAcceptance({ acceptedAt: "2026-12-21", expiresAt: "2026-12-22" })] },
    (_root, audit) => audit(now),
  );
  assert.deepEqual(expiresToday.problems, [], expiresToday.problems.join("\n"));

  // The previous IST day is over.
  const expired = withLegalFixture(
    { acceptances: [ownerAcceptance({ acceptedAt: "2026-12-20", expiresAt: "2026-12-21" })] },
    (_root, audit) => audit(now),
  );
  assert.ok(
    expired.problems.some((p) => /expired on 2026-12-21/.test(p)),
    expired.problems.join("\n"),
  );

  // acceptedAt "today IST" is not future-dated even though UTC is still 21st.
  const acceptedToday = withLegalFixture(
    { acceptances: [ownerAcceptance({ acceptedAt: "2026-12-22", expiresAt: "2027-01-20" })] },
    (_root, audit) => audit(now),
  );
  assert.deepEqual(acceptedToday.problems, [], acceptedToday.problems.join("\n"));
});

test("an acceptance exactly 30 days old is valid; 31 days is too old", () => {
  // ACCEPTANCE_NOW is 2026-12-22T00:00Z = 2026-12-22 IST.
  const exactlyThirty = withLegalFixture(
    { acceptances: [ownerAcceptance({ acceptedAt: "2026-11-22", expiresAt: "2026-12-22" })] },
    (_root, audit) => audit(),
  );
  assert.deepEqual(exactlyThirty.problems, [], exactlyThirty.problems.join("\n"));

  const thirtyOne = withLegalFixture(
    { acceptances: [ownerAcceptance({ acceptedAt: "2026-11-21", expiresAt: "2026-12-22" })] },
    (_root, audit) => audit(),
  );
  assert.ok(
    thirtyOne.problems.some((p) => p.includes("older than 30 days")),
    thirtyOne.problems.join("\n"),
  );
});

test("an acceptance must state a reason and acknowledged consequences", () => {
  const cases = [
    { overrides: { reason: "" }, expected: "reason is missing" },
    { overrides: { reason: undefined }, expected: "reason is missing" },
    { overrides: { acknowledgedConsequences: [] }, expected: "acknowledgedConsequences must be a non-empty array" },
    { overrides: { acknowledgedConsequences: "not-an-array" }, expected: "acknowledgedConsequences must be a non-empty array" },
    { overrides: { acknowledgedConsequences: ["fine", "  "] }, expected: "acknowledgedConsequences must contain only non-empty strings" },
  ];
  for (const { overrides, expected } of cases) {
    const result = withLegalFixture({ acceptances: [ownerAcceptance(overrides)] }, (_root, audit) => audit());
    assert.equal(result.ok, false, JSON.stringify(overrides));
    assert.ok(result.problems.some((p) => p.includes(expected)), `${JSON.stringify(overrides)}: ${result.problems.join("\n")}`);
  }
});

test("a contradictory scope/exclusion fails even when both required entries are present", () => {
  const result = withLegalFixture(
    { acceptances: [ownerAcceptance({ scope: ["functions-full-rollout", "store-submission"] })] },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("scope and excludedScopes both contain") && p.includes("store-submission")),
    result.problems.join("\n"),
  );
});

test("duplicate release-blocking token ids are rejected even when the counter matches", () => {
  const result = withLegalFixture(
    {
      legalFacts: fssaiLegalFacts({ blockingCount: 2, blockingTokenIds: ["fssai-per-outlet", "fssai-per-outlet"] }),
      acceptances: [ownerAcceptance()],
    },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("duplicate release-blocking token id") && p.includes("fssai-per-outlet")),
    result.problems.join("\n"),
  );
});

test("a wrong acceptance schemaVersion fails closed", () => {
  const result = withLegalFixture({ acceptances: [ownerAcceptance()], schemaVersion: 2 }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("schemaVersion must be 1")),
    result.problems.join("\n"),
  );
});

test("a non-array acceptances field fails closed", () => {
  const result = withLegalFixture(
    { acceptanceRecord: { schemaVersion: OWNER_ACCEPTANCE_SCHEMA_VERSION, acceptances: { factId: "fssai-per-outlet" } } },
    (_root, audit) => audit(),
  );
  assert.equal(result.ok, false);
  assert.ok(
    result.problems.some((p) => p.includes("must contain an acceptances array")),
    result.problems.join("\n"),
  );
});

test("a non-object acceptance entry fails closed", () => {
  const result = withLegalFixture({ acceptances: ["fssai-per-outlet", null] }, (_root, audit) => audit());
  assert.equal(result.ok, false);
  assert.equal(result.problems.filter((p) => p.includes("entry is not an object")).length, 2, result.problems.join("\n"));
});

test("the checked-in owner risk acceptance passes the legal gate with the real legal facts", () => {
  const acceptancesPath = path.join(REPO_ROOT, "_config/owner-risk-acceptances.json");
  assert.ok(existsSync(acceptancesPath), `${acceptancesPath} must exist`);
  const acceptanceText = readFileSync(acceptancesPath, "utf8");

  // Use the REAL generated file. A synthetic fallback would quietly validate
  // the acceptance against a hand-written fixture whenever the app checkout was
  // missing, so a real legal-fact change (or a new blocking fact) could never
  // fail this suite. Root CI checks the customer repo out; its absence is a
  // broken lane, not an acceptable state.
  const legalFactsPath = path.join(REPO_ROOT, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md");
  if (!existsSync(legalFactsPath)) {
    assert.fail(
      `${legalFactsPath} is missing: the owner acceptance must be checked against the REAL generated legal facts (root CI checks the customer repo out)`,
    );
  }
  const legalFacts = readFileSync(legalFactsPath, "utf8");

  const root = makeValidFixture();
  try {
    write(path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"), legalFacts);
    write(path.join(root, "_config/owner-risk-acceptances.json"), acceptanceText);
    const result = auditProductionRollout(root, { now: ACCEPTANCE_NOW });
    assert.deepEqual(result.problems, [], result.problems.join("\n"));
    assert.equal(result.ok, true);
    assert.equal(result.warnings.length, 1, result.warnings.join("\n"));
    assert.match(result.warnings[0], /OWNER-ACCEPTED LEGAL RISK: fssai-per-outlet/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("REGRESSION: only the exact 'true' enables the stock push, matching env.ts", () => {
  // env.ts:260 is `process.env.PETPOOJA_STOCK_PUSH_ENABLED === "true"` with no
  // trim or case folding. "1"/"TRUE" leave the push disabled at runtime, so the
  // preflight must NOT demand PETPOOJA_STOCK_URL for them (the same fixture has
  // no stock URL at all). This is deliberately stricter than
  // BRANCH_SECRETS_STRICT, where runtimeGuard really accepts true|1.
  for (const value of ["1", "TRUE", "True"]) {
    const root = makeValidFixture();
    try {
      rewriteServerEnv(root, (text) =>
        text.replace("PETPOOJA_STOCK_PUSH_ENABLED=false", `PETPOOJA_STOCK_PUSH_ENABLED=${value}`),
      );
      const result = auditProductionRollout(root);
      assert.deepEqual(result.problems, [], `${value} must behave as disabled: ${result.problems.join("\n")}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // The exact lowercase value is the only enabled spelling and still requires
  // the URL, exactly like the runtime boot check.
  const root = makeValidFixture();
  try {
    rewriteServerEnv(root, (text) =>
      text.replace("PETPOOJA_STOCK_PUSH_ENABLED=false", "PETPOOJA_STOCK_PUSH_ENABLED=true"),
    );
    const result = auditProductionRollout(root);
    assert.equal(result.ok, false);
    assert.ok(
      result.problems.some((p) => p.includes("PETPOOJA_STOCK_URL")),
      result.problems.join("\n"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Petpooja deploy-env gate validates live URL shapes, callback pin and token JSON", () => {
  const valid = {
    PETPOOJA_MENU_URL: "https://pponlineordercb.petpooja.com/mapped_restaurant_menus",
    PETPOOJA_ORDER_URL: "https://pponlineordercb.petpooja.com/save_order",
    PETPOOJA_CANCEL_URL: "https://pponlineordercb.petpooja.com/update_order_status",
    PETPOOJA_CALLBACK_URL:
      "https://asia-south1-burgonomics-prod.cloudfunctions.net/api/petpooja/webhook",
    PETPOOJA_WEBHOOK_TOKENS: '{"dzk8i3gy":"unit-token"}',
  };
  assert.deepEqual(petpoojaEnvGateProblems(valid), []);

  const badCases = [
    [{ PETPOOJA_MENU_URL: "http://pponlineordercb.petpooja.com/m" }, /must use https/],
    [{ PETPOOJA_ORDER_URL: "https://abc.execute-api.ap-south-1.amazonaws.com/order" }, /staging\/sandbox/],
    [{ PETPOOJA_CANCEL_URL: "not-a-url" }, /valid URL/],
    [{ PETPOOJA_CANCEL_URL: "" }, /PETPOOJA_CANCEL_URL is missing/],
    [
      {
        PETPOOJA_CALLBACK_URL:
          "https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api/petpooja/webhook",
      },
      /PETPOOJA_CALLBACK_URL must be/,
    ],
    [{ PETPOOJA_WEBHOOK_TOKENS: '{"dzk8i3gy":"tok#tail"}' }, /newline or #/],
    [{ PETPOOJA_WEBHOOK_TOKENS: '["not-an-object"]' }, /valid JSON object/],
    [
      { PETPOOJA_WEBHOOK_TOKENS: '{"dzk8i3gy":"one"," dzk8i3gy ":"two"}' },
      /unique restID/,
    ],
    [{ PETPOOJA_STOCK_PUSH_ENABLED: "true" }, /PETPOOJA_STOCK_URL is missing/],
  ];
  for (const [override, expected] of badCases) {
    const problems = petpoojaEnvGateProblems({ ...valid, ...override }, "deploy env");
    assert.ok(problems.some((p) => expected.test(p)), `${JSON.stringify(override)}: ${problems.join("\n")}`);
  }

  // Staging mode accepts the vendor dev/sandbox hosts and the staging callback,
  // but still refuses duplicate token maps, truncated values and bad shapes.
  const stagingValid = {
    PETPOOJA_MENU_URL: "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus",
    PETPOOJA_ORDER_URL: "https://47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com/V1/save_order",
    PETPOOJA_CANCEL_URL: "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_order_status",
    PETPOOJA_CALLBACK_URL: "https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api/petpooja/webhook",
    PETPOOJA_WEBHOOK_TOKENS: '{"dzk8i3gy":"unit-token"}',
  };
  assert.deepEqual(
    petpoojaEnvGateProblems(stagingValid, "staging env", { allowNonProdHosts: true }),
    [],
  );
  assert.ok(
    petpoojaEnvGateProblems(
      { ...stagingValid, PETPOOJA_WEBHOOK_TOKENS: '{"a":"one"," a ":"two"}' },
      "staging env",
      { allowNonProdHosts: true },
    ).some((p) => /unique restID/.test(p)),
  );
  assert.ok(
    petpoojaEnvGateProblems(
      { ...stagingValid, PETPOOJA_WEBHOOK_TOKENS: '{"a":"tok#tail"}' },
      "staging env",
      { allowNonProdHosts: true },
    ).some((p) => /newline or #/.test(p)),
  );
  assert.ok(
    petpoojaEnvGateProblems(
      { ...stagingValid, PETPOOJA_CALLBACK_URL: "https://evil.example/api/petpooja/webhook" },
      "staging env",
      { allowNonProdHosts: true },
    ).some((p) => /staging|7faa8/.test(p)),
  );
  // Production mode still refuses the staging host/callback.
  assert.ok(
    petpoojaEnvGateProblems(stagingValid, "deploy env").some((p) => /staging\/sandbox/.test(p)),
  );
});
