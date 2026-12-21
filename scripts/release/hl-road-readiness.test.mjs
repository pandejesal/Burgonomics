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
    users: [{ id: "owner-uid", data: { active: true } }],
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
    SHADOWFAX_BASE_URL: "https://api.shadowfax.in",
  });
  assert.equal(result.borzo.ready, true);
  assert.equal(result.borzo.host, "robot-in.borzodelivery.com");
  assert.equal(result.shadowfax.ready, true);
  assert.equal(result.shadowfax.host, "api.shadowfax.in");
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

test("Firestore staff access joins admin roles to the same user profile", () => {
  const staffCheck = (snapshot) => evaluateFirestoreReadiness(snapshot).checks.find((c) => c.id === "firestore.staff_access");

  const inactiveProfile = validFirestoreSnapshot();
  inactiveProfile.users = [{ id: "owner-uid", data: { active: false } }];
  assert.equal(staffCheck(inactiveProfile).status, "BLOCK");

  const missingProfile = validFirestoreSnapshot();
  missingProfile.users = [];
  assert.equal(staffCheck(missingProfile).status, "BLOCK");

  // An unrelated active user must not satisfy the owner's missing profile.
  const unrelatedActiveUser = validFirestoreSnapshot();
  unrelatedActiveUser.users = [{ id: "someone-else", data: { active: true } }];
  assert.equal(staffCheck(unrelatedActiveUser).status, "BLOCK");

  const developer = validFirestoreSnapshot();
  developer.admins = [{ id: "dev-uid", data: { role: "developer", active: true } }];
  developer.users = [{ id: "dev-uid", data: { active: true } }];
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
