import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateCourierEnv,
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
        { name: "CGST", rate: 2.5 },
        { name: "SGST", rate: 2.5 },
      ],
      petpoojaItemCount: 2,
    },
    store: {
      isOpen: true,
      supports: { delivery: true },
      partnerBranchId: HL_BRANCH_ID,
      petpoojaRestId: HL_PETPOOJA_STORE_ID,
      pricing: { gstRate: 0.05, freeDeliveryThreshold: 300 },
      lat: 23.0371,
      lng: 72.5484,
    },
    adminStore: {
      partnerBranchId: HL_BRANCH_ID,
      petpoojaRestId: HL_PETPOOJA_STORE_ID,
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
      { petpoojaItemId: "1312070306", petpoojaTaxInclusive: false, inStock: true },
      { petpoojaItemId: "1312070307", petpoojaTaxInclusive: false, inStock: false },
    ],
    numericRestProductCount: 0,
    legacyRestProductCount: 56,
    syncLogs: [
      { data: { status: "COMPLETED", error: null, deleted: 0, catalogueReady: true, createdAt: "2026-12-21T08:36:32.997Z", created: 0, updated: 2 } },
    ],
    auditRows: [{ data: { source: "petpooja", outcome: "ok", endpoint: "/petpooja/stockWebhook" } }],
    admins: [{ data: { role: "brand_owner", active: true } }],
    users: [{ data: { active: true } }],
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

test("local profile blocks when production courier credentials/contract are absent", () => {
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
    assert.equal(result.ok, false);
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));
    assert.equal(byId["borzo.live_ready"].status, "BLOCK");
    assert.equal(byId["shadowfax.live_ready"].status, "BLOCK");
    assert.equal(byId["courier.live_path"].status, "BLOCK");
    assert.match(byId["shadowfax.live_ready"].detail, /SHADOWFAX_CONTRACT_VERIFIED/);
    // The Petpooja server bridge itself remains green.
    assert.equal(byId["petpooja.live_profile"].status, "PASS");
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
    SHADOWFAX_BASE_URL: "https://api.shadowfax.in",
  });
  assert.equal(result.borzo.ready, true);
  assert.equal(result.borzo.host, "robot-in.borzodelivery.com");
  assert.equal(result.shadowfax.ready, true);
  assert.equal(result.shadowfax.host, "api.shadowfax.in");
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

  const wrongCount = validFirestoreSnapshot();
  wrongCount.branch.petpoojaItemCount = 47;
  assert.ok(evaluateFirestoreReadiness(wrongCount).checks.some((c) => c.id === "firestore.pos_products" && c.status === "BLOCK"));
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
    { data: { status: "FAILED", error: "vendor failed", deleted: 0, catalogueReady: false, createdAt: "2026-12-21T09:00:00.000Z" } },
    { data: { status: "COMPLETED", error: null, deleted: 0, catalogueReady: true, createdAt: "2026-12-21T08:00:00.000Z", updated: 2 } },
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
