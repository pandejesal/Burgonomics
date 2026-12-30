import * as dotenv from "dotenv";
// Test runners own process.env (env.failclosed.test.ts asserts empty-env
// fail-closed behavior after deleting keys) — a developer's local
// functions/.env must never leak into suites via re-import and flip those
// expectations. Vitest sets VITEST=true in workers; dotenv stays live
// everywhere else (emulators, deployed Cloud Functions ignore .env files).
if (process.env.VITEST !== "true") {
  dotenv.config();
}

// Fail-closed env (H-M2/C3): NO mock literals anywhere in this file. Every
// secret defaults to "" (unset). Webhook/signature verifiers treat an empty
// secret as "deny" (their verify*() return false when !secret), so booting
// with an empty env denies forged webhooks with 401/400 — it never mints
// order_mock_* payable orders. Mock mode engages ONLY on explicit
// MOCK_*="true" (exact string match); a missing/empty/renamed value is live.
//
/** Explicit opt-in: only the exact string "true" enables a mock flag. */
function explicitMock(flag: string | undefined): boolean {
  return flag === "true";
}

/**
 * PETPOOJA_ENABLED parsing (hardened): values are trimmed and lowercased, so
 * `False`, `FALSE`, `0`, `no` and `off` all disable the bridge (the old
 * `!== "false"` check silently ENABLED it for every other spelling), while
 * `true`, `1`, `yes` and `on` enable it. Unset (undefined) — and a
 * whitespace-only value, which trims to unset — stays ENABLED to preserve the
 * test-double semantics later code relies on (`isPetpoojaEnabled` only blocks
 * a deliberate disable). An unrecognized non-empty value is `invalid` and
 * fail-closed (disabled): `assertProductionKeys` refuses to boot on it in
 * staging/production rather than guessing the operator's intent.
 */
function parsePetpoojaEnabled(raw: string | undefined): {
  enabled: boolean;
  invalid: boolean;
  normalized: string;
} {
  if (raw === undefined) return { enabled: true, invalid: false, normalized: "" };
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "") return { enabled: true, invalid: false, normalized };
  if (normalized === "true" || normalized === "1" || normalized === "yes" || normalized === "on") {
    return { enabled: true, invalid: false, normalized };
  }
  if (
    normalized === "false" ||
    normalized === "0" ||
    normalized === "no" ||
    normalized === "off"
  ) {
    return { enabled: false, invalid: false, normalized };
  }
  return { enabled: false, invalid: true, normalized };
}

/** One project-identity candidate, trimmed/lowercased, or "" when unusable. */
function normalizeProjectId(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Project id from a JSON env source (`FIREBASE_CONFIG.projectId` or the
 * service-account `project_id`). Parse failures are SILENTLY ignored — the
 * raw JSON carries credentials and must never be logged; a malformed source
 * simply contributes no identity and other sources (or the fail-closed
 * undetermined-project guard) decide.
 */
function projectIdFromJson(raw: string | undefined, field: string): string {
  if (!raw || !raw.trim()) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    return normalizeProjectId((parsed as Record<string, unknown>)[field]);
  } catch {
    return "";
  }
}

/**
 * Every project-identity source the Admin SDK / Functions runtime can carry,
 * in priority order: the plain env spellings first, then the runtime-injected
 * `FIREBASE_CONFIG`, then the service-account JSON the Admin SDK actually
 * initializes with (`cert()` binds that project). The old lock read only
 * GCLOUD_PROJECT/FIREBASE_PROJECT_ID, so a process whose identity arrived
 * solely via the service account (or GOOGLE_CLOUD_PROJECT) slipped the
 * prod/staging mirror checks entirely.
 */
function resolvedProjectIds(): string[] {
  const ids = [
    normalizeProjectId(process.env.GCLOUD_PROJECT),
    normalizeProjectId(process.env.GOOGLE_CLOUD_PROJECT),
    normalizeProjectId(process.env.FIREBASE_PROJECT_ID),
    projectIdFromJson(process.env.FIREBASE_CONFIG, "projectId"),
    projectIdFromJson(process.env.FIREBASE_SERVICE_ACCOUNT, "project_id"),
  ].filter(Boolean);
  return [...new Set(ids)];
}

/**
 * The Firebase/GCP project this process resolves to (highest-priority source),
 * normalized for the prod/staging mirror checks. Deliberately NO fallback to
 * `config.firebase.projectId` (which defaults to the staging project): that
 * would mask the undetermined-project case the staging/production boot guard
 * refuses.
 */
function resolvedFirebaseProjectId(): string {
  return resolvedProjectIds()[0] ?? "";
}

/**
 * A positive finite number from an env string, else the default. `Number("6s")`
 * is NaN and `setTimeout(fn, NaN)` fires IMMEDIATELY, which would time out every
 * dispatch quote at once (audit finding 13); a NaN rupee threshold silently
 * disables the DR7 fare-confirmation gate (`NaN` comparisons are always false),
 * so the same guard covers both. 0/negative/non-numeric fall back to the default.
 */
function positiveNumber(raw: string | undefined, fallback: number): number {
  const n = Number(raw ?? "");
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Optional migration-safe per-outlet inbound bearer map:
 * `PETPOOJA_WEBHOOK_TOKENS={"restID":"per_outlet_token", ...}`. A malformed map
 * is NOT ignored: `error` makes the auth gate deny every callback rather than
 * silently falling back to the global token (which would defeat the binding).
 * The raw value (which contains secrets) is never logged or stored.
 */
function parsePetpoojaWebhookTokens(raw: string | undefined): {
  tokens: Record<string, string>;
  error: string | null;
} {
  if (!raw || !raw.trim()) return { tokens: {}, error: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object of restID -> token");
    }
    const tokens: Record<string, string> = {};
    for (const [restId, token] of Object.entries(parsed)) {
      const outlet = restId.trim();
      if (!outlet || typeof token !== "string" || !token.trim()) {
        throw new Error("empty outlet id or token");
      }
      if (Object.prototype.hasOwnProperty.call(tokens, outlet)) {
        throw new Error("duplicate outlet id");
      }
      tokens[outlet] = token.trim();
    }
    return { tokens, error: null };
  } catch (err: any) {
    console.error(
      "[Petpooja] PETPOOJA_WEBHOOK_TOKENS is invalid — refusing per-outlet auth fallback:",
      err?.message || err
    );
    return { tokens: {}, error: "PETPOOJA_WEBHOOK_TOKENS is not a valid restID -> token map" };
  }
}

const petpoojaWebhookTokens = parsePetpoojaWebhookTokens(process.env.PETPOOJA_WEBHOOK_TOKENS);

/**
 * The declared environment, read without throwing. Used ONLY to pick a safe
 * provider default: an unambiguous "production" gets the live host, everything
 * else (including unset) gets the vendor's test host. Boot still fails loudly
 * on an ambiguous environment via deploymentEnv().
 */
function declaredEnvForDefaults(): string {
  const raw = String(process.env.BURGONOMICS_ENV || "")
    .trim()
    .toLowerCase();
  if (raw === "production" || raw === "staging" || raw === "dev") return raw;
  // A process launched with only NODE_ENV=production is production for boot
  // (deploymentEnv), so provider hosts must not silently default to staging.
  return process.env.NODE_ENV === "production" ? "production" : "staging";
}

/**
 * The vendor's documented DEV hosts. A production process must never inherit
 * them from a missing env var: a live KOT pushed at a dev gateway is a lost
 * order. Production therefore defaults to empty and boot refuses an enabled
 * Petpooja without explicit URLs (assertProductionKeys).
 */
const PETPOOJA_DEV_HOSTS = [
  "qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com",
  "47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com",
];

function petpoojaDefaultUrl(value: string | undefined, devDefault: string): string {
  const explicit = String(value || "").trim();
  if (explicit) return explicit;
  return declaredEnvForDefaults() === "production" ? "" : devDefault;
}

function petpoojaCallbackUrl(): string {
  const explicit = String(process.env.PETPOOJA_CALLBACK_URL || "").trim();
  if (explicit) return explicit;
  const project = resolvedFirebaseProjectId();
  if (project) {
    return `https://asia-south1-${project}.cloudfunctions.net/api/petpooja/webhook`;
  }
  // No project id: never derive a staging callback for a production boot.
  return declaredEnvForDefaults() === "production"
    ? ""
    : "https://asia-south1-burgonomics-7faa8.cloudfunctions.net/api/petpooja/webhook";
}

export const config = {
  firebase: {
    projectId: resolvedFirebaseProjectId() || "burgonomics-7faa8",
    region:
      process.env.FUNCTION_REGION || process.env.FIREBASE_REGION || "asia-south1",
  },
  /**
   * Grill-Coins redemption is a NON-LAUNCH feature (D31-D33 / OPEN-EARN-1): the
   * customer app pins `loyaltyPointsToRedeem` to 0 and shows no balance. The
   * server therefore refuses any redemption with a typed 409 rather than
   * maintaining a live reservation/debit path nobody can legitimately reach.
   * Opt-in only with the exact string "true"; anything else — including an unset
   * or misspelled value — keeps redemption DISABLED (fail closed).
   */
  loyalty: {
    redemptionEnabled: process.env.GRILL_COINS_REDEMPTION_ENABLED === "true",
  },
  /**
   * Petpooja-only production profile. When true, the process boots without
   * Razorpay credentials and serves ONLY /health and /petpooja/*; every other
   * route returns 503. Used to bring the POS bridge live before payments KYC.
   */
  petpoojaOnly: process.env.PETPOOJA_ONLY === "true",
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || "",
    keySecret: process.env.RAZORPAY_KEY_SECRET || "",
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || "",
  },
  razorpayX: {
    // Automated franchise payouts via RazorpayX. DISABLED by default: cannot
    // move money until the owner explicitly enables it and sets all four
    // RazorpayX credentials/source account entries.
    enabled: process.env.RAZORPAYX_PAYOUTS_ENABLED === "true",
    // Scheduled payout worker is SEPARATELY disabled by default because the
    // owner has not yet decided the payout schedule.
    schedulerEnabled: process.env.RAZORPAYX_PAYOUT_SCHEDULER_ENABLED === "true",
    keyId: process.env.RAZORPAYX_KEY_ID || "",
    keySecret: process.env.RAZORPAYX_KEY_SECRET || "",
    webhookSecret: process.env.RAZORPAYX_WEBHOOK_SECRET || "",
    accountNumber: process.env.RAZORPAYX_ACCOUNT_NUMBER || "",
    // Single configurable schedule constant/env; inert while schedulerEnabled is false.
    scheduleCron: (process.env.RAZORPAYX_PAYOUT_CRON || "").trim() || "0 9 2 * *",
  },
  petpooja: {
    enabled: parsePetpoojaEnabled(process.env.PETPOOJA_ENABLED).enabled,
    /**
     * Outbound item on/off stock push. VENDOR-MANAGED and disabled by default
     * (Petpooja instruction, 2026-12): the vendor's integration consumes OUR
     * stock webhook and item toggles happen at the POS, so we must not call
     * their `update_item_stock` endpoint. Exact-string opt-in only, for a
     * future endpoint the vendor explicitly approves.
     */
    stockPushEnabled: process.env.PETPOOJA_STOCK_PUSH_ENABLED === "true",
    // Outbound credentials are trimmed at parse time so a whitespace-only
    // value is simply unset: REQUIRED_SECRETS/assertWebhookSecrets then fail
    // the boot closed instead of treating "   " as a real key/token, and a
    // padded real value reaches the vendor unpadded.
    appKey: String(process.env.PETPOOJA_APP_KEY || "").trim(),
    appSecret: String(process.env.PETPOOJA_APP_SECRET || "").trim(),
    accessToken: String(process.env.PETPOOJA_ACCESS_TOKEN || "").trim(),
    // Inbound static Bearer token, NEVER sent outbound and NEVER a copy of
    // APP_SECRET: the vendor sends unsigned bearer callbacks (Bearer or the
    // `x-petpooja-token` header), there is no inbound HMAC. Accepted only
    // while the per-outlet map below is unconfigured; outbound credentials
    // (APP_KEY/APP_SECRET/ACCESS_TOKEN) are never inbound credentials.
    webhookSecret: String(process.env.PETPOOJA_WEBHOOK_SECRET || "").trim(),
    // Per-outlet tokens are EXCLUSIVE when this map has entries: the payload's
    // restID must map here. `webhookSecret` authenticates only while the map
    // is empty/unconfigured (single-secret backward compatibility).
    webhookTokens: petpoojaWebhookTokens.tokens,
    webhookTokensError: petpoojaWebhookTokens.error,
    menuUrl: petpoojaDefaultUrl(
      process.env.PETPOOJA_MENU_URL,
      "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/mapped_restaurant_menus"
    ),
    orderUrl: petpoojaDefaultUrl(
      process.env.PETPOOJA_ORDER_URL,
      "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/save_order"
    ),
    // Parsed for a future APPROVED endpoint only. Item on/off stock push is
    // vendor-managed (see stockPushEnabled), so an empty value is valid and is
    // no longer required at boot (and never defaults to the forbidden
    // /V1/update_item_stock endpoint).
    stockUrl: petpoojaDefaultUrl(process.env.PETPOOJA_STOCK_URL, ""),
    // Update Order Status (cancel only). Proven against the sandbox on
    // 2026-11-20: this host + path answered HTTP 200 with success:"1" and
    // status:"-1" echoed (`petpooja-sandbox-20261120/logs/02-update-order-status.json`).
    // Note it is NOT the save_order host — the two APIs live on different
    // gateways, so it gets its own setting rather than a derived URL.
    cancelUrl: petpoojaDefaultUrl(
      process.env.PETPOOJA_CANCEL_URL,
      "https://qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com/V1/update_order_status"
    ),
    // Rider Information webhook (rider_status_update, API v2.1.0 §06). Optional
    // opt-in lane with NO default in ANY environment (empty when env unset) —
    // an unset lane must never call a vendor host, nor leave a non-empty dev URL
    // on config that could trip the all-URLs check for order/cancel/menu when a
    // process runs in production. Prod value from Petpooja 2026-12-14 email:
    // https://pponlineordercb.petpooja.com/rider_status_update. When non-empty,
    // it is validated for https + non-dev-host below and in client.ts.
    riderStatusUrl: String(process.env.PETPOOJA_RIDER_STATUS_URL || "").trim(),
    // The Push Menu `in_stock` encoding is now DOCUMENTED by the vendor's own
    // item editor (`references/petpooja_save_order_api.md` §22): stock2 = Do
    // Not Track, stock1 = In Stock, stock0 = Out Of Stock. The mapping lives in
    // `menuSyncWebhook.resolvePushStockFlag` and is exact:
    //   1 -> available, 0 -> unavailable, 2 -> keep the item's current state,
    //   anything else -> keep the current state + ONE operator alert.
    // There is deliberately NO environment knob here any more
    // (PETPOOJA_UNKNOWN_STOCK_POLICY is retired): an unrecognised value used to
    // default to "unavailable", which turned a real 166-item push carrying "2"
    // into a fully Sold Out catalogue. "Do Not Track" and "unknown" may never
    // mass-mark an outlet dark, so the failure direction is fixed in code.
    callbackUrl: petpoojaCallbackUrl(),
  },
  porter: {
    // RETIRED as a dispatch partner. Porter is OPT-IN now: an unset or "false"
    // value keeps it out of the quote fan-out. The previous fail-open default
    // made an unkeyed Porter quote-eligible from the local rate card
    // (porter.adapter.isEligible() returns config.porter.enabled), which would
    // keep surfacing a cancelled carrier to customers. Live dispatch partners
    // are Borzo and Shadowfax, with in-house rider assignment as the
    // restaurant-chosen path.
    enabled: process.env.PORTER_ENABLED === "true",
    apiKey: process.env.PORTER_API_KEY || "",
    customerId: process.env.PORTER_CUSTOMER_ID || "",
    webhookSecret: process.env.PORTER_WEBHOOK_SECRET || "",
    baseUrl:
      process.env.PORTER_BASE_URL ||
      // No implicit live host outside production. A staging/dev process that
      // re-enables Porter without a URL must fail at the request, not book a
      // real rider against the live carrier.
      (declaredEnvForDefaults() === "production" ? "https://api.porter.in" : ""),
  },
  // Multi-provider dispatch (references/delivery_routing.md §9). Providers are
  // OPTIONAL: an unset key excludes the provider from the quote fan-out (it is
  // not a failure) — DR2. Empty webhook secrets deny inbound events, never
  // verify against a default.
  borzo: {
    enabled: process.env.BORZO_ENABLED !== "false",
    apiKey: process.env.BORZO_API_KEY || "",
    customerId: process.env.BORZO_CUSTOMER_ID || "",
    // Inbound Callback Secret Key (Personal cabinet) — HMAC-SHA256 arrives in
    // the X-DV-Signature header; NEVER the outbound X-DV-Auth-Token.
    webhookSecret: process.env.BORZO_WEBHOOK_SECRET || "",
    // Environment-aware default: production uses the live host; every other
    // declared environment (staging/dev/unset) uses the test host. The old
    // default pointed staging at production, so one missing BORZO_BASE_URL
    // could dispatch a real rider from a staging tap.
    baseUrl:
      process.env.BORZO_BASE_URL ||
      (declaredEnvForDefaults() === "production"
        ? "https://robot-in.borzodelivery.com"
        : "https://robotapitest-in.borzodelivery.com"),
  },
  shadowfax: {
    enabled: process.env.SHADOWFAX_ENABLED !== "false",
    apiKey: process.env.SHADOWFAX_API_KEY || "",
    // Merchant/client code required by POST /api/v2/orders/ (place order).
    clientCode: process.env.SHADOWFAX_CLIENT_CODE || "",
    webhookSecret: process.env.SHADOWFAX_WEBHOOK_SECRET || "",
    // Hyperlocal Marketplace: same environment-aware default as Borzo.
    baseUrl:
      process.env.SHADOWFAX_BASE_URL ||
      (declaredEnvForDefaults() === "production"
        ? "https://api.shadowfax.in"
        : "https://hlbackend.staging.shadowfax.in"),
    // Fail-closed contract gate. Shadowfax's native contract (paths, auth header,
    // order/serviceability/tracking shape, callback schema) is UNVERIFIED — the
    // adapter's field names are ours, not evidence. Granting keys must therefore
    // NOT by itself put an unverified provider into the live fan-out; a human
    // flips this only after the contract is confirmed. Default false.
    contractVerified: process.env.SHADOWFAX_CONTRACT_VERIFIED === "true",
    // Production callback verifiability: declared production refuses the
    // static shared-header compatibility form, so the operator must separately
    // confirm the vendor signs each raw body with HMAC-SHA256 (or a verified
    // per-booking token contract) before Shadowfax can be booked live.
    hmacConfirmed: process.env.SHADOWFAX_HMAC_CONFIRMED === "true",
  },
  dispatch: {
    quoteTimeoutMs: positiveNumber(process.env.DISPATCH_QUOTE_TIMEOUT_MS, 6000),
    // DR7 fare-confirmation threshold. A non-numeric value used to become NaN,
    // and every `|delta| > NaN` comparison is false, so a single env typo
    // silently disabled the confirmation gate (review finding on 39efc40).
    fareConfirmDeltaInr: positiveNumber(process.env.DISPATCH_FARE_CONFIRM_DELTA_INR, 20),
    // Opt-in test-window preflight (round-3 N1(b), default OFF so dev and
    // production behaviour is unchanged): when true, dispatchQuote/dispatchBook
    // first refuse if a dispatch mock is active, if the agreed test courier is
    // not callable, or if it would be sent to a live host. See readiness.ts.
    requireLive: process.env.DISPATCH_REQUIRE_LIVE === "true",
    // Booking-only opt-in for the TEST window (exact "true" only; inert unless
    // requireLive is on). Quoting is read-only, but a create-order can dispatch
    // a REAL rider, so booking stays blocked until a real-rider-exclusion
    // confirmation is recorded. See readiness.ts.
    allowTestBooking: process.env.DISPATCH_ALLOW_TEST_BOOKING === "true",
  },
  alerts: {
    slackWebhookUrl: process.env.SLACK_DEV_WEBHOOK_URL || "",
    discordWebhookUrl: process.env.DISCORD_DEV_WEBHOOK_URL || "",
  },
  appCheck: {
    enforcement: process.env.APP_CHECK_ENFORCEMENT === "true",
  },
  auth: {
    /**
     * MIGRATION-ONLY escape hatch (review-5 finding 1).
     *
     * `requireRole` treats `admins/{uid}` as the sole role authority so a
     * registry-only demotion takes effect on the next request instead of
     * surviving until the ID token expires. Production currently has ZERO
     * `admins/*` rows, which would leave nobody able to call
     * `/auth/assignRole` to seed the registry.
     *
     * Default FALSE everywhere. An operator may set ALLOW_LEGACY_CLAIM_ADMIN=true
     * for a one-time bootstrap (dev/test, or a supervised production seed) and
     * must unset it immediately afterwards. Every use is logged by name; see
     * `requireRole` in core/middleware.ts. Never leave this on: while it is on,
     * a still-valid brand/role CLAIM is admitted without a registry row.
     */
    allowLegacyClaimAdmin: process.env.ALLOW_LEGACY_CLAIM_ADMIN === "true",
  },
  mock: {
    paymentGateway: explicitMock(process.env.MOCK_PAYMENT_GATEWAY),
    porterDispatch: explicitMock(process.env.MOCK_PORTER_DISPATCH),
    petpoojaPos: explicitMock(process.env.MOCK_PETPOOJA_POS),
    borzoDispatch: explicitMock(process.env.MOCK_BORZO_DISPATCH),
    shadowfaxDispatch: explicitMock(process.env.MOCK_SHADOWFAX_DISPATCH),
  },
};

export const PAYOUT_SCHEDULER_CRON = config.razorpayX.scheduleCron;

/**
 * Fail-closed secret accessor for webhook/HMAC paths. Throws — never returns
 * a mock literal — when the secret is unset, so a misconfigured boot denies
 * instead of verifying against a well-known value.
 */
export function requireEnvSecret(
  value: string | undefined,
  envName: string
): string {
  if (!value) {
    throw new Error(
      `FATAL: ${envName} is unset — refusing to verify webhooks against an empty secret. ` +
        `Set ${envName} in functions/.env (dotenv file, not functions:config).`
    );
  }
  return value;
}

/** Names of the secrets a live boot must provide (docs live in .env.example). */
const REQUIRED_SECRETS: Array<[envName: string, value: () => string]> = [
  ["RAZORPAY_KEY_ID", () => config.razorpay.keyId],
  ["RAZORPAY_KEY_SECRET", () => config.razorpay.keySecret],
  ["RAZORPAY_WEBHOOK_SECRET", () => config.razorpay.webhookSecret],
  ["PETPOOJA_APP_KEY", () => (config.petpooja.appKey || "").trim()],
  ["PETPOOJA_APP_SECRET", () => (config.petpooja.appSecret || "").trim()],
  ["PETPOOJA_ACCESS_TOKEN", () => (config.petpooja.accessToken || "").trim()],
  // Inbound callback bearer (verifyPetpoojaAuth 401s every callback while it
  // is empty). A live boot that can push KOTs but can never hear back would
  // freeze orders mid-flight — fail closed here, like the dispatch callback
  // secrets. Trimmed: whitespace-only is not a secret. Gated on the enabled
  // flag by integrationEnabledForSecret, exactly like the outbound keys.
  ["PETPOOJA_WEBHOOK_SECRET", () => (config.petpooja.webhookSecret || "").trim()],
  ["OTP_HMAC_SECRET", () => process.env.OTP_HMAC_SECRET || ""],
];

/**
 * Inbound callback secrets of a dispatch provider that can book a REAL rider.
 *
 * F2 (stress sweep 2026-10-24): Borzo/Shadowfax outbound credentials used to be
 * sufficient to book, while their webhook secrets were optional. A production
 * boot with keys but no callback secret therefore bought riders whose status
 * callbacks could never be verified — the empty-secret policy correctly 401s
 * every callback, so the order sat "dispatched" forever and the customer saw a
 * frozen tracking page. Fail closed at boot instead: an ENABLED, KEYED provider
 * must have its callback secret.
 *
 * Deliberately conditional on the outbound key: a genuinely unkeyed provider is
 * excluded from the fan-out (DR2) and will never book, so demanding a secret it
 * cannot use would only brick boot. Mock mode is exempt for the same reason
 * (mock riders generate no vendor callbacks) — and production bans mocks before
 * this list can hide a missing secret.
 */
const DISPATCH_WEBHOOK_SECRETS: Array<
  [envName: string, enabled: () => boolean, value: () => string]
> = [
  [
    "BORZO_WEBHOOK_SECRET",
    () => config.borzo.enabled && !!config.borzo.apiKey,
    () => config.borzo.webhookSecret,
  ],
  [
    "SHADOWFAX_WEBHOOK_SECRET",
    () => config.shadowfax.enabled && !!config.shadowfax.apiKey,
    () => config.shadowfax.webhookSecret,
  ],
];

/**
 * Porter is RETIRED (contract cancelled). Its secrets are required only when a
 * deployment deliberately re-enables it — otherwise finishing the retirement
 * (PORTER_ENABLED=false, blank keys) would make the production boot throw and
 * take payments/orders/KDS down with it. Keep this out of REQUIRED_SECRETS.
 */
const RETIRED_PORTER_SECRETS: Array<[envName: string, value: () => string]> = [
  ["PORTER_API_KEY", () => config.porter.apiKey],
  ["PORTER_WEBHOOK_SECRET", () => config.porter.webhookSecret],
];

/**
 * RazorpayX Payouts credentials + source account number. Required whenever
 * payouts are explicitly enabled (`RAZORPAYX_PAYOUTS_ENABLED=true`) or the
 * payout scheduler is enabled (`RAZORPAYX_PAYOUT_SCHEDULER_ENABLED=true`).
 */
const RAZORPAYX_SECRETS: Array<[envName: string, value: () => string]> = [
  ["RAZORPAYX_KEY_ID", () => config.razorpayX.keyId],
  ["RAZORPAYX_KEY_SECRET", () => config.razorpayX.keySecret],
  ["RAZORPAYX_WEBHOOK_SECRET", () => config.razorpayX.webhookSecret],
  ["RAZORPAYX_ACCOUNT_NUMBER", () => config.razorpayX.accountNumber],
];

/**
 * Fail-closed runtime guard for RazorpayX payout execution. Refuses to create
 * contacts, fund accounts, or payouts unless payouts are explicitly enabled
 * AND all required RazorpayX settings are configured.
 */
export function assertPayoutsConfigured(): void {
  if (!config.razorpayX.enabled) {
    throw new Error(
      "PAYOUTS_DISABLED: RazorpayX payouts are disabled by default — set RAZORPAYX_PAYOUTS_ENABLED=true and configure RazorpayX credentials to enable."
    );
  }
  const missing = RAZORPAYX_SECRETS.filter(([, read]) => !(read() || "").trim()).map(
    ([name]) => name
  );
  if (missing.length > 0) {
    throw new Error(
      `FATAL: missing RazorpayX payout config (${missing.join(", ")}) — set them in functions/.env. Refusing to execute payouts half-configured.`
    );
  }
  if (isDeclaredProduction()) {
    assertLivePaymentsContext("razorpayX payouts");
    const mockLike = RAZORPAYX_SECRETS.filter(([, read]) =>
      read().toLowerCase().includes("mock")
    ).map(([name]) => name);
    if (mockLike.length > 0) {
      throw new Error(
        `FATAL: mock-like RazorpayX secrets in production (${mockLike.join(", ")}) — refusing payouts.`
      );
    }
    if (isRazorpayTestKeyId(config.razorpayX.keyId)) {
      throw new Error(
        "FATAL: rzp_test_* RazorpayX key in production — set the rzp_live_* key in functions/.env."
      );
    }
  }
}

/**
 * Throws listing every unset secret. Call at boot when the process must not
 * run half-configured (production); webhook handlers additionally deny
 * per-request via empty-secret checks, so an empty env can never accept a
 * forged webhook even where this assert is not wired.
 *
 * `perEnabledIntegrations` (staging only — controller C11 / round-3 ACK): a
 * capability that is genuinely switched OFF must not demand credentials it will
 * never use, otherwise a staging boot fails for a disabled provider. It never
 * relaxes what an ENABLED integration needs, and it does not touch the
 * production path (which stays unconditional) or any signature check.
 */
export function assertWebhookSecrets(
  options: { perEnabledIntegrations?: boolean } = {}
): void {
  // Whitespace-only is missing, not a secret (trimmed read, so a config
  // mutated back to padding after boot cannot smuggle a blank past the gate).
  const isMissing = (read: () => string) => !String(read() || "").trim();
  const missing = REQUIRED_SECRETS.filter(([name, read]) =>
    options.perEnabledIntegrations ? integrationEnabledForSecret(name) && isMissing(read) : isMissing(read)
  ).map(([name]) => name);

  // Retired Porter: only a deliberate re-enable makes its secrets mandatory.
  if (config.porter.enabled) {
    for (const [name, read] of RETIRED_PORTER_SECRETS) {
      if (isMissing(read)) missing.push(name);
    }
  }

  // Enabled live dispatch providers: a booked rider must be able to call back
  // (F2). Whitespace-only counts as missing — it is not a secret.
  for (const [name, enabled, read] of DISPATCH_WEBHOOK_SECRETS) {
    if (enabled() && !(read() || "").trim()) missing.push(name);
  }

  // Enabled RazorpayX payouts: fail closed when enabled without full config.
  if (config.razorpayX.enabled || config.razorpayX.schedulerEnabled) {
    for (const [name, read] of RAZORPAYX_SECRETS) {
      if (!(read() || "").trim()) missing.push(name);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `FATAL: missing secrets (${missing.join(", ")}) — set them in functions/.env ` +
        `(dotenv file, not functions:config). Refusing to boot half-configured.`
    );
  }
}

/**
 * Which integration an env secret belongs to, for the staging readiness check.
 * Payments (Razorpay) and the delivery OTP are core paths with no off switch, so
 * they always require their secrets; Porter/Petpooja are capability-flagged.
 */
function integrationEnabledForSecret(envName: string): boolean {
  if (envName.startsWith("PORTER_")) return config.porter.enabled;
  if (envName.startsWith("PETPOOJA_")) return config.petpooja.enabled;
  // Petpooja-only profile: payments and the delivery OTP are intentionally
  // absent, and every non-Petpooja route is 503. Do not demand unused secrets.
  if (
    config.petpoojaOnly &&
    (envName.startsWith("RAZORPAY_") || envName === "OTP_HMAC_SECRET")
  ) {
    return false;
  }
  return true;
}

// Fail-fast guard for India production: never silently run live payments,
// dispatch, or POS sync in mock mode or half-configured. (Mock Porter/Petpooja
// in prod means fake riders and phantom KOTs — worse than refusing to boot.)
export type DeploymentEnv = "production" | "staging" | "dev";

/**
 * Readiness-2: the SINGLE source of truth for where this process thinks it
 * runs. The old code gated everything on NODE_ENV, but nothing in the repo
 * sets NODE_ENV for deploys (no workflow, no firebase config) — an operator
 * deploying without it would boot half-configured with mocks and sleeping
 * guards. BURGONOMICS_ENV must be set explicitly (functions/.env); an
 * explicit production NODE_ENV still counts, but ambiguity is FATAL.
 */
export function deploymentEnv(): DeploymentEnv {
  const raw = (process.env.BURGONOMICS_ENV || "").trim().toLowerCase();
  if (raw === "production" || raw === "staging" || raw === "dev") return raw;
  if (process.env.NODE_ENV === "production") return "production";
  throw new Error(
    "FATAL: BURGONOMICS_ENV is unset or invalid — set it to dev, staging, or " +
      "production in functions/.env. Refusing to boot with an ambiguous environment."
  );
}

/**
 * Non-throwing production predicate for RUNTIME guard rails on money paths.
 * Boot still fails loudly through deploymentEnv()/assertProductionKeys();
 * this only powers belt-and-braces checks that must hold even when config is
 * mutated after boot (a flipped flag, a half-initialized deploy). Ambiguity
 * (neither BURGONOMICS_ENV nor an explicit NODE_ENV=production) resolves to
 * "not production" here — the boot assert is the strict gate for that case.
 */
export function isDeclaredProduction(): boolean {
  const raw = (process.env.BURGONOMICS_ENV || "").trim().toLowerCase();
  if (raw === "production") return true;
  if (raw === "staging" || raw === "dev") return false;
  return process.env.NODE_ENV === "production";
}

/**
 * Every mock switch in one list. Used by the production ban AND by the staging
 * ban (staging mirrors live secrets, so a mock there can still mint fake KOTs /
 * riders against live-looking outlets). Adding a new mock flag must change this
 * list, not a second copy in each environment's gate.
 */
function activeMockFlags(): string[] {
  return (
    [
      ["MOCK_PAYMENT_GATEWAY", config.mock.paymentGateway],
      ["MOCK_PORTER_DISPATCH", config.mock.porterDispatch],
      ["MOCK_PETPOOJA_POS", config.mock.petpoojaPos],
      ["MOCK_BORZO_DISPATCH", config.mock.borzoDispatch],
      ["MOCK_SHADOWFAX_DISPATCH", config.mock.shadowfaxDispatch],
    ] as Array<[string, boolean]>
  )
    .filter(([, on]) => on)
    .map(([name]) => name);
}

/**
 * Staging mocks are OPT-IN: ALLOW_STAGING_MOCKS=true (exact string) AND a
 * non-production Google Cloud project. Staging usually points at
 * `burgonomics-7faa8`; `burgonomics-prod` is the live tenant (see
 * PRODUCTION_RUNBOOK.md), so declaring BURGONOMICS_ENV=staging there must NOT
 * unlock fake riders/KOTs. Documented in functions/README.md.
 */
function stagingMocksAllowed(): boolean {
  if (process.env.ALLOW_STAGING_MOCKS !== "true") return false;
  // Every identity source counts: a service-account-only production identity
  // must not unlock staging mocks through the env spellings reading otherwise.
  return resolvedFirebaseProjectId() !== "burgonomics-prod";
}

/** Razorpay test-mode key ids are always `rzp_test_*` (live: `rzp_live_*`). */
export function isRazorpayTestKeyId(keyId: string | undefined): boolean {
  return /^rzp_test_/i.test(String(keyId || "").trim());
}

/**
 * ZERO-MOCK runtime guard for payment execution pathways. The boot-time
 * assert is necessary but not sufficient: `config.mock.paymentGateway` is a
 * plain mutable object, so a process that boots clean can still be flipped
 * into minting `order_mock_*` orders / accepting any non-empty signature /
 * faking Route transfers. In a declared production process every payment
 * entrypoint refuses instead.
 */
export function assertLivePaymentsContext(operation: string): void {
  if (config.mock.paymentGateway && isDeclaredProduction()) {
    throw new Error(
      `FATAL: MOCK_PAYMENT_GATEWAY is active in production — refusing ${operation} (fail-closed).`
    );
  }
}

/**
 * ZERO-MOCK runtime guard for the Petpooja POS bridge. Boot refuses a
 * declared-production process with MOCK_PETPOOJA_POS=true (assertProductionKeys),
 * but `config.mock.petpoojaPos` stays mutable afterwards — and a flipped flag
 * would turn real KOT pushes, 86ing, and menu syncs into phantom/synthetic
 * operations (fake `pp_kot_*` orders, canned catalogs) in a LIVE store.
 * Every petpooja entrypoint calls this before touching its mock branch.
 */
export function assertLivePetpoojaContext(operation: string): void {
  if (config.mock.petpoojaPos && isDeclaredProduction()) {
    throw new Error(
      `FATAL: MOCK_PETPOOJA_POS is active in production — refusing ${operation} (fail-closed).`
    );
  }
}

/**
 * ZERO-MOCK runtime guard for the multi-provider dispatch path (DR11). Boot
 * refuses a declared-production process with any MOCK_*_DISPATCH flag
 * (assertProductionKeys), but `config.mock` is a plain mutable object: a
 * process that boots clean can be flipped afterwards, and a flipped dispatch
 * flag puts `[TEST]` riders and mock fares on LIVE orders with no refusal — the
 * doc's claim that mocks "can never run in production" rested on the boot
 * assert alone (audit finding 9). Every provider adapter calls this at the top
 * of its mock branch.
 */
export function assertLiveDispatchContext(operation: string): void {
  if (!isDeclaredProduction()) return;
  const activeMocks = (
    [
      ["MOCK_PORTER_DISPATCH", config.mock.porterDispatch],
      ["MOCK_BORZO_DISPATCH", config.mock.borzoDispatch],
      ["MOCK_SHADOWFAX_DISPATCH", config.mock.shadowfaxDispatch],
    ] as Array<[string, boolean]>
  )
    .filter(([, on]) => on)
    .map(([name]) => name);
  if (activeMocks.length > 0) {
    throw new Error(
      `FATAL: ${activeMocks.join(", ")} active in production — refusing ${operation} (fail-closed).`
    );
  }
}

export function assertProductionKeys(): void {
  // deploymentEnv() prioritizes explicit BURGONOMICS_ENV ("dev" | "staging" | "production")
  // and falls back to NODE_ENV === "production" when BURGONOMICS_ENV is unset.
  // Using deploymentEnv() directly ensures Cloud Run containers (which always set
  // NODE_ENV=production) honor BURGONOMICS_ENV="dev" or "staging".
  const declared = deploymentEnv();
  // An unrecognized PETPOOJA_ENABLED (e.g. "garbage", "2") parses fail-closed
  // to disabled, but a staging/production boot must refuse outright rather
  // than silently run with the bridge off: the operator's typo is exactly the
  // ambiguity this assert exists to reject. Dev keeps the fail-closed parse
  // without the boot refusal.
  if (declared !== "dev") {
    const parsedPetpoojaEnabled = parsePetpoojaEnabled(process.env.PETPOOJA_ENABLED);
    if (parsedPetpoojaEnabled.invalid) {
      throw new Error(
        `FATAL: PETPOOJA_ENABLED=${JSON.stringify(parsedPetpoojaEnabled.normalized)} is not a recognized boolean ` +
          `in ${declared} — set it to true/1/yes/on or false/0/no/off. Refusing to boot on an ambiguous POS bridge flag.`
      );
    }
  }
  // A Petpooja-only process with Petpooja disabled would boot with no usable
  // feature at all. Refuse that ambiguity rather than silently serving 503s.
  if (config.petpoojaOnly && !config.petpooja.enabled) {
    throw new Error(
      "FATAL: PETPOOJA_ONLY=true requires PETPOOJA_ENABLED=true — refusing a bridge with no bridge."
    );
  }
  // Staging mirrors prod secrets for ENABLED integrations; a capability that is
  // switched off does not demand credentials it will never use (C11). Mocks are
  // banned here too by default — a staging project with live-shaped secrets is
  // still a place where fake KOTs/riders would be acted on. The explicit
  // ALLOW_STAGING_MOCKS=true escape is refused outright on burgonomics-prod.
  if (declared === "staging") {
    assertWebhookSecrets({ perEnabledIntegrations: true });
    const activeMocks = activeMockFlags();
    if (activeMocks.length > 0 && !stagingMocksAllowed()) {
      throw new Error(
        `FATAL: mock mode active in staging (${activeMocks.join(", ")}) — ` +
          `set ALLOW_STAGING_MOCKS=true on a non-production project only.`
      );
    }
    // The live project may never run in a non-production lane: declaring
    // staging would accept test keys and vendor test hosts on prod traffic.
    // resolvedFirebaseProjectId() covers every Admin-SDK identity source
    // (env spellings, FIREBASE_CONFIG, service-account JSON), not just the
    // two plain env vars.
    if (resolvedFirebaseProjectId() === "burgonomics-prod") {
      throw new Error(
        "FATAL: project burgonomics-prod declared BURGONOMICS_ENV=staging — " +
          "production MUST declare BURGONOMICS_ENV=production."
      );
    }
    // Fail closed when NO source names a project: an identity-less staging
    // boot could be the live tenant wearing no discoverable name, and the
    // mirror checks above would silently never fire.
    if (resolvedFirebaseProjectId() === "") {
      throw new Error(
        "FATAL: cannot determine the Firebase project id in staging — set " +
          "GCLOUD_PROJECT (or GOOGLE_CLOUD_PROJECT / FIREBASE_PROJECT_ID / " +
          "FIREBASE_CONFIG projectId / FIREBASE_SERVICE_ACCOUNT project_id). " +
          "Refusing to boot with an ambiguous project identity."
      );
    }
    return;
  }
  if (declared !== "production") {
    // Close the dev-declaration hole: staging on burgonomics-prod is refused
    // in the branch above, but `dev` used to early-return here — so the live
    // project could boot with every production guard asleep by declaring
    // BURGONOMICS_ENV=dev. The live tenant must declare production, full stop.
    if (resolvedFirebaseProjectId() === "burgonomics-prod") {
      throw new Error(
        `FATAL: project burgonomics-prod declared BURGONOMICS_ENV=${declared} — ` +
          "production MUST declare BURGONOMICS_ENV=production."
      );
    }
    return;
  }
  // Declared production (or explicit production NODE_ENV): enforce credentials
  // for every ENABLED integration. Razorpay and the delivery OTP are core and
  // always required; a capability that is explicitly switched off (for example
  // Petpooja while the vendor endpoint is not live) must not demand unused
  // secrets. An enabled integration still fails closed here, and mocks,
  // mock-like secrets and Razorpay test keys are still refused below.
  assertWebhookSecrets({ perEnabledIntegrations: true });
  const activeMocks = activeMockFlags();
  if (activeMocks.length > 0) {
    throw new Error(
      `FATAL: mock mode active in production (${activeMocks.join(", ")}) — ` +
        `fake riders and phantom KOTs are worse than refusing to boot.`
    );
  }
  const payoutsActive = config.razorpayX.enabled || config.razorpayX.schedulerEnabled;
  if (config.razorpayX.schedulerEnabled && !config.razorpayX.enabled) {
    throw new Error(
      "FATAL: RAZORPAYX_PAYOUT_SCHEDULER_ENABLED is true while RAZORPAYX_PAYOUTS_ENABLED is false — refusing to boot."
    );
  }
  const mockLike = [
    ...REQUIRED_SECRETS,
    // Retired Porter is excluded from REQUIRED_SECRETS, but a deliberately
    // re-enabled Porter must still be subject to the mock-key ban.
    ...(config.porter.enabled ? RETIRED_PORTER_SECRETS : []),
    ...(payoutsActive ? RAZORPAYX_SECRETS : []),
    // A live dispatch provider's callback secret is a secret like any other:
    // a placeholder containing "mock" must not pass the production boot.
    ...DISPATCH_WEBHOOK_SECRETS.filter(([, enabled]) => enabled()).map(
      ([name, , read]) => [name, read] as [string, () => string]
    ),
  ].filter(([, read]) =>
    read().toLowerCase().includes("mock")
  ).map(([name]) => name);
  if (mockLike.length > 0) {
    throw new Error(
      `FATAL: mock-like secrets in production (${mockLike.join(", ")}) — ` +
        `set live keys in functions/.env (dotenv file, not functions:config).`
    );
  }
  // Live mode must refuse test-mode keys: an rzp_test_* key against the live
  // deployment creates orders nobody can pay (or, worse, "succeeds" against
  // Razorpay's test realm while production traffic silently fails).
  if (isRazorpayTestKeyId(config.razorpay.keyId)) {
    throw new Error(
      "FATAL: rzp_test_* Razorpay key in production — set the rzp_live_* key " +
        "in functions/.env (dotenv file, not functions:config)."
    );
  }
  if (payoutsActive && isRazorpayTestKeyId(config.razorpayX.keyId)) {
    throw new Error(
      "FATAL: rzp_test_* RazorpayX key in production — set the rzp_live_* key " +
        "in functions/.env (dotenv file, not functions:config)."
    );
  }
  // The staging project may never declare production: that would enable the
  // live-only guards and accept live keys on staging data. An undeterminable
  // project identity refuses here too — without a name, neither mirror check
  // can prove this is not the staging tenant.
  if (resolvedFirebaseProjectId() === "") {
    throw new Error(
      "FATAL: cannot determine the Firebase project id in production — set " +
        "GCLOUD_PROJECT (or GOOGLE_CLOUD_PROJECT / FIREBASE_PROJECT_ID / " +
        "FIREBASE_CONFIG projectId / FIREBASE_SERVICE_ACCOUNT project_id). " +
        "Refusing to boot with an ambiguous project identity."
    );
  }
  if (resolvedFirebaseProjectId() === "burgonomics-7faa8") {
    throw new Error(
      "FATAL: the staging project burgonomics-7faa8 declared production — " +
        "refusing to enable live-only guards on staging."
    );
  }
  // An enabled POS bridge must point at real endpoints. The old defaults were
  // the vendor's DEV hosts and were used verbatim in production, so a missing
  // override silently pushed live KOTs, 86ing and cancels at a dev gateway.
  // PETPOOJA_MENU_URL is NOT required at boot: a dead menu pull must not gate
  // KOT/cancel. If it IS configured (non-empty) it joins the dev-host/https
  // validation below. PETPOOJA_STOCK_URL is required ONLY when the outbound
  // stock push is explicitly enabled (PETPOOJA_STOCK_PUSH_ENABLED=true): by
  // default item on/off stock push is vendor-managed and the vendor asked us
  // not to call it, so an empty stock URL is a valid configuration then. When
  // enabled, the stock URL joins the same missing/dev-host/https checks below —
  // an enabled push at an empty, dev-host, http or credentialed URL must refuse
  // the boot rather than fail per-toggle.
  if (config.petpooja.enabled) {
    const requiredUrls: Array<[string, string]> = [
      ["PETPOOJA_ORDER_URL", config.petpooja.orderUrl],
      ["PETPOOJA_CANCEL_URL", config.petpooja.cancelUrl],
      ["PETPOOJA_CALLBACK_URL", config.petpooja.callbackUrl],
    ];
    if (config.petpooja.stockPushEnabled) {
      requiredUrls.push(["PETPOOJA_STOCK_URL", config.petpooja.stockUrl]);
    }
    const missingUrls = requiredUrls
      .filter(([, value]) => !String(value || "").trim())
      .map(([name]) => name);
    if (missingUrls.length > 0) {
      throw new Error(
        `FATAL: Petpooja is enabled in production but ${missingUrls.join(", ")} ` +
          `${missingUrls.length === 1 ? "is" : "are"} unset — the vendor's dev hosts are never used in production.`
      );
    }
    // Required URLs plus any configured non-empty optional URL (menu) are
    // validated for dev-hosts/https; an unset optional URL is simply skipped.
    const petpoojaUrls: Array<[string, string]> = [...requiredUrls];
    if (String(config.petpooja.menuUrl || "").trim()) {
      petpoojaUrls.push(["PETPOOJA_MENU_URL", config.petpooja.menuUrl]);
    }
    if (String(config.petpooja.riderStatusUrl || "").trim()) {
      petpoojaUrls.push(["PETPOOJA_RIDER_STATUS_URL", config.petpooja.riderStatusUrl]);
    }
    const devHosted = petpoojaUrls
      .filter(([, value]) =>
        // DNS is case-insensitive; a QLE1... spelling is the same dev gateway.
        PETPOOJA_DEV_HOSTS.some((host) =>
          String(value).toLowerCase().includes(host.toLowerCase())
        )
      )
      .map(([name]) => name);
    if (devHosted.length > 0) {
      throw new Error(
        `FATAL: ${devHosted.join(", ")} points at Petpooja's DEV hosts in production — ` +
          `set the live endpoints issued for this merchant.`
      );
    }
    // Live endpoints must be real https URLs: an http:// override would put
    // KOT payloads (and credentials) on the wire in cleartext, embedded
    // userinfo is a credential-in-URL smell, and a malformed value would only
    // fail later as a lost order. No host allowlist — the vendor issues these
    // hosts per merchant, so any well-formed https endpoint is accepted.
    const invalidUrls = petpoojaUrls
      .filter(([, value]) => {
        try {
          const parsed = new URL(String(value).trim());
          return (
            parsed.protocol !== "https:" ||
            !!parsed.username ||
            !!parsed.password ||
            !parsed.hostname
          );
        } catch {
          return true;
        }
      })
      .map(([name]) => name);
    if (invalidUrls.length > 0) {
      throw new Error(
        `FATAL: ${invalidUrls.join(", ")} must be valid https URL(s) in production ` +
          `(https scheme via URL parsing, no http, no credentials, not malformed) — ` +
          `set the live endpoints issued for this merchant.`
      );
    }
  }
}
