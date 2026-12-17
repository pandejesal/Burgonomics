import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditEnvSwapState, auditProductionRollout, parseEnvText } from "./production-rollout.mjs";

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
    `VITE_API_BASE_URL=${api}`,
    `VITE_PAYMENTS_API_BASE_URL=${api}/payments`,
  ];
  // The Partner app reads VITE_FUNCTIONS_API_URL + VITE_API_BASE, never the
  // Customer's VITE_API_BASE_URL/VITE_PAYMENTS_API_BASE_URL.
  const partnerClient = [
    "VITE_APP_ENV=production",
    "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
    `VITE_FUNCTIONS_API_URL=${api}`,
    `VITE_API_BASE=${api}`,
  ];
  write(
    path.join(root, "functions/.env.burgonomics-prod"),
    [
      "BURGONOMICS_ENV=production",
      "PETPOOJA_ONLY=false",
      "RAZORPAY_KEY_ID=rzp_live_TestKey123456",
      "RAZORPAY_KEY_SECRET=live-secret-value",
      "RAZORPAY_WEBHOOK_SECRET=live-webhook-secret",
      "OTP_HMAC_SECRET=0123456789abcdef0123456789abcdef",
      "PETPOOJA_ENABLED=true",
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

test("parseEnvText handles comments, blank lines and quotes", () => {
  assert.deepEqual(parseEnvText('A=1\r\n# comment\nB="two words"\nC=\'three\'\n'), {
    A: "1",
    B: "two words",
    C: "three",
  });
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
