import { assertLiveDispatchContext, config, isDeclaredProduction } from "../../../config/env";
import type {
  DispatchBookContext,
  DispatchFailureKind,
  DispatchQuoteContext,
  ProviderAdapter,
  ProviderBookResult,
  ProviderId,
  ProviderQuoteOk,
} from "../types";
import { ProviderDispatchError } from "../types";
import { normalizePhone } from "../dropContact";
import {
  assertCourierCodBookingAllowed,
  assertCourierCodProviderReady,
  borzoMoneyString,
  courierCashDuePaise,
  isServerCashOrder,
} from "./cashCollection";
import {
  QUOTE_TTL_MS,
  bookAmbiguous,
  classifyHttpStatus,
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
  type ProviderHttpResponse,
} from "./shared";

/**
 * Borzo adapter — Business API 1.8, doc-confirmed
 * (https://borzodelivery.com/in/business-api/doc):
 *   - `calculate-order` / `create-order`, header `X-DV-Auth-Token`.
 *   - Money fields are JSON strings ("190.00") — pickFiniteNumber parses.
 *   - Quote fare lives at `order.payment_amount`; distance/ETA are NOT
 *     returned, so distance is haversine (fallbackKm) and ETA is a fixed 8.
 *   - Points use `latitude`/`longitude` (coordinate strings) + point-level
 *     `client_order_id` (≤32 chars, echoed in callbacks as
 *     delivery.client_order_id) + required `contact_person.phone`
 *     (`91` + 10 digits); address max 350 chars.
 *   - `vehicle_type_id` 8 = Motorbike — types 1/2/3/5 are FORBIDDEN for new
 *     orders. Book response: `order.order_id`, `order.points[].tracking_url`.
 */

const BORZO_API_VERSION_PATH = "/api/business/1.8";

const DEFAULT_BORZO_ITEM_WEIGHT_KG = 0.5;
const DEFAULT_BORZO_MIN_WEIGHT_KG = 1;
const DEFAULT_BORZO_MAX_WEIGHT_KG = 20;

function positiveEnvFloat(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw ?? "");
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Parcel weight & insurance configuration for Borzo Business API 1.8.
 *
 * VENDOR-UNVERIFIED NOTICE (L9):
 *   - `references/delivery_routing.md` does NOT document Borzo's per-vehicle-type
 *     weight cap (for `vehicle_type_id: 8` / Motorbike) or any parcel insurance
 *     threshold / wire field name (e.g. `insurance_amount`).
 *   - Therefore `total_weight_kg` (which IS documented and already in the
 *     payload) is derived conservatively from basket item quantities with
 *     env-configurable bounds (`BORZO_ITEM_WEIGHT_KG`, `BORZO_MIN_WEIGHT_KG`,
 *     `BORZO_MAX_WEIGHT_KG`), and declared insurance remains disabled by default
 *     (`BORZO_INSURANCE_THRESHOLD_INR=0`) with NO unverified insurance field sent
 *     on the wire until Borzo confirms the exact field name and thresholds.
 */
export function borzoInsuranceConfig(): {
  thresholdInr: number;
  enabled: boolean;
} {
  const raw = Number(process.env.BORZO_INSURANCE_THRESHOLD_INR ?? "");
  const thresholdInr = Number.isFinite(raw) && raw > 0 ? raw : 0;
  return {
    thresholdInr,
    enabled: false, // Wire field name is undocumented in references/delivery_routing.md
  };
}

/**
 * Derive Borzo `total_weight_kg` from the order's basket item quantities.
 * Falls back to `minWeightKg` (default 1 kg) when items or quantities are
 * missing/empty, and clamps to `[minWeightKg, maxWeightKg]` (rounded to 2
 * decimal places).
 */
export function deriveBorzoTotalWeightKg(order?: Record<string, any>): number {
  const perItemKg = positiveEnvFloat(
    process.env.BORZO_ITEM_WEIGHT_KG,
    DEFAULT_BORZO_ITEM_WEIGHT_KG
  );
  const minKg = positiveEnvFloat(
    process.env.BORZO_MIN_WEIGHT_KG,
    DEFAULT_BORZO_MIN_WEIGHT_KG
  );
  const maxKgRaw = positiveEnvFloat(
    process.env.BORZO_MAX_WEIGHT_KG,
    DEFAULT_BORZO_MAX_WEIGHT_KG
  );
  const maxKg = Math.max(minKg, maxKgRaw);

  const items = Array.isArray(order?.items) ? order.items : [];
  let totalQty = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const rawQty = item.quantity ?? item.qty;
    const qty = typeof rawQty === "string" && rawQty.trim() ? Number(rawQty) : rawQty;
    if (typeof qty === "number" && Number.isFinite(qty) && qty > 0) {
      totalQty += qty;
    }
  }

  const minInt = Math.max(1, Math.ceil(minKg));
  const maxInt = Math.max(minInt, Math.floor(maxKg));
  if (totalQty <= 0) return minInt;
  const rawWeightKg = totalQty * perItemKg;
  return Math.min(maxInt, Math.max(minInt, Math.ceil(rawWeightKg)));
}

/**
 * Fail closed on a missing/whitespace token BEFORE any provider call
 * (Shadowfax parity). `isEligible()` checks truthiness only, so "   " would
 * pass eligibility and reach the wire as a whitespace auth token -> opaque
 * 401 -> transient -> the router walks to another courier for a LOCAL config
 * fault. Deliberately a PLAIN Error (503 DISPATCH_PROVIDER_UNCONFIGURED), not
 * ProviderDispatchError: at book time the router walks only on the typed
 * error, so a missing credential can never be mistaken for a provider fault.
 */
function assertBorzoCredentials(operation: string): void {
  if (!(config.borzo.apiKey || "").trim()) {
    const err: any = new Error(
      `Borzo ${operation} requires BORZO_API_KEY - refusing to call the provider with an empty token`
    );
    err.statusCode = 503;
    err.code = "DISPATCH_PROVIDER_UNCONFIGURED";
    throw err;
  }
}

/**
 * Fail closed on a misconfigured BORZO_BASE_URL before any provider call
 * (Shadowfax parity). env.ts only defaults EMPTY values, so a truthy garbage
 * base previously reached fetch verbatim: an http:// base sent the auth token
 * in cleartext, and an unparseable base threw inside fetch where book()
 * parks it as PROVIDER_BOOK_AMBIGUOUS (needs_reconciliation) — a local typo
 * indistinguishable from a possibly-created order. Accepts exactly the two
 * documented shapes: bare host (`https://robot-in.borzodelivery.com`) or the
 * host already carrying `/api/business/<version>`; both normalise to the
 * versioned base. Refuses non-https, unparseable, userinfo/query/fragment,
 * and any other path. The error echo carries only scheme+hostname (never
 * userinfo or query), so a pasted credential in the value cannot leak into
 * staff-visible dispatchError. Returns the validated base so guard and wire
 * read the same value.
 */
function assertBorzoBaseUrl(operation: string): string {
  const raw = (config.borzo.baseUrl || "").trim();
  let parsed: URL | null = null;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = null;
  }
  const path = parsed ? parsed.pathname.replace(/\/+$/, "") : "";
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    /[\?#]/.test(raw) ||
    (path !== "" && !/^\/api\/business\/[\d.]+$/.test(path))
  ) {
    const echo = parsed && parsed.hostname ? ` "${parsed.protocol}//${parsed.hostname}"` : " (unusable)";
    const err: any = new Error(
      `Borzo ${operation} requires a usable absolute https:// BORZO_BASE_URL - got${echo}, refusing to send the auth token to a misconfigured base`
    );
    err.statusCode = 503;
    err.code = "DISPATCH_PROVIDER_MISCONFIGURED";
    throw err;
  }
  return `${parsed.origin}${path || BORZO_API_VERSION_PATH}`;
}

function borzoHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    // Trimmed: validate-what-you-send (Shadowfax parity). A pasted key with
    // trailing whitespace must not reach the wire verbatim as a 401.
    "X-DV-Auth-Token": (config.borzo.apiKey || "").trim(),
  };
}

/**
 * Borzo phone format: `91` + 10 digits (doc example "918880000001").
 * Returns null when no real national number can be derived — a missing contact
 * must BLOCK the booking, never be invented (audit finding 5: the old
 * last-resort literal was a fabricated phone sent on live requests).
 */
function borzoPhone(raw: string | undefined): string | null {
  // P1-F: ONE normaliser for every path (`dropContact.normalizePhone`) so the
  // value persisted on the order and the value sent to Borzo cannot drift.
  // Borzo documents `91` + 10-digit national form, which is exactly what
  // `phoneFormats.borzo` returns; the truncation hazards documented below stay
  // refused rather than coerced.
  const e164 = normalizePhone(raw);
  if (!e164) return null;
  const digits = e164.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits;
  return null;
}

/**
 * Failure codes that GENUINELY mean "this address is outside Borzo's coverage"
 * — the only codes allowed to produce `not_serviced` (DR3). Everything else
 * (unexpected_error, service_unavailable, requests_limit_exceeded,
 * insufficient_balance, insufficient_balance_for_buyout,
 * buyout_amount_limit_exceeded, insufficient_funds, card_payment_failed,
 * unapproved_contract, the *_auth_token / api_version / api_upgrade codes,
 * tax_retension_limit, impossible_delivery_fee_calculation, invalid_parameters,
 * order_is_duplicate, total_payment_amount_limit_exceeded, …) is a
 * provider/account-side fault: transient, so the walk retries the NEXT provider
 * and Borzo stays eligible.
 *
 * CLASS SEMANTICS ONLY: this table is read by classifyBorzoError (quote path
 * and every non-duplicate code). At create-order an `order_is_duplicate` is
 * ACCEPTANCE AMBIGUITY, not a walkable fault — the book-time guard in book()
 * turns it into a plain PROVIDER_BOOK_AMBIGUOUS error so the router can never
 * fail over into a second real courier.
 */
const BORZO_NOT_SERVICED_CODES = new Set([
  "route_not_found",
  "invalid_region",
  "different_regions",
  "coordinates_out_of_bounds",
  "address_not_found",
]);

/** Account/funding refusals that retrying the same wallet cannot resolve. */
export const BORZO_NON_RETRYABLE_ACCOUNT_CODES = new Set([
  "insufficient_balance",
  "insufficient_funds",
  "unapproved_contract",
]);

/** Borzo codes live in `errors:[code,…]` / `parameter_errors:{field: code|code[]}`. */
function collectBorzoCodes(codes: unknown, parameterCodes: unknown): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
      }
    } else if (typeof value === "string" && value.trim()) {
      out.push(value.trim());
    }
  };
  push(codes);
  if (parameterCodes && typeof parameterCodes === "object" && !Array.isArray(parameterCodes)) {
    for (const value of Object.values(parameterCodes)) push(value);
  }
  return out;
}

/** Borzo failure codes from a 400 / `is_successful:false` body. */
export function borzoErrorCodes(data: any): string[] {
  return collectBorzoCodes(data?.errors, data?.parameter_errors);
}

/**
 * `calculate-order` warnings. Borzo's contract: "You will receive these
 * warnings as error codes if you try to create an order with the same data you
 * calculated it with" — a non-empty list therefore predicts a book-time 400.
 */
export function borzoWarningCodes(data: any): string[] {
  return collectBorzoCodes(data?.warnings, data?.parameter_warnings);
}

interface WarningIssue {
  path: string;
  code: string;
}

/** Flattens parameter_warnings into `path -> code` leaves (arrays indexed). */
function flattenWarningIssues(value: any, path: string, out: WarningIssue[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === "string") {
    if (value.trim()) out.push({ path, code: value.trim() });
    return;
  }
  if (Array.isArray(value)) {
    // A list of strings is a CODE LIST for this path ([“required”]); a list of
    // objects is an indexed collection (points[0], points[1]).
    if (value.every((entry) => typeof entry === "string")) {
      for (const entry of value) flattenWarningIssues(entry, path, out);
      return;
    }
    value.forEach((entry, index) => {
      flattenWarningIssues(entry, `${path}[${index}]`, out);
    });
    return;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      flattenWarningIssues(child, path ? `${path}.${key}` : key, out);
    }
  }
}

/**
 * Quote-time warnings that must WITHHOLD the fare (empty = keep it).
 *
 * Live finding (Stage 4, proven against Borzo's test host): a quote has no
 * order yet, so the adapter deliberately omits contact phones. Borzo answers
 * `is_successful:true` WITH a fee and
 * `warnings:["invalid_parameters"]` +
 * `parameter_warnings:{points:[{contact_person:{phone:["required"]}},…]}`.
 * Treating that as a refusal threw away every real fare (503
 * NO_SERVICEABLE_PROVIDER). The single exception below is exactly that shape:
 * every warning is `points[n].contact_person.phone: required` and the only
 * top-level code is `invalid_parameters`. Any other warning or parameter still
 * withholds — book-time validation remains strict and unchanged.
 */
export function borzoQuoteWithheldCodes(data: any): string[] {
  const warnings: string[] =
    Array.isArray(data?.warnings)
      ? data.warnings
          .filter((w: unknown): w is string => typeof w === "string")
          .map((w: string) => w.trim())
          .filter((w: string) => w !== "")
      : typeof data?.warnings === "string" && data.warnings.trim()
        ? [data.warnings.trim()]
        : [];

  const issues: WarningIssue[] = [];
  flattenWarningIssues(data?.parameter_warnings, "", issues);

  if (warnings.length === 0 && issues.length === 0) return [];

  const phoneOnly =
    issues.length > 0 &&
    issues.every(
      (issue) =>
        /^points\[\d+\]\.contact_person\.phone$/.test(issue.path) &&
        issue.code === "required"
    ) &&
    warnings.length === 1 &&
    warnings[0] === "invalid_parameters";
  if (phoneOnly) return [];

  // Blocking: keep the raw codes (classification) AND the path labels (so the
  // server log and error name the actual parameter, not just the envelope).
  const codes = new Set<string>();
  for (const warning of warnings) codes.add(warning);
  for (const issue of issues) {
    codes.add(issue.code);
    codes.add(`${issue.path}:${issue.code}`);
  }
  return Array.from(codes);
}

/** Human-readable text carried by the parsed body (never the raw JSON blob). */
function borzoBodyMessage(data: any): string | undefined {
  const raw =
    data?.error_description ?? data?.status_description ?? data?.message ?? data?.error;
  return typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 200) : undefined;
}

/** Raw response text — the last resort, so a body is never silently dropped. */
function borzoRawText(rawBody?: string): string | undefined {
  const raw = (rawBody || "").trim();
  return raw ? raw.slice(0, 200) : undefined;
}

export interface BorzoErrorContext {
  /** Classify THESE codes instead of the body's (used for quote warnings). */
  codes?: string[];
  /** Raw response body, used only when nothing better explains the failure. */
  rawBody?: string;
}

/**
 * Borzo response → failure class, Borzo-specifically (DR3).
 *
 * EVERY documented Borzo error is HTTP 400 with `is_successful:false` +
 * `errors:[code,…]`, and a 200 body can also carry `is_successful:false`, so
 * the HTTP status alone cannot choose the class. Routing 400 through the
 * generic `classifyHttpStatus` classified an exhausted balance, an unapproved
 * contract or an outage as `not_serviced` — read to staff as "address not
 * covered" and permanently excluding our primary provider (audit D1/D2/D3,
 * finding 14). The CODE decides; 401/403/429/5xx/network stay transient.
 */
export function classifyBorzoError(
  provider: ProviderId,
  httpStatus: number,
  data: any,
  context: BorzoErrorContext = {}
): ProviderDispatchError {
  const bodyMessage = borzoBodyMessage(data);
  // Provider/account-side HTTP faults are unchanged (DR3): retry the next
  // provider, keep this one eligible.
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429 || httpStatus >= 500) {
    return classifyHttpStatus(provider, httpStatus, bodyMessage ?? borzoRawText(context.rawBody));
  }
  const codes = context.codes ?? borzoErrorCodes(data);
  // The raw body is echoed only when the code list cannot explain the failure;
  // with codes present the message stays `borzo HTTP 400 <code> (kind)`.
  const detail =
    bodyMessage ?? (codes.length === 0 ? borzoRawText(context.rawBody) : undefined);
  const kind: DispatchFailureKind = codes.some((code) => BORZO_NOT_SERVICED_CODES.has(code))
    ? "not_serviced"
    : // No usable code is NOT an address verdict: a body we cannot read is a
      // provider-side fault, so it stays retryable. `not_serviced` must never
      // again be the default for a 400 (that is exactly the old bug).
      "transient";
  const codeLabel = codes.length > 0 ? ` ${codes.join(", ")}` : "";
  const err = new ProviderDispatchError(
    provider,
    kind,
    `${provider} HTTP ${httpStatus}${codeLabel} (${kind})${detail ? `: ${detail}` : ""}`
  );
  if (codes.some((code) => BORZO_NON_RETRYABLE_ACCOUNT_CODES.has(code))) {
    (err as any).nonRetryableAccountFailure = true;
  }
  if (codes.includes("order_cannot_be_canceled")) {
    (err as any).statusCode = 409;
  }
  return err;
}

/** Borzo failure gate: HTTP error status OR a 200 body with `is_successful:false`. */
function assertBorzoResponse(res: ProviderHttpResponse): void {
  if (res.ok && res.data?.is_successful !== false) return;
  throw classifyBorzoError("borzo", res.status, res.data, { rawBody: res.text });
}

/**
 * Book-time acceptance ambiguity: the order MAY exist at Borzo. Deliberately a
 * PLAIN error (`PROVIDER_BOOK_AMBIGUOUS`, no `kind`), so dispatch.router.ts
 * cannot treat it as a walkable provider fault and book a second real courier.
 * The router releases the claim and surfaces it for reconciliation by
 * `client_order_id`. Delegates to the shared helper so every provider parks in
 * exactly the same shape (audit F08).
 */
function borzoBookAmbiguous(message: string, cause?: unknown, providerOrderId?: string): Error {
  return bookAmbiguous("borzo", message, cause, providerOrderId);
}

function buildPoints(
  ctx: DispatchQuoteContext,
  forBooking: boolean,
  cashDue: number | null
): any[] {
  const pickup = pickupContact(ctx.order);
  const drop = dropContact(ctx);
  const clientOrderId = ctx.orderId ? ctx.orderId.slice(0, 32) : undefined;
  // The pickup contact must be the REAL branch number — never the customer's
  // phone (audit finding 4). A missing contact must BLOCK a booking, but it
  // must not block a QUOTE: `buildOrderPayload` is shared with quote(), and
  // the /dispatch/quote context carries no order (hence no branchPhone), so
  // requiring a phone there broke live Borzo quoting. Quote OMITS the key;
  // book fails closed. The drop point legitimately falls back to the customer
  // — they are the person at the door — but it must still be a real number.
  const pickupPhone = borzoPhone(pickup.phone);
  if (!pickupPhone && forBooking) throw unparseable("borzo", "branch phone");
  const dropPhone = borzoPhone(drop.phone) ?? borzoPhone(ctx.customerPhone);
  if (!dropPhone && forBooking) throw unparseable("borzo", "contact phone");
  return [
    {
      address: (pickupAddressBlock(ctx.order) || "Burgonomics Branch").slice(0, 350),
      // `phone` is present only when a real number exists — an omitted key is
      // honest; a substituted or invented number is not.
      contact_person: {
        name: (pickup.name || undefined)?.slice(0, 350),
        ...(pickupPhone ? { phone: pickupPhone } : {}),
      },
      client_order_id: clientOrderId,
      latitude: String(ctx.pickup.lat),
      longitude: String(ctx.pickup.lng),
    },
    {
      address: (dropAddressBlock(ctx.order).line || "Customer Delivery Address").slice(0, 350),
      contact_person: {
        name: (drop.name || undefined)?.slice(0, 350),
        ...(dropPhone ? { phone: dropPhone } : {}),
      },
      client_order_id: clientOrderId,
      latitude: String(ctx.drop.lat),
      longitude: String(ctx.drop.lng),
      // Borzo COD lives on the CUSTOMER DROP POINT (docs: "Cash on delivery
      // (COD) service" uses `is_cod_cash_voucher_required` + `taking_amount`,
      // both belonging to delivery points). Omitted on a prepaid drop.
      ...(cashDue !== null && cashDue > 0
        ? {
            taking_amount: borzoMoneyString(cashDue),
            is_cod_cash_voucher_required: true,
          }
        : {}),
    },
  ];
}

function buildOrderPayload(ctx: DispatchQuoteContext, forBooking: boolean): Record<string, any> {
  // For a server-owned COD booking the rider MUST be told to collect the exact
  // `cashDuePaise`. Borzo puts COD on the customer drop point, not at the top
  // level; a quote carries no order and stays non-COD.
  const cashDue = forBooking && isServerCashOrder(ctx.order) ? courierCashDuePaise(ctx.order) : null;
  return {
    // standard = bike-class work (D5: bike-for-all until catering volume).
    type: "standard",
    matter: "Food order delivery",
    vehicle_type_id: 8, // Motorbike — types 1/2/3/5 forbidden for new orders
    total_weight_kg: deriveBorzoTotalWeightKg(ctx.order),
    points: buildPoints(ctx, forBooking, cashDue),
  };
}

/** Exposed for contract tests; the book path must use exactly this builder. */
export function buildBorzoBookingPayload(ctx: DispatchQuoteContext): Record<string, any> {
  assertCourierCodProviderReady(ctx.order, "borzo");
  return buildOrderPayload(ctx, true);
}

function normalizeBorzoOrderIdValue(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value).trim();
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, "") : s;
}

/**
 * Pull order details from Borzo Business API 1.8 (`GET /api/business/1.8/orders?order_id=...`)
 * for scheduled status reconciliation (`borzo.reconcile.ts`). Read-only against
 * the provider; returns `null` when the order is absent from `orders[]`.
 */
export async function getBorzoOrderStatus(providerOrderId: string): Promise<any | null> {
  assertBorzoCredentials("status");
  const borzoBase = assertBorzoBaseUrl("status");
  const trimmedId = String(providerOrderId ?? "").trim();
  if (!trimmedId) {
    throw unparseable("borzo", "order id");
  }
  const url = `${borzoBase}/orders?order_id=${encodeURIComponent(trimmedId)}`;
  const res = await fetchProviderJson("borzo", url, {
    method: "GET",
    headers: borzoHeaders(),
  });
  assertBorzoResponse(res);

  const expectedId = normalizeBorzoOrderIdValue(trimmedId);
  if (Array.isArray(res.data?.orders)) {
    const orders = res.data.orders;
    if (orders.length === 0) return null;
    const matched = orders.find(
      (entry: any) => normalizeBorzoOrderIdValue(entry?.order_id) === expectedId
    );
    if (matched) return matched;
    if (orders.length === 1 && orders[0] && orders[0].order_id == null) {
      return orders[0];
    }
    return null;
  }
  if (res.data?.order && typeof res.data.order === "object") {
    return res.data.order;
  }
  return null;
}

function unconfirmedBorzoCancel(detail: string): Error {
  const err: any = new Error(`Borzo cancel was not confirmed: ${detail}`);
  err.code = "PROVIDER_CANCEL_UNCONFIRMED";
  return err;
}

/**
 * Cancel a remote booking before releasing its local binding
 * (`POST /api/business/1.8/cancel-order`).
 *
 * Documented contract (borzo-business-api.md):
 *   - Line 4615 / 5025: `POST .../api/business/1.8/cancel-order` with JSON
 *     `{"order_id":1250032}` (`order_id` integer, required, line 4631-4634) and
 *     header `X-DV-Auth-Token`.
 *   - Lines 5030-5038: success is HTTP 200 `{ is_successful: true, order: {
 *     status: "canceled", ... } }` — Borzo's spelling is `canceled` (line 6604).
 *   - Cancellable only in `new`/`available`/`active`/`delayed`; "If a courier
 *     has visited any addresses, the order cannot be canceled" (line 4626),
 *     refused with code `order_cannot_be_canceled` (line 7664).
 *
 * Policy (mirrors `cancelShadowfaxOrder`):
 *   - A generic `order_cannot_be_canceled` is NEVER treated as cancelled — a
 *     courier who already visited a point cannot be called off by this API, so
 *     throwing keeps the local binding intact and the rider visible.
 *   - Already-cancelled is idempotent OK ONLY on explicit evidence: returned
 *     order status `canceled` or an explicit `already canceled/cancelled`
 *     message from Borzo.
 *   - Every other non-success, ambiguous 2xx envelope, or non-`canceled` order
 *     status throws so the caller never releases local state on a guess.
 */
export async function cancelBorzoOrder(providerOrderId: string): Promise<void> {
  assertBorzoCredentials("cancel");
  const borzoBase = assertBorzoBaseUrl("cancel");
  const trimmedId = String(providerOrderId ?? "").trim();
  if (!/^\d+$/.test(trimmedId)) {
    const err: any = new Error("Borzo cancellation requires a numeric provider order id");
    err.statusCode = 422;
    err.code = "DISPATCH_PROVIDER_ORDER_ID_INVALID";
    throw err;
  }
  const numericId = Number(trimmedId);
  const res = await fetchProviderJson("borzo", `${borzoBase}/cancel-order`, {
    method: "POST",
    headers: borzoHeaders(),
    body: JSON.stringify({ order_id: Number.isSafeInteger(numericId) ? numericId : trimmedId }),
  });

  const data: any = res.data;
  const orderStatusRaw =
    typeof data?.order?.status === "string"
      ? data.order.status
      : typeof data?.status === "string"
        ? data.status
        : "";
  const orderStatus = orderStatusRaw.trim().toLowerCase();
  const messageText = [
    borzoBodyMessage(data),
    typeof data?.error_description === "string" ? data.error_description : "",
    typeof data?.status_description === "string" ? data.status_description : "",
    typeof data?.message === "string" ? data.message : "",
    res.text,
  ]
    .filter(Boolean)
    .join(" ");
  const alreadyCancelled =
    orderStatus === "canceled" || /\balready\s+cancell?ed\b/i.test(messageText);

  if (res.ok && data?.is_successful === true) {
    if (orderStatus === "" || orderStatus === "canceled") return;
    throw unconfirmedBorzoCancel(`response order status is "${orderStatusRaw}"`);
  }
  // An explicit `status: "canceled"` on the returned order or an explicit
  // "already canceled/cancelled" error message proves the booking is stopped.
  if (alreadyCancelled) return;

  if (!res.ok || data?.is_successful === false) {
    throw classifyBorzoError("borzo", res.status, data, { rawBody: res.text });
  }
  throw unconfirmedBorzoCancel(
    res.textReadError ? "unreadable response body" : "missing is_successful confirmation"
  );
}

export const borzoAdapter: ProviderAdapter = {
  provider: "borzo",

  isEligible(): boolean {
    if (!config.borzo.enabled) return false;
    // Mock mode mints a local [TEST] rider and receives no vendor callbacks.
    if (config.mock.borzoDispatch) return true;
    // Trimmed: a whitespace-only env value is not a key (it would pass a
    // truthiness check, then fail on the wire as an opaque 401).
    if (!(config.borzo.apiKey || "").trim()) return false;
    // F2 runtime half: in a declared-production process a keyed Borzo with no
    // callback secret can book a real rider whose status callbacks the (empty
    // secret) verifier must deny — an order that can never be tracked or
    // closed. Boot already fails closed (assertWebhookSecrets); this also
    // covers a runtime flag/key mutation after a clean boot. Scoped to
    // production so dev/test fan-outs that intentionally key a fake token
    // without a callback secret keep working.
    if (isDeclaredProduction() && !(config.borzo.webhookSecret || "").trim()) return false;
    return true;
  },

  async quote(ctx: DispatchQuoteContext): Promise<ProviderQuoteOk> {
    const { calculateHaversineDistanceKm, estimatePickupMinutes } = await import(
      "../../../core/geo"
    );
    const fallbackKm = calculateHaversineDistanceKm(
      ctx.pickup.lat,
      ctx.pickup.lng,
      ctx.drop.lat,
      ctx.drop.lng
    );

    if (config.mock.borzoDispatch) {
      assertLiveDispatchContext("borzo quote");
      const distanceKm = fallbackKm;
      return {
        provider: "borzo",
        outcome: "ok",
        fare: mockRateFare("borzo", distanceKm),
        distanceKm,
        pickupEtaMinutes: 8,
        quoteId: `QTE-BORZO-${Math.floor(10000 + Math.random() * 90000)}`,
        expiresAt: Date.now() + QUOTE_TTL_MS,
        source: "borzo_mock_rate_card",
      };
    }

    assertBorzoCredentials("quote");
    const borzoBase = assertBorzoBaseUrl("quote");

    const res = await fetchProviderJson("borzo", `${borzoBase}/calculate-order`, {
      method: "POST",
      headers: borzoHeaders(),
      body: JSON.stringify(buildOrderPayload(ctx, false)),
    });
    assertBorzoResponse(res);

    // Quote-time warnings (D2): Borzo returns these same codes as errors if the
    // identical data is booked, so a non-empty list predicts a book-time 400 —
    // withhold the fare instead of presenting one we know will be rejected.
    // ONE exception (live finding, Stage 4): a quote carries no order and
    // therefore no contact phones, and Borzo flags exactly those as "required"
    // while STILL returning a fare. borzoQuoteWithheldCodes keeps that fare and
    // withholds every other warning/parameter.
    const withheldCodes = borzoQuoteWithheldCodes(res.data);
    if (withheldCodes.length > 0) {
      // Structured, server-side only: the customer-facing 503 must stay safe,
      // but ops needs the provider's actual reason (Stage 4 hid it).
      console.warn(
        "[Dispatch] borzo quote withheld",
        JSON.stringify({
          event: "dispatch.provider.quote_withheld",
          provider: "borzo",
          httpStatus: res.status,
          codes: withheldCodes,
          warnings: res.data?.warnings ?? null,
          parameterWarnings: res.data?.parameter_warnings ?? null,
        })
      );
      throw classifyBorzoError("borzo", res.status, res.data, { codes: withheldCodes });
    }

    const fare = pickFiniteNumber(
      res.data?.order?.payment_amount,
      res.data?.order_price,
      res.data?.calculation?.order_price,
      res.data?.price,
      res.data?.total_price
    );
    if (fare === null) throw unparseable("borzo", "calculate-order fare");

    // calculate-order returns no distance/ETA — haversine fallback for distance.
    const distanceKm =
      pickFiniteNumber(res.data?.distance_km, res.data?.calculation?.distance_km) ?? fallbackKm;

    // The ETA is provider data only when Borzo actually sent one. The previous
    // bare `?? 8` was a fixed number presented as the provider's own ETA on a
    // customer-visible quote; same class as the Shadowfax `?? 9` (GAP 4).
    const providerEta = pickFiniteNumber(res.data?.pickup_eta_minutes, res.data?.eta);

    return {
      provider: "borzo",
      outcome: "ok",
      fare,
      distanceKm,
      pickupEtaMinutes: providerEta ?? estimatePickupMinutes(),
      // TRUE => that number is ours, not Borzo's; the router surfaces it.
      etaEstimated: providerEta === null,
      quoteId: String(res.data?.quote_id || res.data?.calculation_id || `QTE-BORZO-${Date.now()}`),
      expiresAt: Date.now() + QUOTE_TTL_MS,
      source: "borzo_api_live",
    };
  },

  async book(ctx: DispatchBookContext): Promise<ProviderBookResult> {
    // Snapshot AND live branch approval: a checkout-time flag revoked later
    // must stop a new booking, while an existing booking is replayed earlier.
    await assertCourierCodBookingAllowed(ctx.order, "borzo");
    if (config.mock.borzoDispatch) {
      assertLiveDispatchContext("borzo book");
      const providerOrderId = `BRZ-ORD-${Math.floor(100000 + Math.random() * 900000)}`;
      const rider = mockRider("borzo", ctx.orderId);
      return {
        kind: "booked",
        provider: "borzo",
        providerOrderId,
        riderName: rider.name,
        riderPhone: rider.phone,
        riderVehicleNumber: rider.vehicle,
        trackingUrl: `https://borzo.in/track/${providerOrderId}`,
        source: "mock",
        geoSource: "live_gps",
      };
    }
    // Credential/base fail-closed BEFORE the wire try (F08 R4 posture): a
    // LOCAL config fault keeps its exact plain-Error classification and
    // zero-fetch guarantee instead of parking as book ambiguity or walking
    // as a transient 401.
    assertBorzoCredentials("book");
    const borzoBase = assertBorzoBaseUrl("book");
    // (F08 R4) Payload/contact/header construction happens OUTSIDE the wire
    // try: a typed LOCAL gate there keeps its exact classification AND its
    // zero-fetch guarantee, and can never be confused with a wire outcome.
    const headers = borzoHeaders();
    const payload = buildBorzoBookingPayload(ctx);
    let body: string;
    try {
      body = JSON.stringify(payload);
    } catch (err) {
      throw unparseable("borzo", "create-order payload");
    }
    let res: ProviderHttpResponse;
    try {
      res = await fetchProviderJson("borzo", `${borzoBase}/create-order`, {
        method: "POST",
        // (F08 proof) never auto-follow a redirect on a CREATE: a followed POST
        // could be delivered, answered 307/308, then fail DNS at the redirect
        // target — which must be UNCERTAINTY, not a walkable pre-send DNS proof.
        redirect: "error",
        headers,
        body,
      });
    } catch (err: any) {
      // ANY throw from the wire is not local evidence. fetchProviderJson wraps
      // every wire throw (cause + thrownFromWire), so even a typed error raised
      // inside fetch falls through to the ambiguity default below.
      //   - PROVEN pre-send transport failure (DNS / connection refused): no
      //     bytes could have reached Borzo, so the walk may safely fail over.
      //   - anything else (timeout, abort, connection reset, unknown "fetch
      //     failed"): uncertainty -> park for reconciliation, never rebook.
      if (!isProvenPreSendFailure(err)) {
        throw borzoBookAmbiguous(
          "Borzo create-order failed without a usable response: the request may already have created an order - do not book another courier; reconcile by client_order_id before any rebook",
          err
        );
      }
      throw err;
    }

    // (F08 R1) Parse order-scoped id evidence BEFORE the uncertainty branch so a
    // 5xx that still names an order can retain that evidence in the parked
    // error. It stays DIAGNOSTIC: never bound as a booking (no dispatchOrderId /
    // deliveryStatus / provider alias is written from it).
    const order = res.data?.order || {};
    // Only the documented order-scoped fields may become a binding. The loose
    // `res.data.id` is deliberately excluded: on a failure/echo body it can be
    // a request id, and binding it would mark the order dispatched against an
    // id no callback will ever name. No id => the accepted-with-no-id guard
    // below parks for reconciliation instead.
    const rawProviderOrderId = order.order_id ?? res.data?.order_id ?? null;
    const providerOrderId =
      typeof rawProviderOrderId === "string" && rawProviderOrderId.trim() !== ""
        ? rawProviderOrderId
        : typeof rawProviderOrderId === "number" && Number.isFinite(rawProviderOrderId)
          ? String(rawProviderOrderId)
          : null;
    // Order-scoped id evidence ONLY (never the loose `res.data.id`, which can be
    // a request/echo id on a failure body). This is what makes a failed
    // create-order ambiguous rather than retryable.
    const rawNamedOrderId = order.order_id ?? res.data?.order_id ?? null;
    const namedOrderId =
      typeof rawNamedOrderId === "string" && rawNamedOrderId.trim() !== ""
        ? rawNamedOrderId
        : typeof rawNamedOrderId === "number" && Number.isFinite(rawNamedOrderId)
          ? String(rawNamedOrderId)
          : null;

    // (F08) A 5xx or an unreadable body is NOT a rejection: the wire accepted
    // the request and Borzo may hold the order. Checked BEFORE every existing
    // duplicate/named-id/accepted-no-id guard, which keep their exact order.
    if (createOrderResponseUncertain(res)) {
      throw borzoBookAmbiguous(
        `Borzo create-order returned HTTP ${res.status}${
          res.textReadError ? " with an unreadable body" : ""
          }: the order may already exist - do not book another courier; reconcile by client_order_id before any rebook`,
        res.textReadError ? res.textReadErrorMessage : undefined,
        namedOrderId ?? undefined
      );
    }

    const accepted = res.ok && res.data?.is_successful !== false;
    // DUPLICATE-ORDER AMBIGUITY (book-time only). A duplicate signal is
    // provider evidence that an order for OUR client_order_id may already
    // exist (an earlier accepted create-order, e.g. one whose response timed
    // out client-side). It can never be a walkable transient fault: the DR6
    // ranked walk would then book a SECOND real courier while Borzo may still
    // dispatch the first. Checked BEFORE assertBorzoResponse so BOTH delivery
    // shapes are covered — a 400 body, a 200 `is_successful:false` body, and a
    // warnings-carried duplicate — and shape-independently of res.status.
    // The check is on the duplicate CODE, not on a missing id: an id-carrying
    // duplicate is the STRONGEST evidence the order exists, so it must make
    // this guard stricter, never bypass it (same plain-error contract: release
    // claim, no failover, reconcile by client_order_id). The classification
    // table stays intact for the quote path and every other code/shape.
    const duplicateCode =
      borzoErrorCodes(res.data).includes("order_is_duplicate") ||
      borzoWarningCodes(res.data).includes("order_is_duplicate");
    if (duplicateCode && !accepted) {
      throw borzoBookAmbiguous(
        "Borzo create-order was refused as order_is_duplicate: Borzo may already hold an order for this client_order_id - do not book another courier; reconcile by client_order_id before any rebook",
        undefined,
        namedOrderId ?? undefined
      );
    }
    // A NON-SUCCESS create-order that still names an order is the same
    // ambiguity without the duplicate label: Borzo created something (that id
    // is real) but the response is not a success we can bind. Failing over
    // here would book a second courier for an order that may already exist.
    if (!accepted && namedOrderId !== null) {
      throw borzoBookAmbiguous(
        `Borzo create-order did not succeed but named order ${namedOrderId}: the order may already exist - do not book another courier; reconcile by client_order_id before any rebook`
      );
    }
    // A duplicate-ECHO response that IS a success and names the EXISTING order
    // id skips the guard and binds truthfully below: the dedupe question was
    // answered by Borzo itself.
    assertBorzoResponse(res);

    if (providerOrderId === null) {
      // The provider ACCEPTED the request (2xx and is_successful !== false) but
      // returned no usable order id. The order may exist on their side, so this
      // must NOT be treated as a retryable provider fault: failing over would
      // book a SECOND real rider. Surface it loudly for reconciliation instead.
      throw borzoBookAmbiguous(
        "Borzo create-order returned no order id (response shape differs from spec) - do not retry blindly; reconcile by client_order_id"
      );
    }

    // Tracking link arrives on the destination point (drop point is last).
    // Only a trimmed absolute https URL binds (see sanitizeTrackingUrl).
    const points = Array.isArray(order.points) ? order.points : [];
    const trackingUrl =
      [...points]
        .reverse()
        .map((p: any) => sanitizeTrackingUrl(p?.tracking_url))
        .find((u: string) => u !== "") ||
      sanitizeTrackingUrl(res.data?.tracking_url);

    const courier = order.courier || res.data?.courier || order.performer || res.data?.performer || {};
    // Real identity only. Borzo's create-order response commonly carries no
    // courier (the contract exposes it via `order.courier` or GET /courier), and
    // a fabricated placeholder name here is promoted to a customer-visible
    // `status: "rider_assigned"` at dispatch.router.ts — an empty name keeps the
    // dispatch `pending` until real identity lands via the callback.
    const riderName =
      [courier.surname, courier.name].filter(Boolean).join(" ") ||
      res.data?.courier_name ||
      "";

    return {
      kind: "booked",
      provider: "borzo",
      providerOrderId: String(providerOrderId),
      riderName,
      riderPhone: courier.phone || res.data?.courier_phone || "",
      riderVehicleNumber: courier.vehicle_number || res.data?.courier_vehicle || "",
      trackingUrl,
      source: "borzo_api_live",
      geoSource: "live_gps",
    };
  },
};
