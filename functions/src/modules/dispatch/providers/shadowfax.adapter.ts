import { assertLiveDispatchContext, config, isDeclaredProduction } from "../../../config/env";
import type {
  DispatchBookContext,
  DispatchQuoteContext,
  ProviderAdapter,
  ProviderBookResult,
  ProviderQuoteOk,
} from "../types";
import { ProviderDispatchError } from "../types";
import { normalizePhone } from "../dropContact";
import {
  assertCourierCodBookingAllowed,
  assertCourierCodProviderReady,
  courierCashDuePaise,
  isServerCashOrder,
} from "./cashCollection";
import {
  QUOTE_TTL_MS,
  assertProviderOk,
  bookAmbiguous,
  createOrderResponseUncertain,
  dropAddressBlock,
  dropContact,
  fetchProviderJson,
  isProvenPreSendFailure,
  mockRateFare,
  mockRider,
  pickFiniteNumber,
  pickupAddressBlock,
  pickupContact,
  sanitizeTrackingUrl,
  unparseable,
} from "./shared";

/**
 * Shadowfax adapter — Hyperlocal **Marketplace** API.
 *
 * WHY MARKETPLACE AND NOT DEDICATED STORE — the ONE place this decision and its
 * contract differences live (do NOT build the second model without an explicit
 * product decision):
 *
 *   Shadowfax publishes two hyperlocal models. **Dedicated Store** is aimed at
 *   fixed brick-and-mortar outlets: stores are pre-registered at Shadowfax and
 *   an order names a static `store_code` (`PUT /api/v2/store_serviceability/`,
 *   `POST /api/v2/stores/orders/`, serviceability answers
 *   `available_rider_count` / `busy_rider_count`). **Marketplace** is per-order:
 *   the pickup pin and its address travel with every order, identified by the
 *   merchant-level `client_code` (serviceability `PUT /api/v1/order-serviceability/`,
 *   booking `POST /api/v2/orders/`).
 *
 *   We implement MARKETPLACE because that is the model this whole codebase —
 *   order schema, `client_code` env, contract-gate tests — was built and
 *   reviewed against, and because switching models needs a Shadowfax-side store
 *   onboarding step (`store_code` per branch) that does not exist yet. The
 *   differences a future migration must re-derive rather than patch in place:
 *
 *     Dimension            | Marketplace (implemented)        | Dedicated Store
 *     ---------------------|----------------------------------|---------------------------
 *     Auth                 | Token or OAuth2 Bearer           | Token ONLY
 *     Serviceability       | PUT /api/v1/order-serviceability/| PUT /api/v2/store_serviceability/
 *     Serviceability input | pickup+drop lat/lng, paid, value | store_code, paid, value
 *     Serviceability reply | delivery_cost, pickup_eta         | + available/busy rider count
 *     Place order          | POST /api/v2/orders/             | POST /api/v2/stores/orders/
 *     Place order body     | client_code + pickup/drop blocks | store_code + customer_details
 *     `paid` type          | STRING enum "true"/"false"       | BOOLEAN
 *     Address              | address, max 255 per block       | address_line_1/2
 *     Edit order           | PUT /api/v2/orders/{id}/edit/     | PUT /api/v1/stores/edit-order/
 *     Cancel order         | PUT /api/v2/orders/{id}/cancel/  | SAME endpoint
 *
 *   Everything below is Marketplace. Nothing here is model-agnostic enough to
 *   reuse silently, which is exactly why the list is above instead of scattered.
 *
 * CONTRACT STATUS: OFFICIAL DOCS CAPTURED 2026-10-29 and re-verified 2026-11-02
 * (orders, callbacks, schemas, order lifecycle, serviceability pages). Documented:
 *   - Auth: `Authorization: Token <token>` or OAuth2 `POST /oauth/token/`
 *     (client credentials, 24h expiry).
 *   - Quote = serviceability: `PUT /api/v1/order-serviceability/` →
 *     `{ serviceable, pickup_eta, delivery_cost }`. HTTP 400 (non-serviceable
 *     area) and a 200 body with `serviceable:false` both class not_serviced
 *     (DR3) — no fare is invented (DR2). No distance field → haversine.
 *   - Book: `POST /api/v2/orders/` with `client_code`
 *     (SHADOWFAX_CLIENT_CODE), `order_details` (paid is the STRING
 *     "true"/"false", `client_order_id` required), pickup/drop details
 *     (`city`/`name`/`address`/`contact_number` and numeric lat/lng — city and
 *     address are required, address maxLength 255), `order_items`. Response:
 *     `{ message, data: { sfx_order_id, track_url, rider_details, ... } }`. The
 *     rider arrives later via the ALLOTTED callback, so book falls back to a
 *     pending rider identity.
 *   - Retry window: place the order within a couple of minutes of a successful
 *     serviceability check (the official docs state this; the router quotes
 *     immediately before booking, DR7). The CALLBACK window is separate and much
 *     shorter — "5-minute intervals, up to 7 attempts" (35 min), which is why
 *     `shadowfax.reconcile.ts` polls `GET .../status/` as the documented
 *     reconciliation fallback.
 *
 * Delivery OTP is deliberately NOT sent (see `drop_details`). The provider stays
 * behind SHADOWFAX_CONTRACT_VERIFIED until a human confirms the vendor-issued
 * integration packet and live credentials; credentials alone never enable live
 * traffic.
 */

function shadowfaxHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    // Trim HERE as well as in the guard: validate-what-you-send. A token pasted
    // with a trailing newline/space would otherwise pass the guard and reach the
    // wire as `Authorization: Bearer  abc ` -> 401 -> classified transient -> a
    // silent walk to another courier for a LOCAL config fault.
    Authorization: `Token ${(config.shadowfax.apiKey || "").trim()}`,
  };
}

/**
 * Fail closed on a missing token BEFORE any provider call. `isEligible()`
 * already requires the key, so the router never reaches this — but a direct
 * adapter call (a future caller, a test harness, a refactor) would otherwise
 * send `Authorization: Bearer ` and get an opaque 401 classified as transient.
 *
 * Deliberately a plain Error, not ProviderDispatchError: a missing credential is
 * not a provider failure. At BOOK time that keeps the router from releasing the
 * claim and walking to another courier (it walks only on ProviderDispatchError);
 * at QUOTE time the fan-out already folds any throw into a `transient_failure`
 * outcome, which can never book a rider — so the guard's no-walk guarantee is a
 * book-path property, and quote() simply never hits the wire unauthenticated.
 */
function assertShadowfaxCredentials(operation: string): void {
  // Trimmed: an env value of "   " is not a token. `isEligible()` only checks
  // truthiness, so a whitespace-only key would otherwise pass the eligibility
  // gate and reach the wire as `Authorization: Bearer    ` (opaque 401).
  const token = (config.shadowfax.apiKey || "").trim();
  if (!token) {
    const err: any = new Error(
      `Shadowfax ${operation} requires SHADOWFAX_API_KEY - refusing to call the provider with an empty token`
    );
    err.statusCode = 503;
    err.code = "DISPATCH_PROVIDER_UNCONFIGURED";
    throw err;
  }
}

function shadowfaxBaseMisconfigured(operation: string, raw: string): never {
  const snippet = raw ? ` "${redactedBaseSlice(raw)}"` : " (empty)";
  const err: any = new Error(
    `Shadowfax ${operation} requires a usable absolute https:// SHADOWFAX_BASE_URL - got${snippet}, refusing to send the auth token to a misconfigured base`
  );
  err.statusCode = 503;
  err.code = "DISPATCH_PROVIDER_MISCONFIGURED";
  throw err;
}

/**
 * The failure path echoes a config value into staff-visible dispatchError and
 * captureErrorSnapshot alerts. Redact BEFORE slicing: 60-char truncation is
 * truncation, not redaction. Three leak shapes (GLM verify findings):
 *   1. scheme://userinfo@ — redact the userinfo.
 *   2. query/fragment secrets — the guard refuses any ?/# anyway, so the echo
 *      is truncated at the first ?/# and nothing diagnostic is lost.
 *   3. credential-shaped authority with NO @ ("https://key:secret") — the
 *      @-rule cannot match it, so the whole authority is elided; the operator
 *      still sees the value type, the secret never leaves the guard.
 * A plain hostname is kept — it is the one piece a debugging operator needs
 * and never a secret.
 */
function redactedBaseSlice(raw: string): string {
  let echo = raw.split(/[?#]/)[0];
  let redactedAt = false;
  const atForm = /([a-z][a-z0-9+.-]*:\/\/)[^@/\s]*@/i;
  if (atForm.test(echo)) {
    echo = echo.replace(atForm, "$1[redacted]@");
    redactedAt = true;
  }
  const schemeMatch = echo.match(/^([a-z][a-z0-9+.-]*:\/\/)([^\s]*)$/i);
  // Credential-shaped colon only (GLM r2 finding 2): a plain "host:8443"
  // authority must stay visible for the operator — elide when the part after
  // the first colon contains a second colon or any non-digit, i.e. looks like
  // a secret, not a port.
  const authority = schemeMatch ? schemeMatch[2] : "";
  const colonAt = authority.indexOf(":");
  const rest = colonAt >= 0 ? authority.slice(colonAt + 1) : "";
  if (
    schemeMatch &&
    !redactedAt &&
    /[:@]/.test(authority) &&
    (colonAt < 0 || /:.+:/.test(authority) || /[^0-9]/.test(rest))
  ) {
    return `${schemeMatch[1]}[authority elided]`;
  }
  // Scheme-less pastes have no :// anchor for the rules above (DS r2 finding
  // 3): "key:secret@host", "key:secret", "//key:secret@host", "mailto:key:secret".
  // Redact any <token>@ generically (idempotent for the [redacted]@ form
  // already produced), then elide a colon-pair value with no endpoint content.
  echo = echo.replace(/([^@\s]+)@/g, "[redacted]@");
  const deScheme = echo.replace(/^\/\//, "");
  if (!/:\/\//.test(echo) && /^[^\s/]+:[^\s/]+$/.test(deScheme)) {
    return "[value elided]";
  }
  return echo.slice(0, 60);
}

/**
 * Fail closed on a misconfigured SHADOWFAX_BASE_URL BEFORE any provider call.
 * `env.ts` only falls back to the default for EMPTY values, so a truthy-garbage
 * env value (paste whitespace, a scheme-less host, an http:// base) used to
 * reach `fetch` verbatim: URL construction threw `TypeError: Failed to parse
 * URL` inside fetchProviderJson, where classifyThrown() relabels EVERY throw
 * as a provider `transient` — the same defect class the empty-token guard
 * closed (4be553b): a LOCAL config fault indistinguishable from the provider
 * having a bad day (walkable at book time). `http://` additionally sends the
 * bearer token in cleartext. Plain Error, not ProviderDispatchError: a
 * misconfigured base is not a provider failure, so the router cannot release
 * the claim and walk to another courier for it.
 *
 * Refuses: unparseable values; non-https schemes; empty hosts; userinfo,
 * query- or fragment-bearing values; and non-root paths. The endpoints are
 * APPENDED to the base, so a bare query marker ("https://host?" — whatwg-parsed
 * search is the EMPTY string, an empty `hash` for "#") would swallow the
 * appended path into the query string, and a non-root path would join into
 * "/v1/api/v1/…" — both are a guaranteed provider 4xx, i.e. a local typo
 * mislabelled not_serviced. Never checks reachability, port, or host shape:
 * a parseable https:// single-label host still goes out (documented residual).
 * Returns the validated base so guard and wire read the same value and cannot
 * drift around an await (DS r2 finding 7).
 */
function assertShadowfaxBaseUrl(operation: string): string {
  const raw = (config.shadowfax.baseUrl || "").trim();
  if (!isUsableShadowfaxBaseUrl(raw)) {
    shadowfaxBaseMisconfigured(operation, raw);
  }
  return new URL(raw).origin;
}

/**
 * Shared predicate for the adapter guard and the readiness report: one truth
 * for "is this base usable", so a typo cannot pass readiness and only fail at
 * quote/book time.
 */
export function isUsableShadowfaxBaseUrl(rawValue: unknown): boolean {
  const raw = typeof rawValue === "string" ? rawValue.trim() : "";
  let parsed: URL | null = null;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = null;
  }
  return !!(
    parsed &&
    parsed.protocol === "https:" &&
    parsed.hostname &&
    !parsed.username &&
    !parsed.password &&
    // `https://host?` parses with an EMPTY search (and `#` an empty hash), so
    // the parsed-truthiness checks alone miss the bare markers — test the raw.
    !parsed.search &&
    !parsed.hash &&
    !/[\?#]/.test(raw) &&
    parsed.pathname.replace(/\/+$/, "") === ""
  );
}

/** Cancel a remote booking before releasing its local binding. */
export async function cancelShadowfaxOrder(providerOrderId: string, reason = "Cancelled by restaurant"): Promise<void> {
  assertShadowfaxCredentials("cancel");
  const base = assertShadowfaxBaseUrl("cancel");
  if (!/^\d+$/.test(providerOrderId)) {
    const err: any = new Error("Shadowfax cancellation requires a numeric provider order id");
    err.statusCode = 422;
    err.code = "DISPATCH_PROVIDER_ORDER_ID_INVALID";
    throw err;
  }
  const response = await fetchProviderJson("shadowfax", `${base}/api/v2/orders/${providerOrderId}/cancel/`, {
    method: "PUT",
    headers: shadowfaxHeaders(),
    body: JSON.stringify({ reason: (reason.trim() || "Cancelled by restaurant").slice(0, 128), user: "Seller" }),
  });
  assertProviderOk(response, "shadowfax");
  // A 2xx is not proof of cancellation: the vendor may answer 200 with an
  // explicit failure envelope (wrong id, non-cancellable state, wrong client
  // code). Confirming that would release the two-riders block while the first
  // rider is still live. Only EXPLICIT failure signals are refused here - the
  // response contract is behind SHADOWFAX_CONTRACT_VERIFIED, so a message-only
  // guess must not block a real cancel.
  const body: any = (response as any)?.data;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const successField = (body as any).success;
    const statusField = String((body as any).status ?? "").trim().toLowerCase();
    const explicitFailure =
      successField === false ||
      (typeof successField === "string" &&
        successField.trim() !== "" &&
        !["1", "true", "success"].includes(successField.trim().toLowerCase())) ||
      ["failed", "failure", "error"].includes(statusField);
    if (explicitFailure) {
      const err: any = new Error(
        "Shadowfax cancel was not confirmed (the vendor answered with a failure envelope)"
      );
      err.code = "PROVIDER_CANCEL_UNCONFIRMED";
      throw err;
    }
  }
}

/**
 * GET `.../status/` → the documented `OrderData` body.
 *
 * The endpoint (like every Marketplace order endpoint) answers
 * `OrderSuccessResponse` = `{ message, data: OrderData }`, so the pull caller
 * must not be handed the envelope: `data.status` / `data.rider_details` are the
 * fields the reconciler reads. The flat shape is kept as a compatibility
 * fallback, the same rule the book path uses for `sfx_order_id`.
 */
export async function getShadowfaxOrderStatus(providerOrderId: string): Promise<any> {
  assertShadowfaxCredentials("status");
  const base = assertShadowfaxBaseUrl("status");
  if (!/^\d+$/.test(providerOrderId)) throw new Error("Shadowfax status requires a numeric provider order id");
  const response = await fetchProviderJson("shadowfax", `${base}/api/v2/orders/${providerOrderId}/status/`, {
    method: "GET", headers: shadowfaxHeaders(),
  });
  assertProviderOk(response, "shadowfax");
  const body = response.data;
  return body && typeof body === "object" && body.data && typeof body.data === "object"
    ? body.data
    : body;
}

export async function markShadowfaxDispatchReady(clientOrderId: string, timestamp: string): Promise<void> {
  assertShadowfaxCredentials("dispatch-ready");
  const base = assertShadowfaxBaseUrl("dispatch-ready");
  if (!clientOrderId.trim() || !Number.isFinite(Date.parse(timestamp))) throw new Error("Shadowfax dispatch-ready requires a client order id and timestamp");
  const response = await fetchProviderJson("shadowfax", `${base}/api/v2/orders/${encodeURIComponent(clientOrderId)}/dispatch-ready/`, {
    method: "PUT", headers: shadowfaxHeaders(), body: JSON.stringify({ shipment_ready_timestamp: timestamp }),
  });
  assertProviderOk(response, "shadowfax");
}

/**
 * Shadowfax `paid` is the documented STRING enum "true"/"false" (never a
 * boolean — that is the Dedicated Store model's shape). Prepaid means the
 * server already captured the money; anything else (COD, pending, absent) must
 * say "false" so the rider collects: claiming "true" for an unpaid order would
 * have the courier hand over goods the customer never paid for.
 */
function paidFlag(ctx: DispatchQuoteContext): string {
  // Launch policy: no courier collects cash. A server-owned cash order is
  // therefore prepaid to the courier ("true"); a verified zero due has nothing
  // to collect. Pre-order quotes (no ctx.order) also send "true" on this
  // prepaid-only launch. Payable cash never reaches a booking (shared guard),
  // and an explicit unpaid/COD order context keeps "false".
  if (!ctx.order) return "true";
  if (isServerCashOrder(ctx.order)) return "true";
  const status = String(ctx.order?.paymentStatus || "").toLowerCase();
  return status === "completed" || status === "paid" ? "true" : "false";
}

/**
 * `scheduled_time` is deliberately NOT sent: Burgonomics takes no pre-orders
 * today (no scheduled-slot field exists on the order schema), and the docs say
 * an absent value means "now". Sending a synthesized timestamp would move a
 * live order into a future slot nobody asked for.
 */

/** Order value for serviceability/place-order payloads (INR, number). */
function orderValueInr(ctx: DispatchQuoteContext): number {
  // The documented Marketplace API has no separate COD-amount field: `paid`
  // is the collection instruction and `order_value` is the amount. For a
  // server-owned COD order it must be the SERVER's cashDuePaise, never the
  // displayed grand total (which may include online-only adjustments).
  if (isServerCashOrder(ctx.order)) {
    const cashDue = courierCashDuePaise(ctx.order);
    // Only a server-verified zero due is a real prepaid value at launch; a
    // payable cash order is refused before booking and uses the priced total.
    if (cashDue === 0) return 0;
  }
  return (
    pickFiniteNumber(
      ctx.order?.pricing?.grandTotal,
      ctx.order?.totals?.grandTotal,
      ctx.order?.grandTotal,
      ctx.order?.total,
      ctx.order?.totalAmount
    ) ?? 0
  );
}

/** Contact numbers are bare 10-digit national format (doc examples). Returns
 * "" when no real number can be derived from either source — never the old
 * invented literal "9876543210" (audit finding 5).
 *
 * P1-F: normalisation goes through the shared `normalizePhone` so a stored
 * `+91XXXXXXXXXX` (what the drop-contact resolver persists) becomes the bare
 * national form the docs require, instead of relying on a blind last-10 slice
 * that can silently take the wrong digits from a malformed value. */
function contactDigits(raw: string | undefined, fallback?: string): string {
  const national = (v: string | undefined): string => {
    const e164 = normalizePhone(v);
    if (!e164) return "";
    const digits = e164.replace(/\D/g, "");
    return digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits.slice(-10);
  };
  return national(raw) || national(fallback) || "";
}

/**
 * `LocationDetails.city` — documented REQUIRED on both the pickup and drop
 * blocks. The adapter used to read `order.branchCity`, which real orders do not
 * carry (`OrderStoreSnapshot` is `order.store`), so every real booking sent
 * `""` to a required field = a guaranteed 400 classified transient = a silent
 * walk to another courier for a LOCAL data gap.
 *
 * Sources are REAL order fields only, in snapshot-first order; nothing is
 * invented (`city: ""` used to be "unknown", a hardcoded "Ahmedabad" geocoded a
 * branch in another city to the wrong place — audit finding 6).
 */
function resolvePickupCity(order: Record<string, any>): string {
  const candidates = [order.store?.city, order.branchCity, order.branch?.city];
  const found = candidates.find((c) => typeof c === "string" && c.trim());
  return found ? String(found).trim().slice(0, 80) : "";
}

function resolveDropCity(order: Record<string, any>, dropCity: string | undefined): string {
  const candidates = [dropCity, order.deliveryAddress?.city, order.address?.city];
  const found = candidates.find((c) => typeof c === "string" && c.trim());
  return found ? String(found).trim().slice(0, 80) : "";
}

/** Exposed for contract tests; the serviceability call uses exactly this. */
export function buildShadowfaxServiceabilityPayload(
  ctx: DispatchQuoteContext
): Record<string, any> {
  return {
    pickup_latitude: String(ctx.pickup.lat),
    pickup_longitude: String(ctx.pickup.lng),
    drop_latitude: String(ctx.drop.lat),
    drop_longitude: String(ctx.drop.lng),
    paid: paidFlag(ctx),
    order_value: orderValueInr(ctx),
    ...(ctx.orderId ? { COID: ctx.orderId } : {}),
    stage_of_check: "pre_order",
    // Documented OPTIONAL, stated explicitly. Burgonomics has no rain feed and
    // no surge engine, so the honest values are false/0 — never a fabricated
    // surge, and never an omitted field the provider might default upward.
    rain_flag: false,
    client_surge: 0,
  };
}

/**
 * Documented `order_details` for the place-order call. `paid: "false"` with
 * `order_value` equal to `cashDuePaise / 100` is the maximum honest COD
 * instruction this API supports; no undocumented collection key is invented.
 */
export function buildShadowfaxOrderDetails(
  ctx: DispatchQuoteContext
): Record<string, any> {
  assertCourierCodProviderReady(ctx.order, "shadowfax");
  return {
    order_value: orderValueInr(ctx),
    paid: paidFlag(ctx),
    client_order_id: ctx.orderId,
  };
}

export const shadowfaxAdapter: ProviderAdapter = {
  provider: "shadowfax",

  isEligible(): boolean {
    // Both creds are required: quote needs the token, book needs client_code.
    // A keyed-but-incomplete provider is EXCLUDED (DR2), never walked into a
    // guaranteed book failure.
    // Key grant alone is NOT enough: the official docs are captured, but the
    // vendor-issued integration packet and live credentials still need human
    // confirmation. A keyed provider stays out of the live fan-out until a
    // human records SHADOWFAX_CONTRACT_VERIFIED=true. Without this, "keys granted" would
    // silently send real traffic to an unconfirmed integration the moment
    // DISPATCH_REQUIRE_LIVE was off (GAP 2, readiness gate is opt-in).
    return (
      config.shadowfax.enabled &&
      ((!!config.shadowfax.apiKey &&
        !!config.shadowfax.clientCode &&
        config.shadowfax.contractVerified &&
        // F2 runtime half (Borzo parity): a declared-production process must
        // not book through a keyed Shadowfax whose callback secret is empty -
        // the booked rider's status could never be verified or the order
        // closed. Declared production ALSO requires the explicit HMAC
        // confirmation because the static shared-header fallback is refused
        // there. Boot fails closed; these cover post-boot config mutation.
        (!isDeclaredProduction() ||
          (!!(config.shadowfax.webhookSecret || "").trim() &&
            config.shadowfax.hmacConfirmed))) ||
        config.mock.shadowfaxDispatch)
    );
    // A garbage SHADOWFAX_BASE_URL is DELIBERATELY not an exclusion here: the
    // adapter refuses it pre-wire with the loud DISPATCH_PROVIDER_MISCONFIGURED
    // plain Error, staff-visible through dispatchQuote.providers[].error, which
    // surfaces the operator typo; silently excluding the provider instead would
    // tuck the misconfiguration behind a clean fan-out miss (DR2 demands
    // exclusion for "not keyed", not for config it can name and refuse).
    // NOTE: dispatch.readiness() currently records only urlHost/TEST-host for
    // shadowfax and adds NO violation for a garbage base — the base-refusal
    // lives solely in this adapter (readiness hunk proposed to lane 04).
  },

  async quote(ctx: DispatchQuoteContext): Promise<ProviderQuoteOk> {
    const { calculateHaversineDistanceKm, estimatePickupMinutes } = await import("../../../core/geo");
    const fallbackKm = calculateHaversineDistanceKm(
      ctx.pickup.lat,
      ctx.pickup.lng,
      ctx.drop.lat,
      ctx.drop.lng
    );

    if (config.mock.shadowfaxDispatch) {
      assertLiveDispatchContext("shadowfax quote");
      const distanceKm = fallbackKm;
      return {
        provider: "shadowfax",
        outcome: "ok",
        fare: mockRateFare("shadowfax", distanceKm),
        distanceKm,
        pickupEtaMinutes: 9,
        quoteId: `QTE-SFX-${Math.floor(10000 + Math.random() * 90000)}`,
        expiresAt: Date.now() + QUOTE_TTL_MS,
        source: "shadowfax_mock_rate_card",
      };
    }

    assertShadowfaxCredentials("quote");
    const shadowfaxBase = assertShadowfaxBaseUrl("quote");

    const res = await fetchProviderJson(
      "shadowfax",
      `${shadowfaxBase}/api/v1/order-serviceability/`,
      {
        method: "PUT",
        headers: shadowfaxHeaders(),
        body: JSON.stringify(buildShadowfaxServiceabilityPayload(ctx)),
      }
    );
    // HTTP 400 "Order in non-serviceable area" → not_serviced via DR3 classify.
    assertProviderOk(res, "shadowfax");

    // 200-but-not-serviceable (no riders / out of coverage) is not a failure
    // class mixup: it is a clean not_serviced verdict (DR2/DR3).
    if (res.data && res.data.serviceable === false) {
      throw new ProviderDispatchError(
        "shadowfax",
        "not_serviced",
        `shadowfax not serviceable: ${String(
          res.data.reason || "no riders or area uncovered"
        ).slice(0, 160)}`
      );
    }

    const fare = pickFiniteNumber(res.data?.delivery_cost);
    if (fare === null) throw unparseable("shadowfax", "serviceability delivery_cost");

    // Provider ETA when it actually sent one; otherwise a LOCAL estimate that is
    // flagged. The previous bare `?? 9` was a fabricated provider-looking number
    // on a customer-visible quote with nothing distinguishing it from real data.
    const providerEta = pickFiniteNumber(res.data?.pickup_eta);

    return {
      provider: "shadowfax",
      outcome: "ok",
      fare,
      // The serviceability response carries no distance — haversine fallback.
      distanceKm: fallbackKm,
      pickupEtaMinutes: providerEta ?? estimatePickupMinutes(),
      etaEstimated: providerEta === null,
      // No server-side quote id exists; the local id + fare are the proof (DR7).
      quoteId: `QTE-SFX-${Date.now()}`,
      expiresAt: Date.now() + QUOTE_TTL_MS,
      source: "shadowfax_api_live",
    };
  },

  async book(ctx: DispatchBookContext): Promise<ProviderBookResult> {
    // Snapshot AND live branch approval: a checkout-time flag revoked later
    // must stop a new booking, while an existing booking is replayed earlier.
    await assertCourierCodBookingAllowed(ctx.order, "shadowfax");
    if (config.mock.shadowfaxDispatch) {
      assertLiveDispatchContext("shadowfax book");
      const providerOrderId = `SFX-ORD-${Math.floor(100000 + Math.random() * 900000)}`;
      const rider = mockRider("shadowfax", ctx.orderId);
      return {
        kind: "booked",
        provider: "shadowfax",
        providerOrderId,
        riderName: rider.name,
        riderPhone: rider.phone,
        riderVehicleNumber: rider.vehicle,
        trackingUrl: `https://shadowfax.in/track/${providerOrderId}`,
        source: "mock",
        geoSource: "live_gps",
      };
    }

    assertShadowfaxCredentials("book");
    // Before the clientCode check: a base-url config fault must surface as the
    // local MISCONFIGURED Error, not be outrun by the walkable transient that a
    // missing clientCode throws.
    const shadowfaxBase = assertShadowfaxBaseUrl("book");

    if (typeof ctx.orderId !== "string" || !ctx.orderId.trim()) {
      const err: any = new Error("Shadowfax booking requires a client order id");
      err.statusCode = 422;
      err.code = "DISPATCH_ORDER_ID_MISSING";
      throw err;
    }

    // Trimmed like the token (GLM r2 finding 3): a whitespace-pasted
    // SHADOWFAX_CLIENT_CODE is not a code — it would reach the wire verbatim
    // as a guaranteed 4xx mislabelled transient; refuse it as missing instead.
    const clientCode = (config.shadowfax.clientCode || "").trim();
    if (!clientCode) {
      throw new ProviderDispatchError(
        "shadowfax",
        "transient",
        "shadowfax client_code (SHADOWFAX_CLIENT_CODE) not configured"
      );
    }

    const order = ctx.order || {};
    const pickup = pickupContact(order);
    const drop = dropContact(ctx);
    const dropAddr = dropAddressBlock(order);
    const items = Array.isArray(order.items) ? order.items : [];

    // A real contact is required to place an order: the old code fell back to
    // the invented literal "9876543210" (audit finding 5). Fail closed instead
    // of transmitting a fabricated number. The official 2026-10-29 docs now
    // document the required pickup/drop contact fields; live traffic still
    // needs the vendor-issued integration packet and credentials.
    const pickupContactNumber = contactDigits(pickup.phone);
    const dropContactNumber = contactDigits(drop.phone, ctx.customerPhone);
    if (!pickupContactNumber || !dropContactNumber) {
      // MISSING LOCAL INPUT, not a provider response. The old error blamed
      // Shadowfax ("returned an unparseable contact phone") and was classified
      // transient, which invited a failover for an order no provider can serve.
      // Plain Error => the router aborts without walking to another rider.
      const err: any = new Error(
        !pickupContactNumber
          ? "Shadowfax booking needs a pickup contact phone - add the branch phone to the branch profile, then retry dispatch."
          : "Shadowfax booking needs a delivery contact phone - add the customer's phone to the order, then retry dispatch."
      );
      err.statusCode = 422;
      err.code = "DISPATCH_CONTACT_MISSING";
      throw err;
    }

    // `LocationDetails.city` is REQUIRED (docs: `city · required` on BOTH
    // blocks). Same fail-closed rule as the contact gate: an empty required
    // field is a guaranteed provider 400, which DR3 classifies as
    // transient/not_serviced — a failover attempt for a LOCAL data gap. The
    // city is never invented; a branch or address without one needs fixing.
    const pickupCity = resolvePickupCity(order);
    const dropCity = resolveDropCity(order, dropAddr.city);
    if (!pickupCity || !dropCity) {
      const err: any = new Error(
        !pickupCity
          ? "Shadowfax booking needs the pickup city - add the branch city to the branch profile, then retry dispatch."
          : "Shadowfax booking needs the delivery city - add the city to the delivery address, then retry dispatch."
      );
      err.statusCode = 422;
      err.code = "DISPATCH_LOCALITY_MISSING";
      throw err;
    }

    const orderItems = items.length
      ? items.slice(0, 50).map((it: any, i: number) => ({
          id: String(it.id || it.productId || `item_${i + 1}`),
          name: String(it.name || "Food item").slice(0, 200),
          price:
            pickFiniteNumber(it.price, it.unitPrice, it.basePrice, it.unit_price, it.base_price) ?? 0,
          quantity: Math.max(1, Math.trunc(pickFiniteNumber(it.quantity) ?? 1)),
        }))
      : [{ id: "order", name: "Food order", price: orderValueInr(ctx), quantity: 1 }];

    // (F08 R4) Payload/contact/header construction happens OUTSIDE the wire try
    // so a typed LOCAL gate keeps its exact classification and zero-fetch
    // guarantee, and a wire throw can never be mistaken for local evidence.
    const createHeaders = shadowfaxHeaders();
    const createPayload = {
          client_code: clientCode,
          order_details: {
            ...buildShadowfaxOrderDetails(ctx),
            // OTP FIELDS ARE DELIBERATELY ABSENT (DECIDED, not an oversight).
            // The schema offers `order_details.pickup_otp`, `return_otp` and
            // `drop_details.delivery_otp`, but our handover OTP exists to prove
            // customer possession to OUR rider/branch — it is stored only as a
            // HASH (`deliveryOtpHash`, porter.service.verifyDeliveryOtp) and the
            // plaintext is never retained after issuance. Sending it would mean
            // either storing a recoverable copy of a customer secret or
            // transmitting a hashed nonce the rider cannot use. The courier
            // therefore needs no OTP, and Burgonomics still verifies handover
            // itself (verifyDeliveryOtp / the courier webhook).
          },
          pickup_details: {
            // Real branch snapshot locality; never invented, never empty (the
            // gate above refuses a booking that cannot name one).
            city: pickupCity,
            contact_number: pickupContactNumber,
            name: (pickup.name || "Burgonomics Branch").slice(0, 120),
            address: (pickupAddressBlock(order) || "Burgonomics Branch").slice(0, 255),
            latitude: ctx.pickup.lat,
            longitude: ctx.pickup.lng,
          },
          drop_details: {
            // Same rule on the drop side: the order's own address snapshot is
            // the only source, and the gate above refuses an empty city.
            city: dropCity,
            contact_number: contactDigits(drop.phone, ctx.customerPhone || ""),
            name: (drop.name || "Customer").slice(0, 120),
            address: (dropAddr.line || "Customer Delivery Address").slice(0, 255),
            latitude: ctx.drop.lat,
            longitude: ctx.drop.lng,
          },
          order_items: orderItems,
        };
    let res: any;
    try {
      res = await fetchProviderJson("shadowfax", `${shadowfaxBase}/api/v2/orders/`, {
        method: "POST",
        // (F08 proof) never auto-follow a redirect on a CREATE (see Borzo).
        redirect: "error",
        headers: createHeaders,
        body: JSON.stringify(createPayload),
      });
    } catch (err: any) {
      // (F08) Same split as Borzo: only a PROVEN pre-send transport failure
      // (DNS / refused connection) may fail over. A timeout, abort, reset or
      // opaque "fetch failed" means the request may already have created an
      // order, so it parks for reconciliation instead of booking a second rider.
      if (!isProvenPreSendFailure(err)) {
        throw bookAmbiguous(
          "shadowfax",
          "Shadowfax create-order failed without a usable response: the request may already have created an order - do not book another courier; reconcile by client_order_id before any rebook",
          err
        );
      }
      throw err;
    }
    // (F08 R1) Parse id evidence BEFORE the uncertainty branch so a 5xx that
    // still names an order keeps it in the parked error, as DIAGNOSTIC text only
    // (never bound: no dispatchOrderId / deliveryStatus / alias is written).
    const earlyBody = res.data;
    const earlyPayload =
      earlyBody && typeof earlyBody === "object" && earlyBody.data && typeof earlyBody.data === "object"
        ? earlyBody.data
        : earlyBody;
    const rawNamedId = earlyPayload?.sfx_order_id ?? earlyPayload?.order_id ?? null;
    const namedId =
      typeof rawNamedId === "string" && rawNamedId.trim() !== ""
        ? rawNamedId
        : typeof rawNamedId === "number" && Number.isFinite(rawNamedId)
          ? String(rawNamedId)
          : null;

    // (F08) A 5xx or an unreadable body is uncertainty, not rejection: the
    // provider may already hold the order. Kept BEFORE assertProviderOk so the
    // status cannot be turned into a walkable ProviderDispatchError.
    if (createOrderResponseUncertain(res)) {
      throw bookAmbiguous(
        "shadowfax",
        `Shadowfax create-order returned HTTP ${res.status}${
          res.textReadError ? " with an unreadable body" : ""
          }: the order may already exist - do not book another courier; reconcile by client_order_id before any rebook`,
        res.textReadError ? res.textReadErrorMessage : undefined,
        namedId ?? undefined
      );
    }
    assertProviderOk(res, "shadowfax");

    // Official response shape: { message, data: { sfx_order_id, track_url,
    // rider_details, ... } }. Keep the flat shape as a compatibility fallback
    // for older sandbox captures; the nested shape is the documented contract.
    const responseBody = res.data;
    const payload =
      responseBody &&
      typeof responseBody === "object" &&
      responseBody.data &&
      typeof responseBody.data === "object"
        ? responseBody.data
        : responseBody;
    const rawProviderOrderId = payload?.sfx_order_id ?? payload?.order_id ?? payload?.id ?? null;
    const providerOrderId =
      typeof rawProviderOrderId === "string" && rawProviderOrderId.trim() !== ""
        ? rawProviderOrderId
        : typeof rawProviderOrderId === "number" && Number.isFinite(rawProviderOrderId)
          ? String(rawProviderOrderId)
          : null;
    if (providerOrderId === null) {
      // The provider ACCEPTED the request (2xx) but returned no usable id. The
      // delivery may already exist, so this is AMBIGUOUS, never transient:
      // walking to the next provider could book a SECOND real rider for the same
      // order (Borzo parity). A PLAIN Error keeps the property that matters —
      // dispatch.router.ts only walks on for ProviderDispatchError, so anything
      // else releases the claim and throws instead of failing over.
      const err: any = new Error(
        "Shadowfax create-order returned no order id (response shape differs from spec) - do not retry blindly; reconcile with the provider"
      );
      err.statusCode = 502;
      err.code = "PROVIDER_BOOK_AMBIGUOUS";
      err.provider = "shadowfax";
      throw err;
    }

    const rider = payload?.rider_details || payload?.rider || {};
    return {
      kind: "booked",
      provider: "shadowfax",
      providerOrderId: String(providerOrderId),
      // Rider identity arrives with the ALLOTTED callback — pending placeholder
      // until then (webhook DRIVER_ALLOCATED fills the real rider fields).
      // Real identity, or empty. A fabricated placeholder name would be promoted
      // to a customer-visible `status: "rider_assigned"` (dispatch.router.ts);
      // empty keeps the dispatch `pending` until ALLOTTED fills the real rider.
      riderName: rider.rider_name || rider.name || payload?.rider_name || "",
      riderPhone: rider.rider_phone || rider.contact_number || rider.phone || payload?.rider_contact || "",
      riderVehicleNumber:
        rider.vehicle_number || payload?.rider_vehicle || "",
      // Sanitised per candidate, first VALID one wins: an unsafe first field
      // must not shadow a usable later one (same rule as the webhook patch).
      trackingUrl:
        [
          payload?.track_url,
          payload?.track,
          payload?.tracking_url,
        ]
          .map(sanitizeTrackingUrl)
          .find((url: string) => url !== "") || "",
      source: "shadowfax_api_live",
      geoSource: "live_gps",
    };
  },
};
