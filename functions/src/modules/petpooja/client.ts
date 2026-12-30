import { config, isDeclaredProduction } from "../../config/env";

export interface PetpoojaClientConfig {
  appKey: string;
  appSecret: string;
  accessToken: string;
  webhookSecret: string;
  menuUrl: string;
  orderUrl: string;
  stockUrl: string;
  /** Update Order Status (cancel only) — proven against the sandbox 2026-11-20. */
  cancelUrl: string;
  /** Rider Information webhook (rider_status_update, §06) — optional lane. */
  riderStatusUrl: string;
}

/**
 * PETPOOJA_ENABLED=false — the POS bridge is switched OFF.
 *
 * Until this guard existed the flag only decided whether staging readiness
 * DEMANDED the PETPOOJA_* secrets (config/env.ts integrationEnabledForSecret);
 * nothing on the outbound path read it, so a deliberately disabled integration
 * still POSTed KOTs, pulled the Menu API, leased retry rows and burned a paid
 * order's retry budget. The flag is now enforced at every OUTBOUND entrypoint.
 *
 * INBOUND is deliberately untouched: an authenticated menu PUSH still ingests
 * (it costs the vendor nothing and is how the catalogue is corrected), and the
 * stock/86ing policy is not gated here.
 */
export class PetpoojaDisabledError extends Error {
  readonly code = "PETPOOJA_DISABLED";
  /** Service-unavailable, not caller error: the capability is off, not broken. */
  readonly statusCode = 503;

  constructor(operation: string) {
    super(petpoojaDisabledMessage(operation));
    this.name = "PetpoojaDisabledError";
  }
}

/**
 * The bridge is enabled but its vendored configuration is missing/unsafe —
 * unset or whitespace-only credentials, unset required URLs, or (in a declared
 * staging/production process) a vendor URL that is not a clean https endpoint.
 * Typed + 503 so callers can park work as "not configured" (retry/manual lanes)
 * instead of burning a vendor call with empty bearers and recording a vendor
 * failure for what is our own misconfiguration.
 */
export class PetpoojaNotConfiguredError extends Error {
  readonly code = "PETPOOJA_NOT_CONFIGURED";
  /** Service-unavailable: the process is not configured to talk to the POS. */
  readonly statusCode = 503;

  constructor(message: string) {
    super(message);
    this.name = "PetpoojaNotConfiguredError";
  }
}

/**
 * Explicit `=== false` on purpose. The canonical default is ENABLED
 * (`PETPOOJA_ENABLED !== "false"`), so only a deliberate disable blocks work;
 * an older partial config double that omits the property must not be read as a
 * disable. Nothing here relaxes credential checks or the production mock guard
 * — it is an additional, fail-safe gate.
 */
export function isPetpoojaEnabled(): boolean {
  return config.petpooja.enabled !== false;
}

/** One truthful sentence for logs, error messages and deferred-order markers. */
export function petpoojaDisabledMessage(operation: string): string {
  return (
    `Petpooja POS integration is disabled (PETPOOJA_ENABLED=false) — refusing ${operation}. ` +
    `No request left this server; queued POS work resumes when the integration is re-enabled.`
  );
}

/** Throws the typed refusal when the integration is explicitly disabled. */
export function assertPetpoojaEnabled(operation: string): void {
  if (!isPetpoojaEnabled()) throw new PetpoojaDisabledError(operation);
}

/**
 * The vendor's DEV/sandbox gateways (env.ts PETPOOJA_DEV_HOSTS). A declared
 * production process must never hand a caller one of these — a live KOT pushed
 * at a dev gateway is a lost order. Staging deliberately defaults to them (the
 * vendor sandbox), so the dev-host refusal is production-scoped; the https /
 * no-userinfo / credential rules below apply to staging as well.
 */
const PETPOOJA_DEV_HOSTS = [
  "qle1yy2ydc.execute-api.ap-southeast-1.amazonaws.com",
  "47pfzh5sf2.execute-api.ap-southeast-1.amazonaws.com",
];

/**
 * Strict runtime validation applies to a DECLARED staging/production process
 * (or NODE_ENV=production). A declared dev process — and the undeclared
 * local/test processes that boot without BURGONOMICS_ENV (hermetic suites with
 * stubbed fetch, emulator runs) — keep the historical permissive read: boot
 * asserts refuse an undeclared process before any handler runs in a real
 * deploy, so permissiveness here cannot ship live traffic. Declaring
 * BURGONOMICS_ENV=dev on the live project is already refused at boot.
 */
function strictPetpoojaConfig(): boolean {
  const raw = String(process.env.BURGONOMICS_ENV || "")
    .trim()
    .toLowerCase();
  if (raw === "staging" || raw === "production") return true;
  if (raw === "dev") return false;
  return isDeclaredProduction();
}

/** True when the value is not a clean https URL: malformed, non-https, userinfo, or hostless. */
function isInvalidVendorUrl(value: string): boolean {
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
}

function isDevHosted(value: string): boolean {
  return PETPOOJA_DEV_HOSTS.some((host) =>
    String(value).toLowerCase().includes(host.toLowerCase())
  );
}

export type PetpoojaConfigOperation = "all" | "order" | "cancel" | "menu" | "stock" | "riderStatus";

/**
 * Resolve the outbound Petpooja configuration. `operation` selects which vendor
 * URL(s) are REQUIRED for this caller:
 *   - order  → PETPOOJA_ORDER_URL
 *   - cancel → PETPOOJA_CANCEL_URL
 *   - menu   → PETPOOJA_MENU_URL
 *   - stock  → PETPOOJA_STOCK_URL
 *   - all    → menu + order + cancel (+ stock when stockPushEnabled) — default
 * A missing URL for one lane must not block another lane (a dead menu pull
 * cannot gate KOT/cancel). Every NON-EMPTY configured URL is still validated
 * fail-closed for scheme/userinfo/malformed (and dev hosts in production), so
 * an unsafe leftover setting is refused wherever it is configured.
 */
export function getPetpoojaConfig(
  operation: PetpoojaConfigOperation = "all"
): PetpoojaClientConfig {
  // Fail-closed (H-M2/C3): no mock literals. Unset secrets stay "" and every
  // verifier below denies on empty — never verify against a well-known value.
  // webhookSecret is INBOUND-ONLY: it is the static Bearer token Petpooja sends
  // on every callback (compared timing-safely in verifyPetpoojaAuth), and it is
  // never placed in an outbound body/header — grep webhookSecret to audit.
  // There is deliberately NO inbound HMAC verifier: the vendor confirmed
  // (2026-12) callbacks are unsigned bearer calls, so a general HMAC helper
  // here would invite re-wiring a trust path the vendor never offers.
  //
  // URLs have NO dev-host fallback here. Production leaves them empty unless
  // explicitly configured, and this function refuses to hand a caller the
  // vendor's dev gateway — a live KOT pushed there is a lost order.
  //
  // Credentials are trimmed at read: config trims at parse, but a value mutated
  // back to whitespace after boot must not reach the vendor as a real bearer.
  const appKey = String(config.petpooja.appKey || "").trim();
  const appSecret = String(config.petpooja.appSecret || "").trim();
  const accessToken = String(config.petpooja.accessToken || "").trim();
  const menuUrl = String(config.petpooja.menuUrl || "").trim();
  const orderUrl = String(config.petpooja.orderUrl || "").trim();
  // Stock push is VENDOR-MANAGED (config.petpooja.stockPushEnabled, default
  // false) and Petpooja asked us not to call update_item_stock. The URL is
  // still parsed for a future approved endpoint, so it is NOT required while
  // the push is disabled: an empty stock URL is a valid configuration.
  const stockUrl = String(config.petpooja.stockUrl || "").trim();
  const cancelUrl = String(config.petpooja.cancelUrl || "").trim();
  // Rider Information webhook is its own OPTIONAL lane: required only when
  // operation === "riderStatus", never part of "all" so an unset rider URL
  // cannot block KOT push or cancel. When set, it is still validated below.
  const riderStatusUrl = String(config.petpooja.riderStatusUrl || "").trim();
  const requiredUrls: Array<[string, string]> =
    operation === "order"
      ? [["PETPOOJA_ORDER_URL", orderUrl]]
      : operation === "cancel"
        ? [["PETPOOJA_CANCEL_URL", cancelUrl]]
        : operation === "menu"
          ? [["PETPOOJA_MENU_URL", menuUrl]]
          : operation === "stock"
            ? [["PETPOOJA_STOCK_URL", stockUrl]]
            : operation === "riderStatus"
              ? [["PETPOOJA_RIDER_STATUS_URL", riderStatusUrl]]
              : [
                ["PETPOOJA_MENU_URL", menuUrl],
                ["PETPOOJA_ORDER_URL", orderUrl],
                ["PETPOOJA_CANCEL_URL", cancelUrl],
                ...(config.petpooja.stockPushEnabled
                  ? [["PETPOOJA_STOCK_URL", stockUrl] as [string, string]]
                  : []),
              ];
  const missing = requiredUrls
    .filter(([, value]) => !String(value).trim())
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new PetpoojaNotConfiguredError(
      `PETPOOJA_NOT_CONFIGURED: ${missing.join(", ")} unset — refusing to call ` +
        `the vendor's dev hosts. Set the live PETPOOJA_*_URL values in functions/.env.`
    );
  }
  if (strictPetpoojaConfig()) {
    // A declared staging/production process must never POST to the vendor with
    // empty bearers: boot asserts demand these keys, but config stays mutable
    // after boot, so the runtime boundary re-checks (same posture as the
    // production mock guards in env.ts).
    const missingCreds = [
      ["PETPOOJA_APP_KEY", appKey],
      ["PETPOOJA_APP_SECRET", appSecret],
      ["PETPOOJA_ACCESS_TOKEN", accessToken],
    ]
      .filter(([, value]) => !String(value).trim())
      .map(([name]) => name);
    if (missingCreds.length > 0) {
      throw new PetpoojaNotConfiguredError(
        `PETPOOJA_NOT_CONFIGURED: ${missingCreds.join(", ")} unset — refusing to ` +
          `call Petpooja with empty credentials. Set the live PETPOOJA_* keys in functions/.env.`
      );
    }
    // Every configured vendor URL must be a clean https endpoint: http would
    // put credentials + KOT payloads on the wire in cleartext, embedded
    // userinfo is a credential-in-URL smell, and a malformed value would only
    // fail later as a lost order. Fail-closed: validate every NON-EMPTY
    // configured URL even when this operation does not require it; only the
    // operation's URL(s) are required to be present (checked above).
    const vendorUrls: Array<[string, string]> = (
      [
        ["PETPOOJA_MENU_URL", menuUrl],
        ["PETPOOJA_ORDER_URL", orderUrl],
        ["PETPOOJA_CANCEL_URL", cancelUrl],
        ["PETPOOJA_STOCK_URL", stockUrl],
        ["PETPOOJA_RIDER_STATUS_URL", riderStatusUrl],
      ] as Array<[string, string]>
    ).filter(([, value]) => !!value);
    const invalidUrls = vendorUrls
      .filter(([, value]) => isInvalidVendorUrl(value))
      .map(([name]) => name);
    if (invalidUrls.length > 0) {
      throw new PetpoojaNotConfiguredError(
        `PETPOOJA_NOT_CONFIGURED: ${invalidUrls.join(", ")} must be valid https ` +
          `URL(s) (https scheme, no credentials in URL, not malformed) — refusing to call Petpooja.`
      );
    }
    if (isDeclaredProduction()) {
      const devHosted = vendorUrls
        .filter(([, value]) => isDevHosted(value))
        .map(([name]) => name);
      if (devHosted.length > 0) {
        throw new PetpoojaNotConfiguredError(
          `PETPOOJA_NOT_CONFIGURED: ${devHosted.join(", ")} points at Petpooja's ` +
            `DEV hosts in production — refusing to call the dev gateway. Set the live endpoints issued for this merchant.`
        );
      }
    }
  }
  return {
    appKey,
    appSecret,
    accessToken,
    webhookSecret: config.petpooja.webhookSecret || "",
    menuUrl,
    orderUrl,
    stockUrl,
    cancelUrl,
    riderStatusUrl,
  };
}
