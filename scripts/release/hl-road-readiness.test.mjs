import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  describeDeployedFunctionEnvironment,
  evaluateCourierEnv,
  evaluateDeployedFunctionReadiness,
  evaluateEndpointSnapshot,
  evaluateFirestoreReadiness,
  evaluateLocalReadiness,
  haversineKm,
  HL_BRANCH_ID,
  HL_PETPOOJA_ALIAS,
  HL_PETPOOJA_STORE_ID,
} from "./hl-road-readiness.mjs";

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function validServerEnv(extra = []) {
  return [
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
    "BORZO_ENABLED=true",
    "BORZO_API_KEY=borzo-live-token-value",
    "BORZO_WEBHOOK_SECRET=borzo-live-webhook-value",
    "SHADOWFAX_ENABLED=true",
    "SHADOWFAX_API_KEY=shadowfax-live-token-value",
    "SHADOWFAX_CLIENT_CODE=shadowfax-client-code",
    "SHADOWFAX_WEBHOOK_SECRET=shadowfax-live-webhook-value",
    "SHADOWFAX_CONTRACT_VERIFIED=true",
    "SHADOWFAX_HMAC_CONFIRMED=true",
    "MOCK_PAYMENT_GATEWAY=false",
    ...extra,
  ].join("\n");
}

function makeLocalFixture(serverEnv = validServerEnv()) {
  const root = mkdtempSync(path.join(os.tmpdir(), "burgonomics-hl-readiness-"));
  const api = "https://asia-south1-burgonomics-prod.cloudfunctions.net/api";
  write(path.join(root, "functions/.env.burgonomics-prod"), serverEnv);
  write(
    path.join(root, "burgonomics-foundation-core/.env.production.local"),
    [
      "VITE_APP_ENV=production",
      "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
      "VITE_FIREBASE_API_KEY=AIzaSyFixturePublicWebKey01234567890123",
      "VITE_FIREBASE_AUTH_DOMAIN=burgonomics-prod.firebaseapp.com",
      "VITE_FIREBASE_STORAGE_BUCKET=burgonomics-prod.firebasestorage.app",
      "VITE_FIREBASE_MESSAGING_SENDER_ID=411634422858",
      "VITE_FIREBASE_APP_ID=1:411634422858:web:abcdef0000000000000001",
      `VITE_API_BASE_URL=${api}`,
      `VITE_PAYMENTS_API_BASE_URL=${api}/payments`,
      "VITE_RAZORPAY_KEY_ID=rzp_live_TestKey123456",
      "VITE_PETPOOJA_ENABLED=false",
    ].join("\n"),
  );
  write(
    path.join(root, "burgonomics-partner/.env.production.local"),
    [
      "VITE_APP_ENV=production",
      "VITE_FIREBASE_PROJECT_ID=burgonomics-prod",
      "VITE_FIREBASE_API_KEY=AIzaSyFixturePublicWebKey01234567890123",
      "VITE_FIREBASE_AUTH_DOMAIN=burgonomics-prod.firebaseapp.com",
      "VITE_FIREBASE_STORAGE_BUCKET=burgonomics-prod.firebasestorage.app",
      "VITE_FIREBASE_MESSAGING_SENDER_ID=411634422858",
      "VITE_FIREBASE_APP_ID=1:411634422858:web:abcdef0000000000000002",
      `VITE_FUNCTIONS_API_URL=${api}`,
      `VITE_API_BASE=${api}`,
      "VITE_PETPOOJA_ENABLED=false",
    ].join("\n"),
  );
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

function validFirestoreSnapshot() {
  return {
    branch: {
      active: true,
      status: "active",
      phone: "+917878182109",
      coordinates: { lat: 23.0371, lng: 72.5484 },
      operatingHours: { open: "11:00 AM", close: "11:30 PM" },
      petpoojaTaxes: [
        { id: "3928", name: "CGST", rate: 2.5 },
        { id: "3929", name: "SGST", rate: 2.5 },
      ],
      petpoojaItemCount: 2,
      cashOnDelivery: { enabled: true, maxOrderValuePaise: 500000 },
    },
    store: {
      isOpen: true,
      supports: { delivery: true },
      partnerBranchId: HL_BRANCH_ID,
      petpoojaRestId: HL_PETPOOJA_STORE_ID,
      pricing: { gstRate: 0.05, freeDeliveryThreshold: 300 },
      hours: { open: "11:00 AM", close: "11:30 PM" },
      lat: 23.0371,
      lng: 72.5484,
    },
    adminStore: {
      partnerBranchId: HL_BRANCH_ID,
      petpoojaRestId: HL_PETPOOJA_STORE_ID,
      hours: { open: "11:00 AM", close: "11:30 PM" },
      lat: 23.0371,
      lng: 72.5484,
    },
    adminPrivate: {
      partnerBranchId: HL_BRANCH_ID,
      petpoojaRestId: HL_PETPOOJA_STORE_ID,
    },
    branchSecrets: {
      petpoojaStoreId: HL_PETPOOJA_STORE_ID,
      petpoojaRestId: HL_PETPOOJA_ALIAS,
    },
    appSettings: { pricing: { gstRate: 0.05, freeDeliveryThreshold: 300 } },
    posProducts: [
      { petpoojaItemId: "1312070306", branchId: HL_BRANCH_ID, petpoojaTaxInclusive: false, inStock: true },
      { petpoojaItemId: "1312070307", branchId: HL_BRANCH_ID, petpoojaTaxInclusive: false, inStock: false },
    ],
    numericRestProductCount: 0,
    legacyRestProductCount: 56,
    syncLogs: [
      {
        id: "sync-hl-1",
        data: {
          storeId: HL_BRANCH_ID,
          status: "COMPLETED",
          error: null,
          deleted: 0,
          catalogueReady: true,
          createdAt: "2026-12-21T08:36:32.997Z",
          created: 0,
          updated: 2,
          simulated: false,
        },
      },
    ],
    auditRows: [{ data: { source: "petpooja", outcome: "ok", endpoint: "/petpooja/stockWebhook" } }],
    admins: [{ id: "owner-uid", data: { role: "brand_owner", active: true } }],
    userProfiles: { "owner-uid": { active: true } },
  };
}

test("local profile passes readiness when both live couriers and full rollout profile are valid", () => {
  const root = makeLocalFixture();
  try {
    const result = evaluateLocalReadiness(root);
    assert.deepEqual(result.checks.filter((c) => c.status === "BLOCK"), []);
    assert.equal(result.ok, true);
    assert.ok(result.checks.some((c) => c.id === "borzo.live_ready" && c.status === "PASS"));
    assert.ok(result.checks.some((c) => c.id === "shadowfax.live_ready" && c.status === "PASS"));
    assert.ok(result.checks.some((c) => c.id === "petpooja.live_profile" && c.status === "PASS"));
    // No credential value is ever placed in a check detail.
    const rendered = JSON.stringify(result.checks);
    for (const secret of ["borzo-live-token-value", "shadowfax-live-token-value", "webhook-secret", "live-secret-value"]) {
      assert.equal(rendered.includes(secret), false, `secret leaked in output: ${secret}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local profile blocks unparseable env lines instead of silently ignoring them", () => {
  const root = makeLocalFixture(validServerEnv(["THIS IS NOT A DOTENV ASSIGNMENT super-secret-value"]));
  try {
    // A second malformed line in the Customer profile: every local env parse
    // site must fail closed, not just the server one.
    const customerPath = path.join(root, "burgonomics-foundation-core/.env.production.local");
    writeFileSync(customerPath, `${readFileSync(customerPath, "utf8")}\nALSO NOT AN ASSIGNMENT other-secret-value\n`);

    const result = evaluateLocalReadiness(root);
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.id === "rollout.env_parse");
    assert.ok(check, JSON.stringify(result.checks));
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /functions\/\.env\.burgonomics-prod: line \d+/);
    assert.match(check.detail, /Customer \.env\.production\.local: line \d+/);
    // Line numbers and reasons only: never the malformed line or its value.
    const rendered = JSON.stringify(result.checks);
    for (const leaked of ["super-secret-value", "other-secret-value", "THIS IS NOT A DOTENV ASSIGNMENT"]) {
      assert.equal(rendered.includes(leaked), false, `malformed line leaked in output: ${leaked}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local profile warns (not blocks) on disabled couriers and blocks the aggregate when none is ready", () => {
  const root = makeLocalFixture(
    validServerEnv([
      "BORZO_ENABLED=false",
      "BORZO_API_KEY=",
      "BORZO_WEBHOOK_SECRET=",
      "SHADOWFAX_ENABLED=false",
      "SHADOWFAX_API_KEY=",
      "SHADOWFAX_CLIENT_CODE=",
      "SHADOWFAX_WEBHOOK_SECRET=",
      "SHADOWFAX_CONTRACT_VERIFIED=false",
    ]),
  );
  try {
    const result = evaluateLocalReadiness(root);
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    // A deliberately disabled OPTIONAL courier is skipped, never a blocker.
    assert.equal(byId["borzo.live_ready"].status, "WARN");
    assert.equal(byId["shadowfax.live_ready"].status, "WARN");
    assert.match(byId["shadowfax.live_ready"].detail, /SHADOWFAX_ENABLED=false/);
    // Neither provider is ready, so the delivery path itself still blocks.
    assert.equal(byId["courier.live_path"].status, "BLOCK");
    // The Petpooja server bridge itself remains green.
    assert.equal(byId["petpooja.live_profile"].status, "PASS");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("local profile is not blocked by a disabled Shadowfax when Borzo is ready", () => {
  const root = makeLocalFixture(
    validServerEnv([
      "SHADOWFAX_ENABLED=false",
      "SHADOWFAX_API_KEY=",
      "SHADOWFAX_CLIENT_CODE=",
      "SHADOWFAX_WEBHOOK_SECRET=",
      "SHADOWFAX_CONTRACT_VERIFIED=false",
    ]),
  );
  try {
    const result = evaluateLocalReadiness(root);
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    assert.equal(byId["borzo.live_ready"].status, "PASS");
    assert.equal(byId["shadowfax.live_ready"].status, "WARN");
    assert.equal(byId["courier.live_path"].status, "PASS");
    assert.doesNotMatch(byId["shadowfax.live_ready"].detail, /SHADOWFAX_CONTRACT_VERIFIED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("courier evaluator rejects test/staging hosts and placeholder values", () => {
  const result = evaluateCourierEnv({
    BORZO_ENABLED: "true",
    BORZO_API_KEY: "real-token",
    BORZO_WEBHOOK_SECRET: "real-secret",
    BORZO_BASE_URL: "https://robotapitest-in.borzodelivery.com",
    SHADOWFAX_ENABLED: "true",
    SHADOWFAX_API_KEY: "real-token",
    SHADOWFAX_CLIENT_CODE: "real-code",
    SHADOWFAX_WEBHOOK_SECRET: "real-secret",
    SHADOWFAX_CONTRACT_VERIFIED: "true",
    SHADOWFAX_BASE_URL: "https://hlbackend.staging.shadowfax.in",
  });
  assert.equal(result.borzo.ready, false);
  assert.ok(result.borzo.reasons.some((r) => /TEST host/.test(r)));
  assert.equal(result.shadowfax.ready, false);
  assert.ok(result.shadowfax.reasons.some((r) => /staging host/.test(r)));

  const placeholder = evaluateCourierEnv({
    BORZO_ENABLED: "true",
    BORZO_API_KEY: "   ",
    BORZO_WEBHOOK_SECRET: "mock-secret",
    SHADOWFAX_ENABLED: "true",
    SHADOWFAX_API_KEY: "key",
    SHADOWFAX_CLIENT_CODE: "code",
    SHADOWFAX_WEBHOOK_SECRET: "secret",
    SHADOWFAX_CONTRACT_VERIFIED: "false",
  });
  assert.equal(placeholder.borzo.ready, false);
  assert.equal(placeholder.shadowfax.ready, false);
  assert.ok(placeholder.shadowfax.reasons.some((r) => /CONTRACT_VERIFIED/.test(r)));
});

test("courier evaluator accepts explicit live hosts and Borzo's documented versioned base", () => {
  const result = evaluateCourierEnv({
    BORZO_ENABLED: "true",
    BORZO_API_KEY: "real-token",
    BORZO_WEBHOOK_SECRET: "real-secret",
    BORZO_BASE_URL: "https://robot-in.borzodelivery.com/api/business/1.8",
    SHADOWFAX_ENABLED: "true",
    SHADOWFAX_API_KEY: "real-token",
    SHADOWFAX_CLIENT_CODE: "real-code",
    SHADOWFAX_WEBHOOK_SECRET: "real-secret",
    SHADOWFAX_CONTRACT_VERIFIED: "true",
    SHADOWFAX_HMAC_CONFIRMED: "true",
    SHADOWFAX_BASE_URL: "https://api.shadowfax.in",
  });
  assert.equal(result.borzo.ready, true);
  assert.equal(result.borzo.host, "robot-in.borzodelivery.com");
  assert.equal(result.shadowfax.ready, true);
  assert.equal(result.shadowfax.host, "api.shadowfax.in");

  const missingHmac = evaluateCourierEnv({
    SHADOWFAX_ENABLED: "true",
    SHADOWFAX_API_KEY: "real-token",
    SHADOWFAX_CLIENT_CODE: "real-code",
    SHADOWFAX_WEBHOOK_SECRET: "real-secret",
    SHADOWFAX_CONTRACT_VERIFIED: "true",
    SHADOWFAX_HMAC_CONFIRMED: "false",
  });
  assert.equal(missingHmac.shadowfax.ready, false);
  assert.ok(missingHmac.shadowfax.reasons.some((r) => /SHADOWFAX_HMAC_CONFIRMED/.test(r)));
});

test("courier enabled flags mirror the runtime's exact \"false\" comparison", () => {
  // env.ts: BORZO_ENABLED !== "false" / SHADOWFAX_ENABLED !== "false" - no
  // trim, no case folding. "False" and " false " leave the provider ENABLED,
  // so missing credentials block instead of skipping the checks.
  const mixedCase = evaluateCourierEnv({ BORZO_ENABLED: "False", SHADOWFAX_ENABLED: " false " });
  assert.equal(mixedCase.borzo.disabled, false);
  assert.equal(mixedCase.shadowfax.disabled, false);
  assert.ok(mixedCase.borzo.reasons.some((r) => /BORZO_API_KEY/.test(r)));
  assert.ok(mixedCase.shadowfax.reasons.some((r) => /SHADOWFAX_API_KEY/.test(r)));

  const exact = evaluateCourierEnv({ BORZO_ENABLED: "false", SHADOWFAX_ENABLED: "false" });
  assert.equal(exact.borzo.disabled, true);
  assert.equal(exact.shadowfax.disabled, true);
});

test("local profile blocks a courier whose flag is not the exact runtime false", () => {
  // "False" is not "false": the runtime keeps Borzo enabled, so an empty key
  // must block rather than be skipped as a disabled optional courier.
  const mixedCase = makeLocalFixture(validServerEnv(["BORZO_ENABLED=False", "BORZO_API_KEY=", "BORZO_WEBHOOK_SECRET="]));
  try {
    const check = checkById(mixedCase)["borzo.live_ready"];
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /BORZO_API_KEY/);
  } finally {
    rmSync(mixedCase, { recursive: true, force: true });
  }

  const exact = makeLocalFixture(validServerEnv(["BORZO_ENABLED=false", "BORZO_API_KEY=", "BORZO_WEBHOOK_SECRET="]));
  try {
    assert.equal(checkById(exact)["borzo.live_ready"].status, "WARN");
  } finally {
    rmSync(exact, { recursive: true, force: true });
  }
});

function checkById(root) {
  return Object.fromEntries(evaluateLocalReadiness(root).checks.map((c) => [c.id, c]));
}

test("local Petpooja profile accepts runtime truthy flags but requires the live host and non-placeholder credentials", () => {
  const truthy = makeLocalFixture(validServerEnv(["PETPOOJA_ENABLED=1"]));
  try {
    // env.ts parsePetpoojaEnabled accepts true/1/yes/on (case-insensitive).
    assert.equal(checkById(truthy)["petpooja.live_profile"].status, "PASS");
  } finally {
    rmSync(truthy, { recursive: true, force: true });
  }

  const disabled = makeLocalFixture(validServerEnv(["PETPOOJA_ENABLED=no"]));
  try {
    const check = checkById(disabled)["petpooja.live_profile"];
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /PETPOOJA_ENABLED/);
  } finally {
    rmSync(disabled, { recursive: true, force: true });
  }

  const arbitraryHost = makeLocalFixture(
    validServerEnv(["PETPOOJA_ORDER_URL=https://asia-south1-burgonomics-prod.cloudfunctions.net/api"]),
  );
  try {
    const check = checkById(arbitraryHost)["petpooja.live_profile"];
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /documented live host pponlineordercb\.petpooja\.com/);
  } finally {
    rmSync(arbitraryHost, { recursive: true, force: true });
  }

  const devHost = makeLocalFixture(
    validServerEnv(["PETPOOJA_MENU_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus"]),
  );
  try {
    const check = checkById(devHost)["petpooja.live_profile"];
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /staging\/sandbox host/);
  } finally {
    rmSync(devHost, { recursive: true, force: true });
  }

  const placeholder = makeLocalFixture(validServerEnv(["PETPOOJA_APP_KEY=mock-app-key"]));
  try {
    const check = checkById(placeholder)["petpooja.live_profile"];
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /PETPOOJA_APP_KEY looks like a placeholder/);
  } finally {
    rmSync(placeholder, { recursive: true, force: true });
  }
});

test("stock push follows the exact-string runtime flag and rejects staging stock hosts", () => {
  const exact = makeLocalFixture(
    validServerEnv([
      "PETPOOJA_STOCK_PUSH_ENABLED=true",
      "PETPOOJA_STOCK_URL=https://pponlineordercb.petpooja.com/update_item_stock",
    ]),
  );
  try {
    assert.equal(checkById(exact)["petpooja.stock_push"].status, "PASS");
  } finally {
    rmSync(exact, { recursive: true, force: true });
  }

  // env.ts compares the EXACT string: TRUE/1 leave the push disabled.
  const caseFolded = makeLocalFixture(validServerEnv(["PETPOOJA_STOCK_PUSH_ENABLED=TRUE"]));
  try {
    assert.equal(checkById(caseFolded)["petpooja.stock_push"].status, "WARN");
  } finally {
    rmSync(caseFolded, { recursive: true, force: true });
  }

  const staging = makeLocalFixture(
    validServerEnv([
      "PETPOOJA_STOCK_PUSH_ENABLED=true",
      "PETPOOJA_STOCK_URL=https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_item_stock",
    ]),
  );
  try {
    const check = checkById(staging)["petpooja.stock_push"];
    assert.equal(check.status, "BLOCK");
    assert.match(check.detail, /staging\/sandbox host/);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  const notHttps = makeLocalFixture(
    validServerEnv(["PETPOOJA_STOCK_PUSH_ENABLED=true", "PETPOOJA_STOCK_URL=http://pponlineordercb.petpooja.com/update_item_stock"]),
  );
  try {
    assert.equal(checkById(notHttps)["petpooja.stock_push"].status, "BLOCK");
  } finally {
    rmSync(notHttps, { recursive: true, force: true });
  }
});

test("Firestore readiness passes the corrected HL Road snapshot", () => {
  const result = evaluateFirestoreReadiness(validFirestoreSnapshot());
  assert.deepEqual(result.checks.filter((c) => c.status === "BLOCK"), []);
  assert.equal(result.ok, true);
  const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
  assert.equal(byId["firestore.branch_secret"].status, "PASS");
  assert.equal(byId["firestore.pos_products"].status, "PASS");
  assert.match(byId["firestore.pos_products"].detail, /2 POS-mapped tax-exclusive products under dzk8i3gy/);
  assert.match(byId["firestore.pos_products"].detail, /56 legacy rest_navrangpura products excluded/);
  assert.equal(byId["firestore.menu_sync"].status, "PASS");
  assert.equal(byId["firestore.storefront_hours"].status, "PASS");
  assert.equal(byId["firestore.storefront_coordinates"].status, "PASS");
});

test("Firestore readiness blocks cash orders when HL Road cashOnDelivery is not enabled", () => {
  const missing = validFirestoreSnapshot();
  delete missing.branch.cashOnDelivery;
  const missingCheck = evaluateFirestoreReadiness(missing).checks.find(
    (c) => c.id === "firestore.cash_on_delivery",
  );
  assert.equal(missingCheck.status, "BLOCK");
  assert.match(missingCheck.detail, /COD_UNAVAILABLE/);

  const disabled = validFirestoreSnapshot();
  disabled.branch.cashOnDelivery.enabled = false;
  assert.equal(
    evaluateFirestoreReadiness(disabled).checks.find((c) => c.id === "firestore.cash_on_delivery").status,
    "BLOCK",
  );

  const enabled = evaluateFirestoreReadiness(validFirestoreSnapshot()).checks.find(
    (c) => c.id === "firestore.cash_on_delivery",
  );
  assert.equal(enabled.status, "PASS");
  assert.match(enabled.detail, /cap Rs\.5000/);
});

test("Firestore readiness blocks an inactive branch or a non-active status", () => {
  const branchCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.branch");

  const inactive = validFirestoreSnapshot();
  inactive.branch.active = false;
  const inactiveCheck = branchCheck(inactive);
  assert.equal(inactiveCheck.status, "BLOCK");
  assert.match(inactiveCheck.detail, /branch is not active/);

  const wrongStatus = validFirestoreSnapshot();
  wrongStatus.branch.status = "suspended";
  const statusCheck = branchCheck(wrongStatus);
  assert.equal(statusCheck.status, "BLOCK");
  assert.match(statusCheck.detail, /branch status is suspended/);
});

test("Firestore readiness blocks stale restId binding, split numeric products and non-exclusive tax", () => {
  const wrongSecret = validFirestoreSnapshot();
  wrongSecret.branchSecrets.petpoojaStoreId = HL_PETPOOJA_ALIAS;
  assert.ok(evaluateFirestoreReadiness(wrongSecret).checks.some((c) => c.id === "firestore.branch_secret" && c.status === "BLOCK"));

  const splitProducts = validFirestoreSnapshot();
  splitProducts.numericRestProductCount = 40;
  assert.ok(evaluateFirestoreReadiness(splitProducts).checks.some((c) => c.id === "firestore.pos_products" && c.status === "BLOCK"));

  const inclusiveTax = validFirestoreSnapshot();
  inclusiveTax.posProducts[0].petpoojaTaxInclusive = true;
  assert.ok(evaluateFirestoreReadiness(inclusiveTax).checks.some((c) => c.id === "firestore.pos_products" && c.status === "BLOCK"));

  // branch.petpoojaItemCount is a monotonic high-water mark, not an equality
  // with the product rows currently resolving: a higher mark must not block.
  const highWaterMark = validFirestoreSnapshot();
  highWaterMark.branch.petpoojaItemCount = 47;
  const highWaterResult = evaluateFirestoreReadiness(highWaterMark);
  assert.equal(highWaterResult.ok, true);
  assert.ok(highWaterResult.checks.some((c) => c.id === "firestore.pos_products" && c.status === "PASS"));

  // Stored numeric ids are normalised to strings before comparison (numeric
  // alias 135148 === "135148"), exactly like normalizeOutletBindingValue.
  const numericAlias = validFirestoreSnapshot();
  numericAlias.branchSecrets.petpoojaRestId = Number(HL_PETPOOJA_ALIAS);
  assert.ok(evaluateFirestoreReadiness(numericAlias).checks.some((c) => c.id === "firestore.branch_secret" && c.status === "PASS"));
});

test("Firestore readiness blocks pricing/link/sync/staff failures and warns on a divergent pin", () => {
  const staleLink = validFirestoreSnapshot();
  staleLink.adminPrivate.petpoojaRestId = "rest_navrangpura";
  assert.ok(evaluateFirestoreReadiness(staleLink).checks.some((c) => c.id === "firestore.storefront_link" && c.status === "BLOCK"));

  const threshold = validFirestoreSnapshot();
  threshold.store.pricing.freeDeliveryThreshold = 499;
  assert.ok(evaluateFirestoreReadiness(threshold).checks.some((c) => c.id === "firestore.storefront_pricing" && c.status === "BLOCK"));

  const sync = validFirestoreSnapshot();
  sync.syncLogs = [
    { data: { storeId: HL_BRANCH_ID, status: "FAILED", error: "vendor failed", deleted: 0, catalogueReady: false, createdAt: "2026-12-21T09:00:00.000Z" } },
    { data: { storeId: HL_BRANCH_ID, status: "COMPLETED", error: null, deleted: 0, catalogueReady: true, createdAt: "2026-12-21T08:00:00.000Z", updated: 2 } },
  ];
  assert.ok(evaluateFirestoreReadiness(sync).checks.some((c) => c.id === "firestore.menu_sync" && c.status === "BLOCK"));

  const staff = validFirestoreSnapshot();
  staff.admins = [];
  assert.ok(evaluateFirestoreReadiness(staff).checks.some((c) => c.id === "firestore.staff_access" && c.status === "BLOCK"));

  const pin = validFirestoreSnapshot();
  pin.store.lat = 23.044;
  pin.store.lng = 72.556;
  const pinResult = evaluateFirestoreReadiness(pin);
  assert.equal(pinResult.ok, true);
  assert.ok(pinResult.checks.some((c) => c.id === "firestore.pickup_pin" && c.status === "WARN"));
  assert.ok(haversineKm({ lat: 23.0371, lng: 72.5484 }, { lat: 23.044, lng: 72.556 }) > 0.25);
});

test("Firestore menu sync uses the newest real hl-road row, never another store or a simulated row", () => {
  const interleaved = validFirestoreSnapshot();
  interleaved.syncLogs = [
    // Newer, but another store's failed sync must not shadow hl-road.
    { id: "other-store", data: { storeId: "str_999", status: "FAILED", error: "other store failure", createdAt: "2026-12-21T10:00:00.000Z" } },
    // Newer and hl-road, but written in mock mode: not real evidence.
    {
      id: "simulated",
      data: {
        storeId: HL_BRANCH_ID,
        status: "COMPLETED",
        error: null,
        deleted: 0,
        catalogueReady: true,
        createdAt: "2026-12-21T09:30:00.000Z",
        simulated: true,
      },
    },
    {
      id: "hl-real",
      data: {
        storeId: HL_BRANCH_ID,
        status: "COMPLETED",
        error: null,
        deleted: 0,
        catalogueReady: true,
        createdAt: "2026-12-21T08:36:32.997Z",
        created: 0,
        updated: 2,
        simulated: false,
      },
    },
  ];
  const passed = evaluateFirestoreReadiness(interleaved).checks.find((c) => c.id === "firestore.menu_sync");
  assert.equal(passed.status, "PASS");
  assert.match(passed.detail, /2026-12-21T08:36:32\.997Z/);

  const untrustedOnly = validFirestoreSnapshot();
  untrustedOnly.syncLogs = [
    { data: { storeId: "str_999", status: "COMPLETED", catalogueReady: true, createdAt: "2026-12-21T10:00:00.000Z" } },
    { data: { storeId: HL_BRANCH_ID, status: "COMPLETED", catalogueReady: true, createdAt: "2026-12-21T09:00:00.000Z", simulated: true } },
  ];
  const blocked = evaluateFirestoreReadiness(untrustedOnly).checks.find((c) => c.id === "firestore.menu_sync");
  assert.equal(blocked.status, "BLOCK");
  assert.match(blocked.detail, /ignored 2 row/);
});

test("Firestore menu sync orders createdAt by timestamp, not lexicographically", () => {
  const snapshot = validFirestoreSnapshot();
  snapshot.syncLogs = [
    // Lexicographically newer ('Z' > '.'), but 09:00:00Z is OLDER than
    // 09:00:00.5Z - string sorting picked the failed row.
    { id: "whole-second", data: { storeId: HL_BRANCH_ID, status: "FAILED", error: "old failure", createdAt: "2026-12-21T09:00:00Z" } },
    {
      id: "fractional",
      data: { storeId: HL_BRANCH_ID, status: "COMPLETED", error: null, deleted: 0, catalogueReady: true, createdAt: "2026-12-21T09:00:00.5Z", updated: 2 },
    },
  ];
  const check = evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.menu_sync");
  assert.equal(check.status, "PASS");
  assert.match(check.detail, /2026-12-21T09:00:00\.5Z/);

  // An unparseable createdAt never outranks a real row.
  const unparseable = validFirestoreSnapshot();
  unparseable.syncLogs = [
    { id: "garbage", data: { storeId: HL_BRANCH_ID, status: "FAILED", error: "garbage time", createdAt: "not-a-date" } },
    { id: "real", data: { storeId: HL_BRANCH_ID, status: "COMPLETED", error: null, deleted: 0, catalogueReady: true, createdAt: "2026-12-21T08:00:00Z" } },
  ];
  assert.equal(
    evaluateFirestoreReadiness(unparseable).checks.find((c) => c.id === "firestore.menu_sync").status,
    "PASS",
  );
});

test("Firestore menu sync freshness is enforced only when now is injected", () => {
  // Fixture row: createdAt 2026-12-21T08:36:32.997Z.
  const snapshot = validFirestoreSnapshot();
  const syncCheck = (result) => result.checks.find((c) => c.id === "firestore.menu_sync");

  const fresh = evaluateFirestoreReadiness(snapshot, { now: new Date("2026-12-21T10:00:00Z") });
  assert.equal(syncCheck(fresh).status, "PASS");

  const stale = evaluateFirestoreReadiness(snapshot, { now: new Date("2026-12-23T10:00:00Z") });
  assert.equal(syncCheck(stale).status, "BLOCK");
  assert.match(syncCheck(stale).detail, /h old \(max 24h\)/);

  const unparseable = validFirestoreSnapshot();
  unparseable.syncLogs[0].data.createdAt = "not-a-date";
  const bad = evaluateFirestoreReadiness(unparseable, { now: new Date("2026-12-21T10:00:00Z") });
  assert.equal(syncCheck(bad).status, "BLOCK");
  assert.match(syncCheck(bad).detail, /freshness cannot be proven/);

  // Without an injected now the evaluator stays pure: no wall-clock read.
  assert.equal(syncCheck(evaluateFirestoreReadiness(snapshot)).status, "PASS");
  assert.equal(syncCheck(evaluateFirestoreReadiness(unparseable)).status, "PASS");
});

test("Firestore menu sync freshness is advisory in push-only mode", () => {
  const snapshot = validFirestoreSnapshot();
  const syncCheck = (result) => result.checks.find((c) => c.id === "firestore.menu_sync");

  const stalePushOnly = evaluateFirestoreReadiness(snapshot, {
    now: new Date("2026-12-23T10:00:00Z"),
    menuPullEnabled: false,
  });
  assert.equal(syncCheck(stalePushOnly).status, "WARN");
  assert.match(syncCheck(stalePushOnly).detail, /push-only/);

  const unparseablePushOnly = validFirestoreSnapshot();
  unparseablePushOnly.syncLogs[0].data.createdAt = "not-a-date";
  assert.equal(
    syncCheck(evaluateFirestoreReadiness(unparseablePushOnly, { now: new Date(), menuPullEnabled: false })).status,
    "WARN",
  );

  // A failed/incomplete latest sync still blocks even when pull is off.
  const failedPushOnly = validFirestoreSnapshot();
  failedPushOnly.syncLogs[0].data.status = "FAILED";
  assert.equal(
    syncCheck(evaluateFirestoreReadiness(failedPushOnly, { now: new Date(), menuPullEnabled: false })).status,
    "BLOCK",
  );

  // Default remains strict when the caller does not say pull is off.
  assert.equal(
    syncCheck(evaluateFirestoreReadiness(snapshot, { now: new Date("2026-12-23T10:00:00Z") })).status,
    "BLOCK",
  );
});

test("Firestore staff access joins admin roles to the same user profile read by uid", () => {
  const staffCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.staff_access");

  const inactiveProfile = validFirestoreSnapshot();
  inactiveProfile.userProfiles = { "owner-uid": { active: false } };
  assert.equal(staffCheck(inactiveProfile).status, "BLOCK");

  const missingProfile = validFirestoreSnapshot();
  missingProfile.userProfiles = {};
  assert.equal(staffCheck(missingProfile).status, "BLOCK");

  // The whole-collection users list is no longer consulted: an unrelated
  // active user must not satisfy the owner's missing profile.
  const unrelatedActiveUser = validFirestoreSnapshot();
  unrelatedActiveUser.userProfiles = { "someone-else": { active: true } };
  unrelatedActiveUser.users = [{ id: "someone-else", data: { active: true } }];
  assert.equal(staffCheck(unrelatedActiveUser).status, "BLOCK");

  // ... while the direct users/{uid} read of the owner is authoritative even
  // when a stale users list omits the owner entirely.
  const directProfile = validFirestoreSnapshot();
  directProfile.users = [];
  directProfile.userProfiles = { "owner-uid": { active: true } };
  assert.equal(staffCheck(directProfile).status, "PASS");

  // The lookup accepts a Map as well as a plain uid -> profile object.
  const mapLookup = validFirestoreSnapshot();
  mapLookup.userProfiles = new Map([["owner-uid", { active: true }]]);
  assert.equal(staffCheck(mapLookup).status, "PASS");

  const developer = validFirestoreSnapshot();
  developer.admins = [{ id: "dev-uid", data: { role: "developer", active: true } }];
  developer.userProfiles = { "dev-uid": { active: true } };
  assert.equal(staffCheck(developer).status, "PASS");
});

test("Firestore pricing blocks a missing, non-numeric or NaN gstRate in store and app settings", () => {
  const mutations = [
    (snapshot) => {
      delete snapshot.store.pricing.gstRate;
    },
    (snapshot) => {
      snapshot.store.pricing.gstRate = "not-a-number";
    },
    (snapshot) => {
      snapshot.store.pricing.gstRate = Number.NaN;
    },
    (snapshot) => {
      delete snapshot.appSettings.pricing.gstRate;
    },
    (snapshot) => {
      snapshot.appSettings.pricing.gstRate = "abc";
    },
    (snapshot) => {
      snapshot.appSettings.pricing.gstRate = Number.NaN;
    },
  ];
  for (const mutate of mutations) {
    const snapshot = validFirestoreSnapshot();
    mutate(snapshot);
    assert.ok(
      evaluateFirestoreReadiness(snapshot).checks.some((c) => c.id === "firestore.storefront_pricing" && c.status === "BLOCK"),
      `expected a BLOCK after mutation ${mutate}`,
    );
  }
});

test("Firestore readiness falls back to admin hours only when the storefront hours are absent", () => {
  const hoursCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.storefront_hours");
  const mirrorCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.admin_mirror");

  assert.equal(hoursCheck(validFirestoreSnapshot()).status, "PASS");

  // storesService attaches the admin mirror only when mapHours(store.hours)
  // is null: a missing storefront window is rescued by a valid mirror.
  const missing = validFirestoreSnapshot();
  delete missing.store.hours;
  const rescued = hoursCheck(missing);
  assert.equal(rescued.status, "WARN");
  assert.match(rescued.detail, /stores\/str_001\.hours missing/);
  assert.match(rescued.detail, /falls back to a valid admin_stores\/str_001\.hours/);
  assert.equal(evaluateFirestoreReadiness(missing).ok, true);

  // Neither source usable: checkout fails closed.
  const missingBoth = validFirestoreSnapshot();
  delete missingBoth.store.hours;
  delete missingBoth.adminStore.hours;
  assert.equal(hoursCheck(missingBoth).status, "BLOCK");
  assert.match(hoursCheck(missingBoth).detail, /admin_stores\/str_001\.hours missing or invalid shape/);

  // An invalid-shaped storefront hours map is also treated as absent by
  // mapHours, so the mirror still applies.
  const invalidShape = validFirestoreSnapshot();
  invalidShape.store.hours = { open: 11, close: "11:30 PM" };
  assert.equal(hoursCheck(invalidShape).status, "WARN");
  assert.match(hoursCheck(invalidShape).detail, /falls back/);

  // Present-but-unparseable storefront hours are mapped non-null by
  // storesService, so the admin mirror is never read: BLOCK with hoursInvalid.
  const malformed = validFirestoreSnapshot();
  malformed.store.hours = { open: "noon", close: "11:30 PM" };
  assert.equal(hoursCheck(malformed).status, "BLOCK");
  assert.match(hoursCheck(malformed).detail, /hoursInvalid/);
  assert.match(hoursCheck(malformed).detail, /unparseable/);

  // A zero-length window (open == close) is just as unusable as a missing one.
  const zeroLength = validFirestoreSnapshot();
  zeroLength.store.hours = { open: "11:00 AM", close: "11:00 AM" };
  assert.equal(hoursCheck(zeroLength).status, "BLOCK");
  assert.match(hoursCheck(zeroLength).detail, /hoursInvalid/);
  assert.match(hoursCheck(zeroLength).detail, /open equals close/);

  // admin_stores is only the checkout fallback: a bad mirror warns.
  const adminMissing = validFirestoreSnapshot();
  delete adminMissing.adminStore.hours;
  assert.equal(mirrorCheck(adminMissing).status, "WARN");
  assert.match(mirrorCheck(adminMissing).detail, /admin_stores\/str_001\.hours missing/);
  assert.equal(hoursCheck(adminMissing).status, "PASS");

  const adminMalformed = validFirestoreSnapshot();
  adminMalformed.adminStore.hours = { open: "11:00 AM", close: "later" };
  assert.equal(mirrorCheck(adminMalformed).status, "WARN");
  assert.match(mirrorCheck(adminMalformed).detail, /admin_stores\/str_001\.hours open\/close/);

  // Divergence from the branch record is advisory, not a blocker.
  const divergent = validFirestoreSnapshot();
  divergent.store.hours = { open: "10:00 AM", close: "10:00 PM" };
  const divergentCheck = hoursCheck(divergent);
  assert.equal(divergentCheck.status, "WARN");
  assert.match(divergentCheck.detail, /branch\.operatingHours/);
});

test("Firestore branch hours reject a zero-length operating window", () => {
  const branchCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.branch_hours");

  assert.equal(branchCheck(validFirestoreSnapshot()).status, "PASS");

  const zeroLength = validFirestoreSnapshot();
  zeroLength.branch.operatingHours = { open: "11:00 AM", close: "11:00 AM" };
  const check = branchCheck(zeroLength);
  assert.equal(check.status, "BLOCK");
  assert.match(check.detail, /open equals close/);
});

test("Firestore branch taxes accept any captured subset that composes 5% and block unsupported catalogues", () => {
  const taxCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.branch_taxes");

  assert.equal(taxCheck(validFirestoreSnapshot()).status, "PASS");

  // Mixed-rate outlet catalogue: CGST 2.5 + SGST 2.5 + a packing/service row
  // at 18% (23% total). The runtime selects the 2.5 + 2.5 subset for the 5%
  // food GST, so the total must not block.
  const mixed = validFirestoreSnapshot();
  mixed.branch.petpoojaTaxes = [
    { id: "3928", name: "CGST", rate: 2.5 },
    { id: "3929", name: "SGST", rate: 2.5 },
    { id: "3930", name: "Packing", rate: 18 },
  ];
  const mixedCheck = taxCheck(mixed);
  assert.equal(mixedCheck.status, "PASS");
  assert.match(mixedCheck.detail, /CGST 2\.5% \+ SGST 2\.5%/);

  // A single 5% row is representable too.
  const single = validFirestoreSnapshot();
  single.branch.petpoojaTaxes = [{ id: "3927", name: "GST", rate: 5 }];
  assert.equal(taxCheck(single).status, "PASS");

  // Tolerance mirrors the runtime (0.05 percentage points).
  const tolerance = validFirestoreSnapshot();
  tolerance.branch.petpoojaTaxes = [{ id: "3927", name: "GST", rate: 4.96 }];
  assert.equal(taxCheck(tolerance).status, "PASS");

  // Missing tax config still blocks.
  const missing = validFirestoreSnapshot();
  delete missing.branch.petpoojaTaxes;
  assert.equal(taxCheck(missing).status, "BLOCK");

  // Positive rows with no subset summing to 5% block.
  const unsupported = validFirestoreSnapshot();
  unsupported.branch.petpoojaTaxes = [{ id: "3931", name: "GST 12", rate: 12 }];
  assert.equal(taxCheck(unsupported).status, "BLOCK");

  // Rows without an outlet id cannot be sent as item_tax ids.
  const noIds = validFirestoreSnapshot();
  noIds.branch.petpoojaTaxes = [
    { name: "CGST", rate: 2.5 },
    { name: "SGST", rate: 2.5 },
  ];
  assert.equal(taxCheck(noIds).status, "BLOCK");

  // Zero/negative rates are not usable rows.
  const zero = validFirestoreSnapshot();
  zero.branch.petpoojaTaxes = [
    { id: "a", name: "CGST", rate: 0 },
    { id: "b", name: "SGST", rate: 2.5 },
    { id: "c", name: "Other", rate: -2.5 },
  ];
  assert.equal(taxCheck(zero).status, "BLOCK");
});

test("Firestore storefront_link blocks a staff close but not a Petpooja-owned marker", () => {
  const linkCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.storefront_link");

  const staffClosed = validFirestoreSnapshot();
  staffClosed.store.storeStatusOverride = true;
  staffClosed.store.storeStatusSource = "manual";
  const blocked = linkCheck(staffClosed);
  assert.equal(blocked.status, "BLOCK");
  assert.match(blocked.detail, /closed by staff/);

  // No recorded source still counts as a staff close (the customer gate does
  // the same), while a Petpooja-stamped marker is POS-owned.
  const noSource = validFirestoreSnapshot();
  noSource.store.storeStatusOverride = true;
  assert.equal(linkCheck(noSource).status, "BLOCK");

  const posOwned = validFirestoreSnapshot();
  posOwned.store.storeStatusOverride = true;
  posOwned.store.storeStatusSource = "petpooja";
  assert.equal(linkCheck(posOwned).status, "PASS");
});

test("Firestore readiness mirrors mapStoreDoc's pin coercion and blocks a dropped store", () => {
  const coordCheck = (snapshot) =>
    evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.storefront_coordinates");

  assert.equal(coordCheck(validFirestoreSnapshot()).status, "PASS");

  // mapStoreDoc drops any store without finite lat/lng (or latitude/longitude).
  const missing = validFirestoreSnapshot();
  delete missing.store.lat;
  delete missing.store.lng;
  assert.equal(coordCheck(missing).status, "BLOCK");

  // Numeric strings are coerced with Number, exactly like toFiniteNumber.
  const numericStrings = validFirestoreSnapshot();
  numericStrings.store.lat = "23.0371";
  numericStrings.store.lng = " 72.5484 ";
  assert.equal(coordCheck(numericStrings).status, "PASS");

  // `lat ?? latitude`: an empty-string lat is NOT nullish, so it blocks
  // instead of falling through to a valid latitude.
  const emptyLat = validFirestoreSnapshot();
  emptyLat.store.lat = "";
  emptyLat.store.latitude = 23.0371;
  assert.equal(coordCheck(emptyLat).status, "BLOCK");

  // Non-numeric and non-finite values block.
  const notANumber = validFirestoreSnapshot();
  notANumber.store.lat = "not-a-number";
  assert.equal(coordCheck(notANumber).status, "BLOCK");

  const nonFinite = validFirestoreSnapshot();
  nonFinite.store.lng = Number.NaN;
  assert.equal(coordCheck(nonFinite).status, "BLOCK");

  // Deliberately stricter than mapStoreDoc, which accepts 0: a zero
  // coordinate is in the Gulf of Guinea, never the HL Road outlet.
  const zero = validFirestoreSnapshot();
  zero.store.lat = 0;
  assert.equal(coordCheck(zero).status, "BLOCK");

  // latitude/longitude is the alternative field pair mapStoreDoc accepts.
  const alternative = validFirestoreSnapshot();
  delete alternative.store.lat;
  delete alternative.store.lng;
  alternative.store.latitude = 23.0371;
  alternative.store.longitude = 72.5484;
  assert.equal(coordCheck(alternative).status, "PASS");

  // The admin mirror pin is advisory only.
  const adminMissing = validFirestoreSnapshot();
  delete adminMissing.adminStore.lat;
  delete adminMissing.adminStore.lng;
  const mirror = evaluateFirestoreReadiness(adminMissing).checks.find((c) => c.id === "firestore.admin_mirror");
  assert.equal(mirror.status, "WARN");
  assert.match(mirror.detail, /coordinates/);
});

test("Firestore readiness blocks POS products not mapped to the hl-road branch", () => {
  const productCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.pos_products");

  assert.equal(productCheck(validFirestoreSnapshot()).status, "PASS");

  // createOnlineDraft/createCashOrder refuse an item whose branchId differs
  // from the resolved branch.
  const otherBranch = validFirestoreSnapshot();
  otherBranch.posProducts[0].branchId = "other-branch";
  assert.equal(productCheck(otherBranch).status, "BLOCK");
  assert.match(productCheck(otherBranch).detail, /branchId/);

  const missingBranch = validFirestoreSnapshot();
  delete missingBranch.posProducts[1].branchId;
  assert.equal(productCheck(missingBranch).status, "BLOCK");
});

function fssaiBlockingLegalFacts() {
  return [
    "**Status today: 0 facts missing, 1 facts unverified (1 release-blocking).**",
    "",
    "## Part 1 — missing facts (rendered as `[TO BE SUPPLIED: …]`)",
    "",
    "_No missing facts._",
    "",
    "## Part 2 — printed but unverified (no mark on the page; 1 release-blocking)",
    "",
    "### C1. FSSAI licence number for each outlet",
    "",
    "- **Token id:** `fssai-per-outlet`",
    "- **Release impact:** **BLOCKS store submission until confirmed.**",
    "",
  ].join("\n");
}

function ownerAcceptanceRecord() {
  return {
    schemaVersion: 1,
    acceptances: [
      {
        factId: "fssai-per-outlet",
        scope: ["functions-full-rollout"],
        excludedScopes: ["store-submission"],
        acceptedBy: "Jesal Pande (owner)",
        acceptedAt: "2026-12-21",
        expiresAt: "2027-01-20",
        ownerInstruction: "Owner chat instruction 2026-12-21: skip the per-outlet FSSAI licence for now.",
        reason: "The real per-outlet licence is not available yet.",
        acknowledgedConsequences: ["Store submission remains blocked until the real licence is recorded."],
      },
    ],
  };
}

test("local readiness surfaces an owner-accepted legal risk as a WARN, never a blocker", () => {
  const root = makeLocalFixture();
  try {
    write(path.join(root, "burgonomics-foundation-core/LEGAL-FACTS-NEEDED.md"), fssaiBlockingLegalFacts());
    write(path.join(root, "_config/owner-risk-acceptances.json"), JSON.stringify(ownerAcceptanceRecord()));

    // 2026-12-22T00:00Z = 2026-12-22 IST, one day after the acceptance.
    const result = evaluateLocalReadiness(root, { now: new Date("2026-12-22T00:00:00Z") });
    assert.equal(
      result.ok,
      true,
      JSON.stringify(result.checks.filter((c) => c.status === "BLOCK")),
    );
    const warning = result.checks.find((c) => c.id === "rollout.warning.1");
    assert.ok(warning, JSON.stringify(result.checks));
    assert.equal(warning.status, "WARN");
    assert.match(warning.detail, /OWNER-ACCEPTED LEGAL RISK: fssai-per-outlet/);
    assert.doesNotMatch(warning.detail, /^::warning::/);

    // Summary counters stay consistent with the checks (the warning never
    // becomes a blocker).
    assert.equal(result.blockers, result.checks.filter((c) => c.status === "BLOCK").length);
    assert.equal(result.warnings, result.checks.filter((c) => c.status === "WARN").length);
    assert.ok(result.warnings >= 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("endpoint readiness passes only when full API and fresh hosting are live", () => {
  const good = evaluateEndpointSnapshot({
    health: { status: 200, body: { status: "healthy", timestamp: "2026-12-21T09:00:00.000Z" } },
    menuScope: { status: 200, body: { restId: "dzk8i3gy" } },
    checkoutConfig: {
      status: 200,
      body: { branchId: "hl-road", acceptsOnline: true, pricing: { freeDeliveryThreshold: 300 } },
    },
    legalTerms: { status: 200, text: "Privacy Policy - support@burgonomics.com - prices exclude GST, added at checkout" },
  });
  assert.equal(good.ok, true);

  const blocked = evaluateEndpointSnapshot({
    health: { status: 200, body: { status: "healthy" } },
    menuScope: { status: 503, body: { code: "PETPOOJA_ONLY" } },
    checkoutConfig: { status: 503, body: { code: "PETPOOJA_ONLY" } },
    legalTerms: { status: 200, text: "1072XXXXXXXXXX privacy@burgonomics.com Data Protection Officer" },
  });
  assert.equal(blocked.ok, false);
  const byId = Object.fromEntries(blocked.checks.map((c) => [c.id, c]));
  assert.equal(byId["live.menu_scope"].status, "BLOCK");
  assert.match(byId["live.menu_scope"].detail, /PETPOOJA_ONLY/);
  assert.equal(byId["live.checkout_config"].status, "BLOCK");
  assert.equal(byId["live.hosting_legal"].status, "BLOCK");
});

test("endpoint legal terms must be non-empty and state both GST-exclusive facts", () => {
  const base = {
    health: { status: 200, body: { status: "healthy" } },
    menuScope: { status: 200, body: { restId: "dzk8i3gy" } },
    checkoutConfig: {
      status: 200,
      body: { branchId: "hl-road", acceptsOnline: true, pricing: { freeDeliveryThreshold: 300 } },
    },
  };
  const legalCheck = (text) =>
    evaluateEndpointSnapshot({ ...base, legalTerms: { status: 200, text } }).checks.find((c) => c.id === "live.hosting_legal");

  assert.equal(legalCheck("Prices exclude GST; GST is added at checkout.").status, "PASS");
  // HTTP 200 with an empty body proves nothing.
  assert.equal(legalCheck("").status, "BLOCK");
  assert.equal(legalCheck("   \n  ").status, "BLOCK");
  const missingCheckout = legalCheck("Prices exclude GST.");
  assert.equal(missingCheckout.status, "BLOCK");
  assert.match(missingCheckout.detail, /added at checkout/);
  const missingExclusive = legalCheck("GST is added at checkout.");
  assert.equal(missingExclusive.status, "BLOCK");
  assert.match(missingExclusive.detail, /exclude GST/);
});

// ---------------------------------------------------------------------------
// Deployed Cloud Functions runtime
// ---------------------------------------------------------------------------

function deployedApiSnapshot(environment = {}, extra = {}) {
  return {
    functions: [{ name: "api", state: "ACTIVE", environment, secretEnvironmentNames: [] }],
    scheduler: { count: 0, error: null },
    ...extra,
  };
}

/** Full production inventory: api + the scheduled/worker set and Scheduler jobs. */
function deployedFullSnapshot(environment = {}) {
  return {
    functions: [
      { name: "api", state: "ACTIVE", environment, secretEnvironmentNames: [] },
      { name: "petpoojaScheduler", state: "ACTIVE", environment: {} },
      { name: "dispatchScheduler", state: "ACTIVE", environment: {} },
    ],
    scheduler: { count: 25, error: null },
  };
}

function deployedCheckById(result) {
  return Object.fromEntries(result.checks.map((c) => [c.id, c]));
}

const DEPLOYED_PETPOOJA_ENV = {
  PETPOOJA_ENABLED: "true",
  PETPOOJA_APP_KEY: "present-app-key",
  PETPOOJA_APP_SECRET: "present-app-secret",
  PETPOOJA_ACCESS_TOKEN: "present-access-token",
  PETPOOJA_WEBHOOK_SECRET: "present-petpooja-hook",
  PETPOOJA_MENU_URL: "https://pponlineordercb.petpooja.com/mapped_restaurant_menus",
  PETPOOJA_ORDER_URL: "https://pponlineordercb.petpooja.com/save_order",
  PETPOOJA_CANCEL_URL: "https://pponlineordercb.petpooja.com/update_order_status",
};

const DEPLOYED_AUDIT_ENV = {
  ...DEPLOYED_PETPOOJA_ENV,
  PETPOOJA_ONLY: "true",
  RAZORPAY_KEY_ID: "",
  RAZORPAY_KEY_SECRET: "",
  RAZORPAY_WEBHOOK_SECRET: "present-webhook-secret",
  BORZO_ENABLED: "false",
  SHADOWFAX_ENABLED: "false",
  PORTER_ENABLED: "false",
  OTP_HMAC_SECRET: "present-otp-secret",
};

const DEPLOYED_FULL_ROLLOUT_ENV = {
  ...DEPLOYED_PETPOOJA_ENV,
  PETPOOJA_ONLY: "false",
  RAZORPAY_KEY_ID: "rzp_live_TestKey123456",
  RAZORPAY_KEY_SECRET: "present-key-secret",
  RAZORPAY_WEBHOOK_SECRET: "present-webhook-secret",
  OTP_HMAC_SECRET: "present-otp-secret",
  BORZO_ENABLED: "true",
  BORZO_API_KEY: "present-borzo-token",
  BORZO_WEBHOOK_SECRET: "present-borzo-hook",
  BORZO_BASE_URL: "https://robot-in.borzodelivery.com/api/business/1.8",
  SHADOWFAX_ENABLED: "false",
  PORTER_ENABLED: "false",
};

test("deployed runtime blocks PETPOOJA_ONLY=true and reports the rest as supporting detail", () => {
  const result = evaluateDeployedFunctionReadiness(deployedApiSnapshot(DEPLOYED_AUDIT_ENV));
  const byId = deployedCheckById(result);

  assert.equal(byId["live.deployed_function.petpooja_only"].status, "BLOCK");
  assert.match(byId["live.deployed_function.petpooja_only"].detail, /PETPOOJA_ONLY=true/);
  assert.match(byId["live.deployed_function.petpooja_only"].detail, /503/);

  // PETPOOJA_ONLY already blocks: payments/courier are supporting WARNs, not
  // duplicate blockers.
  assert.equal(byId["live.deployed_function.razorpay"].status, "WARN");
  assert.match(byId["live.deployed_function.razorpay"].detail, /supporting only/);
  assert.match(byId["live.deployed_function.razorpay"].detail, /key id class missing/);
  assert.equal(byId["live.deployed_function.courier"].status, "WARN");
  assert.match(byId["live.deployed_function.courier"].detail, /borzo enabled=false/);
  assert.match(byId["live.deployed_function.courier"].detail, /api key present=false/);
  assert.match(byId["live.deployed_function.courier"].detail, /webhook secret present=false/);

  assert.equal(result.ok, false);
  // PETPOOJA_ONLY plus the api-only/0-scheduler inventory (a launch gate).
  assert.equal(result.blockers, 2);
  assert.equal(byId["live.deployed_function.inventory"].status, "BLOCK");
  assert.match(byId["live.deployed_function.inventory"].detail, /api only/);
});

test("deployed runtime mirrors the exact PETPOOJA_ONLY runtime comparison", () => {
  // index.ts compares the exact string "true": "TRUE"/" true" do NOT activate
  // the gate, so the check must not claim a block for them.
  const described = describeDeployedFunctionEnvironment({ PETPOOJA_ONLY: "TRUE" });
  assert.equal(described.petpoojaOnly, false);
  const check = deployedCheckById(
    evaluateDeployedFunctionReadiness(deployedApiSnapshot({ ...DEPLOYED_FULL_ROLLOUT_ENV, PETPOOJA_ONLY: "TRUE" })),
  )["live.deployed_function.petpooja_only"];
  assert.equal(check.status, "PASS");
});

test("deployed runtime blocks missing or non-live Razorpay server keys unless Petpooja-only", () => {
  const cases = [
    { RAZORPAY_KEY_ID: "", RAZORPAY_KEY_SECRET: "" },
    { RAZORPAY_KEY_ID: "rzp_test_TestKey123456", RAZORPAY_KEY_SECRET: "present-key-secret" },
    { RAZORPAY_KEY_ID: "not-a-razorpay-key", RAZORPAY_KEY_SECRET: "present-key-secret" },
    { RAZORPAY_KEY_ID: "rzp_live_TestKey123456", RAZORPAY_KEY_SECRET: "" },
  ];
  for (const mutation of cases) {
    const env = { ...DEPLOYED_FULL_ROLLOUT_ENV, ...mutation };
    const check = deployedCheckById(evaluateDeployedFunctionReadiness(deployedApiSnapshot(env)))["live.deployed_function.razorpay"];
    assert.equal(check.status, "BLOCK", JSON.stringify(mutation));
    assert.match(check.detail, /cannot mint payment orders/);
  }

  const missingKeyId = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedApiSnapshot({ ...DEPLOYED_FULL_ROLLOUT_ENV, RAZORPAY_KEY_ID: "", RAZORPAY_KEY_SECRET: "present-key-secret" }),
    ),
  )["live.deployed_function.razorpay"];
  assert.match(missingKeyId.detail, /RAZORPAY_KEY_ID is missing/);

  const testKey = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedApiSnapshot({ ...DEPLOYED_FULL_ROLLOUT_ENV, RAZORPAY_KEY_ID: "rzp_test_TestKey123456" }),
    ),
  )["live.deployed_function.razorpay"];
  assert.match(testKey.detail, /rzp_test_\* key/);
  assert.doesNotMatch(testKey.detail, /rzp_test_TestKey123456/);
});

test("deployed runtime passes a fully configured Borzo and blocks a missing Razorpay webhook secret", () => {
  const result = evaluateDeployedFunctionReadiness(deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV));
  const byId = deployedCheckById(result);
  assert.equal(byId["live.deployed_function.petpooja_only"].status, "PASS");
  assert.equal(byId["live.deployed_function.razorpay"].status, "PASS");
  assert.equal(byId["live.deployed_function.courier"].status, "PASS");
  assert.match(byId["live.deployed_function.courier"].detail, /borzo/);
  assert.equal(result.ok, true);

  const noHook = { ...DEPLOYED_FULL_ROLLOUT_ENV, BORZO_WEBHOOK_SECRET: "" };
  const noHookById = deployedCheckById(evaluateDeployedFunctionReadiness(deployedFullSnapshot(noHook)));
  // Borzo is no longer usable without its callback secret, so no courier is
  // available and the delivery lane fails closed.
  assert.equal(noHookById["live.deployed_function.courier"].status, "BLOCK");
  assert.match(noHookById["live.deployed_function.courier"].detail, /delivery cannot quote/);

  // A live key pair without the webhook secret cannot verify payment
  // callbacks: that blocks outside the Petpooja-only profile.
  const razorpayNoHook = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedFullSnapshot({ ...DEPLOYED_FULL_ROLLOUT_ENV, RAZORPAY_WEBHOOK_SECRET: "" }),
    ),
  )["live.deployed_function.razorpay"];
  assert.equal(razorpayNoHook.status, "BLOCK");
  assert.match(razorpayNoHook.detail, /RAZORPAY_WEBHOOK_SECRET/);

  // While Petpooja-only the same gap stays supporting detail: PETPOOJA_ONLY
  // already blocks the whole payment surface.
  const petpoojaOnlyNoHook = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedFullSnapshot({ ...DEPLOYED_AUDIT_ENV, RAZORPAY_WEBHOOK_SECRET: "" }),
    ),
  )["live.deployed_function.razorpay"];
  assert.equal(petpoojaOnlyNoHook.status, "WARN");
  assert.match(petpoojaOnlyNoHook.detail, /supporting only/);
  assert.match(petpoojaOnlyNoHook.detail, /webhook secret present=false/);
});

test("deployed runtime fails closed when no courier is enabled and configured", () => {
  const env = {
    ...DEPLOYED_FULL_ROLLOUT_ENV,
    BORZO_ENABLED: "false",
    BORZO_API_KEY: "",
    BORZO_WEBHOOK_SECRET: "",
    SHADOWFAX_ENABLED: "false",
    PORTER_ENABLED: "false",
  };
  const result = evaluateDeployedFunctionReadiness(deployedFullSnapshot(env));
  const courier = deployedCheckById(result)["live.deployed_function.courier"];
  assert.equal(courier.status, "BLOCK");
  assert.match(courier.detail, /no courier is enabled and configured/);
  assert.match(courier.detail, /shadowfax enabled=false/);
  assert.match(courier.detail, /porter enabled=false/);
  assert.equal(result.ok, false);

  // A test-host base URL with live-looking keys is not a usable courier.
  const testHost = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedFullSnapshot({ ...DEPLOYED_FULL_ROLLOUT_ENV, BORZO_BASE_URL: "https://robotapitest-in.borzodelivery.com" }),
    ),
  )["live.deployed_function.courier"];
  assert.equal(testHost.status, "BLOCK");
  assert.match(testHost.detail, /host class non_live/);

  // Porter with no API key/webhook secret is NOT an available courier, and a
  // fully configured Porter is.
  const porterNoKeys = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedFullSnapshot({ ...env, PORTER_ENABLED: "true" }),
    ),
  )["live.deployed_function.courier"];
  assert.equal(porterNoKeys.status, "BLOCK");
  assert.match(porterNoKeys.detail, /porter enabled=true/);
  assert.match(porterNoKeys.detail, /api key present=false/);

  const porterReady = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedFullSnapshot({
        ...env,
        PORTER_ENABLED: "true",
        PORTER_API_KEY: "present-porter-key",
        PORTER_WEBHOOK_SECRET: "present-porter-hook",
      }),
    ),
  )["live.deployed_function.courier"];
  assert.equal(porterReady.status, "PASS");
  assert.match(porterReady.detail, /porter/);
});

test("deployed courier flags mirror the runtime's exact \"false\" comparison", () => {
  assert.equal(describeDeployedFunctionEnvironment({ BORZO_ENABLED: "False" }).couriers.borzo.enabled, true);
  assert.equal(describeDeployedFunctionEnvironment({ BORZO_ENABLED: " false " }).couriers.borzo.enabled, true);
  assert.equal(describeDeployedFunctionEnvironment({ BORZO_ENABLED: "false" }).couriers.borzo.enabled, false);
  assert.equal(describeDeployedFunctionEnvironment({ SHADOWFAX_ENABLED: "False" }).couriers.shadowfax.enabled, true);
  assert.equal(describeDeployedFunctionEnvironment({ SHADOWFAX_ENABLED: "false" }).couriers.shadowfax.enabled, false);

  const mixedCase = deployedCheckById(
    evaluateDeployedFunctionReadiness(
      deployedFullSnapshot({ ...DEPLOYED_FULL_ROLLOUT_ENV, BORZO_ENABLED: "False", BORZO_API_KEY: "" }),
    ),
  )["live.deployed_function.courier"];
  assert.match(mixedCase.detail, /borzo enabled=true/);
});

test("deployed runtime blocks a missing OTP signing secret", () => {
  const env = { ...DEPLOYED_FULL_ROLLOUT_ENV };
  delete env.OTP_HMAC_SECRET;
  const blocked = deployedCheckById(evaluateDeployedFunctionReadiness(deployedFullSnapshot(env)))[
    "live.deployed_function.otp"
  ];
  assert.equal(blocked.status, "BLOCK");
  assert.match(blocked.detail, /OTP_HMAC_SECRET/);

  const passed = deployedCheckById(evaluateDeployedFunctionReadiness(deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV)))[
    "live.deployed_function.otp"
  ];
  assert.equal(passed.status, "PASS");
});

test("deployed runtime checks VPC connector/egress when the snapshot carries vpc fields", () => {
  const withVpc = (connector, egress) => {
    const snapshot = deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV);
    snapshot.functions = snapshot.functions.map((fn) => ({
      ...fn,
      vpcConnector: fn.name === "api" ? connector : "",
      vpcConnectorEgressSettings: fn.name === "api" ? egress : "",
    }));
    return evaluateDeployedFunctionReadiness(snapshot);
  };
  const pass = deployedCheckById(
    withVpc("projects/burgonomics-prod/locations/asia-south1/connectors/burgonomics-conn", "ALL_TRAFFIC"),
  )["live.deployed_function.vpc"];
  assert.equal(pass.status, "PASS");
  const missing = deployedCheckById(withVpc("", ""))["live.deployed_function.vpc"];
  assert.equal(missing.status, "BLOCK");
  assert.match(missing.detail, /connector missing/);
  const wrongEgress = deployedCheckById(
    withVpc("projects/burgonomics-prod/locations/asia-south1/connectors/burgonomics-conn", "PRIVATE_RANGES_ONLY"),
  )["live.deployed_function.vpc"];
  assert.equal(wrongEgress.status, "BLOCK");
  assert.match(wrongEgress.detail, /ALL_TRAFFIC/);
});

test("deployed runtime blocks missing or disabled Petpooja bridge configuration", () => {
  const checkFor = (env, secretNames = []) =>
    deployedCheckById(evaluateDeployedFunctionReadiness(deployedFullSnapshot(env)))["live.deployed_function.petpooja"];

  const base = deployedCheckById(evaluateDeployedFunctionReadiness(deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV)));
  assert.equal(base["live.deployed_function.petpooja"].status, "PASS");
  assert.match(base["live.deployed_function.petpooja"].detail, /PETPOOJA_ENABLED/);

  for (const value of ["false", "0", "no", "off", "maybe", ""]) {
    const check = checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, PETPOOJA_ENABLED: value });
    assert.equal(check.status, "BLOCK", JSON.stringify(value));
    assert.match(check.detail, /PETPOOJA_ENABLED/);
  }
  for (const value of ["1", "yes", "on", "TRUE", " On "]) {
    const check = checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, PETPOOJA_ENABLED: value });
    assert.equal(check.status, "PASS", JSON.stringify(value));
  }

  for (const name of [
    "PETPOOJA_APP_KEY",
    "PETPOOJA_APP_SECRET",
    "PETPOOJA_ACCESS_TOKEN",
    "PETPOOJA_WEBHOOK_SECRET",
  ]) {
    const env = { ...DEPLOYED_FULL_ROLLOUT_ENV, [name]: "" };
    const check = checkFor(env);
    assert.equal(check.status, "BLOCK", name);
    assert.match(check.detail, new RegExp(`${name} is missing`));
  }

  const placeholder = checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, PETPOOJA_APP_KEY: "mock-app-key" });
  assert.equal(placeholder.status, "BLOCK");
  assert.match(placeholder.detail, /PETPOOJA_APP_KEY looks like a placeholder/);
  assert.doesNotMatch(placeholder.detail, /mock-app-key/);

  for (const name of ["PETPOOJA_MENU_URL", "PETPOOJA_ORDER_URL", "PETPOOJA_CANCEL_URL"]) {
    assert.match(checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, [name]: "" }).detail, new RegExp(`${name} is missing`));
    assert.match(
      checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, [name]: "http://pponlineordercb.petpooja.com/x" }).detail,
      new RegExp(`${name} is not a clean https URL`),
    );
    assert.match(
      checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, [name]: "https://abc.execute-api.ap-south-1.amazonaws.com/x" }).detail,
      new RegExp(`${name} points at a staging/sandbox host`),
    );
    const otherHost = checkFor({ ...DEPLOYED_FULL_ROLLOUT_ENV, [name]: "https://example.invalid/x" });
    assert.equal(otherHost.status, "BLOCK");
    assert.match(otherHost.detail, new RegExp(`${name} host is not the documented live host`));
  }

  // Secret Manager references count as present (the value is intentionally
  // unavailable to this read-only check, so no placeholder check can run).
  const secretSnapshot = {
    functions: [
      {
        name: "api",
        state: "ACTIVE",
        environment: { ...DEPLOYED_FULL_ROLLOUT_ENV, PETPOOJA_APP_SECRET: "" },
        secretEnvironmentNames: ["PETPOOJA_APP_SECRET"],
      },
      { name: "petpoojaScheduler", state: "ACTIVE", environment: {} },
    ],
    scheduler: { count: 25, error: null },
  };
  const secretCheck = deployedCheckById(evaluateDeployedFunctionReadiness(secretSnapshot))[
    "live.deployed_function.petpooja"
  ];
  assert.equal(secretCheck.status, "PASS", secretCheck.detail);
});

test("deployed runtime inventory blocks a non-ACTIVE scheduler/worker function", () => {
  const inventory = (snapshot) => deployedCheckById(evaluateDeployedFunctionReadiness(snapshot))["live.deployed_function.inventory"];

  const failedWorker = deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV);
  failedWorker.functions[1].state = "FAILED";
  const failedCheck = inventory(failedWorker);
  assert.equal(failedCheck.status, "BLOCK");
  assert.match(failedCheck.detail, /non-ACTIVE scheduler\/worker function/);
  assert.match(failedCheck.detail, /petpoojaScheduler \(FAILED\)/);

  const deployingWorker = deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV);
  deployingWorker.functions[2].state = "DEPLOYING";
  const deployingCheck = inventory(deployingWorker);
  assert.equal(deployingCheck.status, "BLOCK");
  assert.match(deployingCheck.detail, /dispatchScheduler \(DEPLOYING\)/);

  const unknownState = deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV);
  delete unknownState.functions[2].state;
  const unknownCheck = inventory(unknownState);
  assert.equal(unknownCheck.status, "BLOCK");
  assert.match(unknownCheck.detail, /dispatchScheduler \(unknown\)/);
});

test("deployed runtime inventory blocks api-only, zero/unreadable scheduler and a non-ACTIVE api", () => {
  const inventory = (snapshot) => deployedCheckById(evaluateDeployedFunctionReadiness(snapshot))["live.deployed_function.inventory"];

  // One ACTIVE api + scheduler count 0: the launch inventory is not deployed.
  const apiOnly = inventory(deployedApiSnapshot(DEPLOYED_FULL_ROLLOUT_ENV));
  assert.equal(apiOnly.status, "BLOCK");
  assert.match(apiOnly.detail, /api only/);
  assert.match(apiOnly.detail, /0 Cloud Scheduler jobs/);

  const full = inventory(deployedFullSnapshot(DEPLOYED_FULL_ROLLOUT_ENV));
  assert.equal(full.status, "PASS");
  assert.match(full.detail, /25 job\(s\)/);
  assert.match(full.detail, /petpoojaScheduler/);

  const none = inventory({ functions: [], scheduler: { count: 0, error: null } });
  assert.equal(none.status, "BLOCK");
  assert.match(none.detail, /api function not found/);

  const unreadableScheduler = inventory(
    deployedApiSnapshot(DEPLOYED_FULL_ROLLOUT_ENV, { scheduler: { count: null, error: "HTTP 403" } }),
  );
  assert.equal(unreadableScheduler.status, "BLOCK");
  assert.match(unreadableScheduler.detail, /HTTP 403/);

  const failedApi = inventory({
    functions: [{ name: "api", state: "FAILED", environment: DEPLOYED_FULL_ROLLOUT_ENV }],
    scheduler: { count: 25, error: null },
  });
  assert.equal(failedApi.status, "BLOCK");
  assert.match(failedApi.detail, /not ACTIVE/);
});

test("deployed runtime descriptors and formatted checks never carry an env value", () => {
  const secrets = {
    PETPOOJA_ONLY: "false",
    RAZORPAY_KEY_ID: "rzp_live_DoNotPrintKey123",
    RAZORPAY_KEY_SECRET: "do-not-print-razorpay-secret",
    RAZORPAY_WEBHOOK_SECRET: "do-not-print-webhook-secret",
    BORZO_ENABLED: "true",
    BORZO_API_KEY: "do-not-print-borzo-token",
    BORZO_WEBHOOK_SECRET: "do-not-print-borzo-hook",
    BORZO_CUSTOMER_ID: "do-not-print-borzo-customer",
    BORZO_BASE_URL: "https://robot-in.borzodelivery.com/api/business/1.8",
    SHADOWFAX_ENABLED: "true",
    SHADOWFAX_API_KEY: "do-not-print-shadowfax-token",
    SHADOWFAX_CLIENT_CODE: "do-not-print-shadowfax-client",
    SHADOWFAX_WEBHOOK_SECRET: "do-not-print-shadowfax-hook",
    SHADOWFAX_CONTRACT_VERIFIED: "true",
    SHADOWFAX_HMAC_CONFIRMED: "true",
    OTP_HMAC_SECRET: "do-not-print-otp-secret",
  };
  const described = describeDeployedFunctionEnvironment(secrets);
  assert.equal(described.razorpay.keyIdClass, "live");
  assert.equal(described.razorpay.keySecretPresent, true);
  assert.equal(described.couriers.borzo.enabled, true);
  assert.equal(described.couriers.borzo.apiKeyPresent, true);
  assert.equal(described.couriers.borzo.baseUrlHostClass, "live");
  assert.equal(described.couriers.shadowfax.clientCodePresent, true);
  assert.equal(typeof described.couriers.porter.enabled, "boolean");

  const result = evaluateDeployedFunctionReadiness(deployedApiSnapshot(secrets));
  const rendered = JSON.stringify({ result, described });
  // Generic provider flags ("true"/"false") are legitimately rendered as
  // classes; every actual value - keys, secrets, ids, URLs - must not be.
  const sensitive = Object.entries(secrets).filter(
    ([name]) =>
      name !== "PETPOOJA_ONLY" &&
      !name.endsWith("_ENABLED") &&
      !name.endsWith("_VERIFIED") &&
      !name.endsWith("_CONFIRMED"),
  );
  for (const [name, secret] of sensitive) {
    assert.equal(rendered.includes(secret), false, `${name} value leaked into output`);
  }
});
