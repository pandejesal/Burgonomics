import { db } from "../../core/firebase";
import { findDeliveryFeeQuoteForOrder, bindDeliveryQuote, deliveryQuoteFreeDeliveryThresholdPaise } from "../payments/deliveryQuotes";
import { allocatePetpoojaTax, sumPetpoojaItemTax } from "./taxAmounts";
import {
  petpoojaFinancials,
  resolveFoodGstTaxRows,
  foodGstRowWeights,
  PETPOOJA_FOOD_GST_RATE_PCT,
} from "./financials";
import { BlockedConfigurationError, isBlockedConfigurationError } from "./blockedConfiguration";

export { BlockedConfigurationError, isBlockedConfigurationError };
import { config, assertLivePetpoojaContext } from "../../config/env";
import { captureErrorSnapshot, serviceError } from "../../core/errors";
import {
  hasCapturedPayment,
  hasServerCashChannel,
  hasServerPaymentChannel,
  requiresServerCaptureForKitchen,
} from "../orders/paymentGate";
import { getPetpoojaConfig, assertPetpoojaEnabled } from "./client";
import { calculateOrderPricing, applyCatalogBasePrice, validateOptionSelections } from "../payments/pricing.engine";
import { resolveKotCustomerPhone } from "../../core/dropContact";
import { loadBranchSecrets } from "../branches/branchSecrets";
import {
  classifyPetpoojaPushClaim,
  petpoojaRetryScheduledAtMs,
} from "./retryBackoff";
import { FieldValue } from "firebase-admin/firestore";
import { assertOrderBranchAccess, type StaffCaller } from "../../core/middleware";
import { COMPLETED_STATUS_CODES } from "../orders/orderStatus";
import {
  isCashOrPayAtStoreOrder,
  isPaidCounterUpiWalkIn,
  posSyncQueueFields,
} from "../payments/posSyncQueue";
import { effectiveStockValue } from "../products/stockFields";
import {
  orderPricingFieldsOf,
  refreshedOnlineDraftReceipt,
} from "../payments/orderPricingFields";

export { isCashOrPayAtStoreOrder };

function getCallbackUrl(): string {
  return (
    (config.petpooja as { callbackUrl?: string }).callbackUrl ||
    `https://asia-south1-${config.firebase.projectId}.cloudfunctions.net/api/petpooja/webhook`
  );
}

/**
 * Normalizes a customer contact to what the Petpooja Save Order API accepts
 * (10-digit Indian mobile, or an E.164 `+<country><number>`).
 * NEVER invents a number: unknown shapes and obvious dummies collapse to ""
 * so the push fails visibly (snapshot below) instead of dispatching a rider
 * to a fabricated contact. Valid inputs pass through unchanged — the
 * normalization is idempotent.
 */
const DUMMY_PHONES = new Set(["1234567890", "9876543210", "0000000000", "1111111111"]);

/**
 * Codes a cash/walk-in order can carry BEFORE a staff member accepts it - the
 * same pre-acceptance family `customerCancel`/`expireUnpaidOrders` use. Matching
 * only the literal PLACED let a legacy PENDING/ORDER_PLACED cash order be
 * accepted with no KOT queued and no retry row.
 */
const PRE_ACCEPTANCE_STATUS_CODES = new Set<string>(["PLACED", "ORDER_PLACED", "PENDING"]);

/** Petpooja's save_order payload prices are strings with 2 decimals. */
const money = (n: number): string => (Number.isFinite(n) ? Number(n).toFixed(2) : "0.00");

/** Paise-exact rounding for percentages/snapshot arithmetic. */
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Printed-field hygiene for the KOT (#19): free-text that lands on a kitchen
 * ticket / in a log line must never carry CR/LF/control characters (line
 * injection into ticket or log parsing) and is capped to a sane ticket width.
 * This changes no vendor structural contract — same keys, same types.
 */
const PRINTED_NAME_MAX = 120;
const PRINTED_GROUP_MAX = 80;
const PRINTED_TEXT_MAX = 500;
// Order-level instructions keep their existing PRINTED_TEXT_MAX budget; the
// appended per-item note block gets its own budget so total `description`
// stays bounded without ever truncating order-level notes to make room.
const PRINTED_ORDER_DESCRIPTION_MAX = 1000;
const PRINTED_ITEM_NOTES_BLOCK_MAX = 480;
const PRINTED_ITEM_NOTE_NAME_MAX = 60;
const PRINTED_ITEM_NOTE_TEXT_MAX = 180;
const PRINTED_TABLE_MAX = 32;
const PRINTED_ADDRESS_MAX = 500;
const PRINTED_CONTACT_MAX = 254;

function sanitizePrintedText(raw: unknown, maxLen: number): string {
  const text =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" || typeof raw === "boolean"
        ? String(raw)
        : "";
  // C0/C1 controls plus bidi/format controls (LRM/RLM, embeddings/overrides,
  // isolates, word joiner, BOM) can spoof ticket/log rendering. ZWJ (U+200D)
  // and ZWNJ (U+200C) are deliberately PRESERVED: Indic conjuncts and emoji
  // sequences need them to print correctly.
  const collapsed = text
    .replace(
      /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069\u2060\uFEFF]/g,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
  // Code-point safe cap: `slice` on UTF-16 units can split a surrogate pair.
  return [...collapsed].slice(0, maxLen).join("").trimEnd();
}

/** First candidate that prints non-empty (whitespace-only counts as empty). */
function pickPrintedText(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    const text = sanitizePrintedText(candidate, Number.POSITIVE_INFINITY);
    if (text !== "") return text;
  }
  return "";
}

/**
 * Join DISTINCT non-empty instruction texts (order-level fulfillment
 * instructions plus the cooking/allergy `notes` and legacy
 * `specialInstructions`). Picking only the first silently dropped the
 * allergy/cooking note whenever fulfillmentInstructions was also present.
 */
function joinPrintedInstructions(...candidates: unknown[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const candidate of candidates) {
    const text = sanitizePrintedText(candidate, PRINTED_TEXT_MAX);
    if (text === "") continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(text);
  }
  return sanitizePrintedText(parts.join("; "), PRINTED_TEXT_MAX);
}

/**
 * Append a compact `<qty>x <itemName>: <note>` summary of line-level
 * instructions to the order-level KOT `description`. Petpooja's OrderItem
 * contract has no `description` field (only Order.details.description prints
 * special instructions on the KOT), so line-only notes from legacy/API/direct
 * orders must ride here too. Order-level instructions come FIRST and are
 * never truncated to make room: only the appended item-note block is capped
 * and truncated to fit the remaining budget. Returns `orderLevelText`
 * byte-identically when no line contributes a non-duplicate note.
 */
function appendItemNotesToOrderDescription(
  orderLevelText: string,
  lines: ReadonlyArray<{ name: string; quantity: string; note: string }>
): string {
  const orderLevelLower = orderLevelText.toLowerCase();
  const orderSegments = new Set(
    orderLevelLower === "" ? [] : orderLevelLower.split("; ").map((s) => s.trim())
  );
  const entries: Array<{ prefix: string; text: string }> = [];
  for (const line of lines) {
    const note = sanitizePrintedText(line.note, PRINTED_TEXT_MAX);
    if (note === "") continue;
    const remainingSegments = note
      .split("; ")
      .map((part) => part.trim())
      .filter((part) => {
        if (part === "") return false;
        const key = part.toLowerCase();
        return (
          !orderSegments.has(key) &&
          !(orderLevelLower !== "" && orderLevelLower.includes(key))
        );
      });
    if (remainingSegments.length === 0) continue;
    const name = sanitizePrintedText(line.name, PRINTED_ITEM_NOTE_NAME_MAX) || "Item";
    const qty = sanitizePrintedText(line.quantity, PRINTED_GROUP_MAX) || "1";
    const cleanNote = sanitizePrintedText(
      remainingSegments.join("; "),
      PRINTED_ITEM_NOTE_TEXT_MAX
    );
    if (cleanNote === "") continue;
    const prefix = `${qty}x ${name}: `;
    entries.push({ prefix, text: `${prefix}${cleanNote}` });
  }
  if (entries.length === 0) return orderLevelText;

  const separator = orderLevelText !== "" ? "; " : "";
  const remainingTotalBudget =
    PRINTED_ORDER_DESCRIPTION_MAX -
    [...orderLevelText].length -
    [...separator].length;
  const blockBudget = Math.min(PRINTED_ITEM_NOTES_BLOCK_MAX, remainingTotalBudget);
  if (blockBudget <= 0) return orderLevelText;

  const kept: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const entryLen = [...entry.text].length;
    const cost = entryLen + (kept.length > 0 ? 2 : 0);
    if (used + cost <= blockBudget) {
      kept.push(entry.text);
      used += cost;
      continue;
    }
    // Truncate ONLY the trailing item note to fill the remaining budget.
    const avail = blockBudget - used - (kept.length > 0 ? 2 : 0);
    const prefixLen = [...entry.prefix].length;
    if (avail > prefixLen) {
      const partialNote = [...entry.text.slice(entry.prefix.length)]
        .slice(0, avail - prefixLen)
        .join("")
        .trimEnd();
      if (partialNote !== "") kept.push(entry.prefix + partialNote);
    }
    break;
  }
  if (kept.length === 0) return orderLevelText;
  return orderLevelText + separator + kept.join("; ");
}

/**
 * Compose the delivery address the rider reads. A stored `full` wins verbatim
 * (sanitized); otherwise the components the apps actually write
 * (line1/line2/landmark/city/state/pincode — no `full` on real orders) are
 * joined in address order so flat/landmark/city/PIN are never dropped. Legacy
 * `street` shapes fall through last. Never invents a component.
 */
function composeCustomerAddress(addr: any): string {
  if (!addr || typeof addr !== "object") return "";
  const full = sanitizePrintedText(addr.full, PRINTED_ADDRESS_MAX);
  if (full !== "") return full;
  const pin = addr.pincode ?? addr.pin ?? addr.postalCode ?? addr.postcode ?? addr.zip;
  const parts = [addr.line1, addr.flat ?? addr.apartment, addr.line2, addr.landmark, addr.city, addr.state, pin]
    .map((part) => sanitizePrintedText(part, PRINTED_ADDRESS_MAX))
    .filter((part) => part !== "");
  if (parts.length > 0) return sanitizePrintedText(parts.join(", "), PRINTED_ADDRESS_MAX);
  return sanitizePrintedText(addr.street ?? addr.line ?? addr.address, PRINTED_ADDRESS_MAX);
}

/**
 * A payload that cannot be built truthfully (R4b): a line/add-on/variation has
 * no VERIFIED POS id, so relaying would hand the POS a fabricated or empty id
 * and land the food on the wrong item. The order is parked for an operator —
 * there is nothing a blind retry could fix.
 */
export interface PetpoojaStructuralGap {
  field: string;
  reason: string;
}

export class PetpoojaStructuralError extends Error {
  readonly code = "PETPOOJA_STRUCTURAL_BLOCK";
  readonly gaps: PetpoojaStructuralGap[];

  constructor(gaps: PetpoojaStructuralGap[]) {
    // Every free-text interpolation in a gap (item/selection/add-on names,
    // product ids) is client/catalog-controlled: sanitize centrally here so
    // no CR/LF/control/bidi character can ever land in a ticket, log line or
    // error snapshot via a gap message, whichever call site built it.
    const cleanGaps = gaps.map((g) => ({
      field: sanitizePrintedText(g.field, PRINTED_NAME_MAX),
      reason: sanitizePrintedText(g.reason, PRINTED_TEXT_MAX),
    }));
    super(
      // "BLOCKED_CONFIGURATION" is the operator-facing class name the vendor
      // tooling and both test families grep for; it is not a generic failure.
      `BLOCKED_CONFIGURATION: KOT blocked: ${cleanGaps.length} unverified POS mapping${
        cleanGaps.length === 1 ? "" : "s"
      }. ${cleanGaps.map((g) => `${g.field}: ${g.reason}`).join("; ")}`
    );
    this.name = "PetpoojaStructuralError";
    this.gaps = cleanGaps;
  }
}

/**
 * A KOT whose own data is known-broken before it is sent: a total that does
 * not reconcile to the customer grandTotal, a resolved total of 0, or a
 * delivery order with no customer phone. Same park class as unverified POS
 * mappings (`blocked_configuration`) because a retry cannot fix any of them —
 * an operator has to. Extends the structural error so the existing catch
 * classifies it without a second code path.
 */
export class PetpoojaKotBlockedError extends PetpoojaStructuralError {
  /** Preserved for direct (non-push) callers that map this refusal to HTTP. */
  readonly statusCode?: number;

  constructor(field: string, reason: string, statusCode?: number) {
    super([{ field, reason }]);
    const cleanField = sanitizePrintedText(field, PRINTED_NAME_MAX);
    const cleanReason = sanitizePrintedText(reason, PRINTED_TEXT_MAX);
    this.message = `BLOCKED_CONFIGURATION: KOT blocked: ${cleanField}: ${cleanReason}`;
    this.name = "PetpoojaKotBlockedError";
    if (statusCode !== undefined) this.statusCode = statusCode;
  }
}

/**
 * The push-claim transaction failed BEFORE anything was sent or written:
 * no lease, no POST, no consumption. This used to be a silent `return
 * false`, which callers then logged as "the retry worker owns it" — a lie
 * for an order that was never queued (no `petpoojaStatus` for the worker's
 * `pending_retry` scan to find). Throwing this typed, retryable error
 * (503, `PETPOOJA_CLAIM_UNAVAILABLE`) makes the outcome honest at every
 * caller, and `queuedForRetry` records whether the best-effort durable
 * queue write (`queueOrderForPetpoojaRetry`, attempted before the throw)
 * actually stamped `pending_retry`.
 */
export class PetpoojaClaimUnavailableError extends Error {
  readonly code = "PETPOOJA_CLAIM_UNAVAILABLE";
  readonly statusCode = 503;
  readonly queuedForRetry: boolean;
  readonly cause: unknown;

  constructor(orderId: string, cause: unknown, queuedForRetry: boolean) {
    super(
      `Petpooja KOT push claim unavailable for order ${orderId} — claim transaction failed (${
        (cause as any)?.message || cause
      }); nothing was sent${
        queuedForRetry
          ? "; order durably queued pending_retry for the retry worker"
          : "; order was NOT queued by this attempt"
      }`
    );
    this.name = "PetpoojaClaimUnavailableError";
    this.cause = cause;
    this.queuedForRetry = queuedForRetry;
  }
}

/** First non-empty explicit POS id from the given candidates (never a local id). */
function firstPosId(candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const value = String(candidate).trim();
    if (value !== "") return value;
  }
  return "";
}

/**
 * Per-line / per-order tax rows for the KOT.
 *
 * Petpooja needs tax ids that exist on the OUTLET. The old payload sent
 * `id: "cgst"` / `"sgst"` — labels that name no tax row — and omitted
 * `item_tax` from the lines entirely, so every line arrived untaxed while the
 * order still declared a tax total.
 *
 * A branch declares its own rows as `petpoojaTaxes: [{id, name, rate}]` (what
 * the menu sync writes when it captures the outlet's `taxes[]`). There is NO
 * universal default: an outlet's row ids are outlet-specific, so a branch that
 * has not captured them is BLOCKED (see the positive-GST guard) instead of
 * being sent a guessed id that names no row on that outlet.
 */
function outletTaxes(branch: any): Array<{ id: string; name: string; rate: number }> {
  const declared = branch?.petpoojaTaxes;
  if (Array.isArray(declared) && declared.length > 0) {
    return declared
      .filter((t: any) => t && t.id)
      .map((t: any) => ({
        id: String(t.id),
        name: String(t.name || ""),
        rate: Number(t.rate) || 0,
      }));
  }
  return [];
}

export function normalizeCustomerPhone(raw: any): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const digits = trimmed.replace(/\D/g, "");
  if (!digits || DUMMY_PHONES.has(digits)) return "";
  // 10-digit local number (what Petpooja documents). A leading 0 is an STD/
  // trunk prefix on a landline, not an Indian mobile — reject it.
  if (digits.length === 10) return digits.startsWith("0") ? "" : digits;
  // +91XXXXXXXXXX / 91XXXXXXXXXX → keep the explicit country form.
  if (trimmed.startsWith("+") && digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  // 0XXXXXXXXXX (trunk prefix) → +91 national form (same convention as
  // core/dropContact). The old `+${digits.slice(1)}` turned 098… into +98…,
  // which is Iran's country code, not India.
  if (digits.length === 11 && digits.startsWith("0")) {
    const national = digits.slice(1);
    return national.startsWith("0") ? "" : `+91${national}`;
  }
  return "";
}

/**
 * KOT timestamps must be IST wall-clock time regardless of where the
 * function runs. The old local-zone formatting shifted every preorder/
 * created timestamp by the deploy region's offset (finding: petpoojaClock
 * timezone) — kitchens plan around these fields.
 */
const PETPOOJA_TZ = "Asia/Kolkata";

export function petpoojaClock(now: Date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: PETPOOJA_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
  // Some ICU builds render midnight as hour "24" with hourCycle h23 off.
  const hour = get("hour") === "24" ? "00" : get("hour");
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${hour}:${get("minute")}:${get("second")}`;
  return { preorderDate: date, preorderTime: time, createdOn: `${date} ${time}` };
}

/**
 * FIXTURE-ONLY POS id for a raw line, used ONLY when a caller passes no catalog
 * lines (payload-shape tests, the sandbox harness). The production push path
 * ALWAYS resolves `catalogLines` first, so a client-written id can never reach
 * the wire through this function (P1-J).
 *
 * Accepts, in order: an explicit POS id on the line, the cart's `meta` bag, a
 * legacy `itemId` / `id`, then the menu doc id the sync writes,
 * `prod_<branchId>_<petpoojaItemId>`, stripped by exact prefix — never parsed
 * loosely. Returns "" when nothing resolves, so the gap stays visible.
 */
function legacyLinePosItemId(item: any, firestoreBranchId?: string): string {
  const meta = item?.meta || {};
  for (const candidate of [item?.petpoojaItemId, meta.petpoojaItemId, item?.itemId, item?.id]) {
    if (candidate !== undefined && candidate !== null && String(candidate).trim() !== "") {
      return String(candidate);
    }
  }
  const productId = item?.productId;
  if (firestoreBranchId && typeof productId === "string") {
    const prefix = `prod_${firestoreBranchId}_`;
    if (productId.startsWith(prefix)) return productId.slice(prefix.length);
  }
  return "";
}

/**
 * Petpooja item id declared ON the catalog document (P1-J).
 *
 * The order document is client-written: `items[].petpoojaItemId`,
 * `meta.petpoojaItemId`, `itemId` and `id` are all attacker-controlled strings,
 * so none of them may decide which dish the kitchen cooks. The POS identity is
 * a property of the PRODUCT that was priced and selected:
 *
 *   1. `products/{id}.petpoojaItemId` — the menu-sync join key;
 *   2. a legacy synced doc id `prod_<branchId>_<petpoojaItemId>`, stripped by
 *      exact prefix and only for THIS branch.
 *
 * Returns "" when the catalog doc carries no identity, so the caller parks the
 * order instead of guessing.
 */
function catalogPosItemId(
  productId: string,
  productData: any,
  firestoreBranchId?: string
): string {
  const declared = productData?.petpoojaItemId;
  if (declared !== undefined && declared !== null && String(declared).trim() !== "") {
    return String(declared).trim();
  }
  if (firestoreBranchId && productId) {
    const prefix = `prod_${firestoreBranchId}_`;
    if (productId.startsWith(prefix)) return productId.slice(prefix.length);
  }
  return "";
}

/** Unit price of a line: the app writes `unitPrice`; legacy shapes write price/basePrice. */
function lineUnitPrice(item: any): number {
  return Number(item?.basePrice ?? item?.price ?? item?.unitPrice ?? 0) || 0;
}

/**
 * P1-K: what a failed KOT POST actually proved.
 *
 * Once the request may have been written, an uncertain outcome is AMBIGUOUS:
 * the POS cloud can hold a ticket we never saw acknowledged, and a re-POST
 * rings the kitchen twice. Only two shapes may be retried automatically:
 *
 *   - `rejected`   — the origin ANSWERED and REFUSED IN-BAND: an ack that
 *                    explicitly says success:"0"/0/false (the vendor's own
 *                    documented refusal shape). An HTTP failure status alone is
 *                    NOT a rejection — a gateway 5xx proves nothing;
 *   - `never_sent` — the failure is proof the bytes never left this process
 *                    (DNS, connection refused, TLS/connect timeout, invalid
 *                    URL) or one of our own pre-POST checks threw.
 *
 * Everything else — a 5xx, a non-2xx without an explicit refusal, an object
 * without a recognised success, a socket reset, a body timeout, a truncated or
 * unparseable 200 — is `ambiguous` and must be reconciled by a human.
 */
export type KotFailureClass = "rejected" | "never_sent" | "ambiguous";

/**
 * PROVEN PRE-POST refusals — a failure that provably happened before a single
 * byte could reach the POS:
 *
 *   - a failed push-claim transaction (`PetpoojaClaimUnavailableError`,
 *     `code: "PETPOOJA_CLAIM_UNAVAILABLE"`): no lease, no POST, no consumption;
 *   - the bridge being switched off / not configured (`PETPOOJA_DISABLED`,
 *     `PETPOOJA_NOT_CONFIGURED`), both thrown before any outbound call;
 *   - our own typed structural / blocked-configuration refusals (unverified POS
 *     ids, unpriced line, tax row missing) — every one runs strictly pre-POST.
 *
 * Recognition is structural (class, `code`, `blockedConfiguration` flag, class
 * NAME), never message text. This is the narrower sibling of
 * `classifyKotFailure`'s `never_sent` verdict: it must stay restricted to TYPED
 * refusals, because an untyped throw is not proof nothing was sent and must
 * keep burning the retry budget (see `releaseOwnedClaim` in the scheduler).
 */
export function isProvenPrePostRefusal(err: any): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof PetpoojaStructuralError || isBlockedConfigurationError(err)) return true;
  const code = String((err as any).code || "");
  if (
    code === "PETPOOJA_CLAIM_UNAVAILABLE" ||
    code === "PETPOOJA_DISABLED" ||
    code === "PETPOOJA_NOT_CONFIGURED"
  ) {
    return true;
  }
  const name = String((err as any).name || "");
  return name === "PetpoojaStructuralError" || name === "PetpoojaKotBlockedError";
}

/** Connect-phase codes: the handshake never completed, so nothing was sent. */
const PRE_SEND_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EADDRNOTAVAIL",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "ERR_INVALID_URL",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function transportCodeOf(err: any): string {
  const candidates = [err?.code, err?.cause?.code, err?.cause?.cause?.code, err?.errno];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim() !== "") return candidate.trim();
  }
  return "";
}

/** Marks an outcome whose provider-side effect is unknown. */
export function markKotAmbiguous(err: any, detail: string): any {
  const wrapped: any = err instanceof Error ? err : new Error(detail);
  wrapped.petpoojaKotAmbiguous = true;
  if (!wrapped.message || wrapped.message === detail) wrapped.message = detail;
  return wrapped;
}

export function classifyKotFailure(err: any): KotFailureClass {
  if (err?.petpoojaKotAmbiguous === true) return "ambiguous";
  if (err?.petpoojaKotProvenRejection === true) return "rejected";
  // #2: our own typed structural/blocked-configuration refusals are thrown
  // strictly pre-POST. Their `code` must not be mistaken for a transport code
  // by the lookup below (which would class them `ambiguous`).
  if (isProvenPrePostRefusal(err)) return "never_sent";
  const name = String(err?.name || "");
  // AbortSignal.timeout → TimeoutError; an explicit abort → AbortError. Both
  // happen AFTER the request was written.
  if (name === "TimeoutError" || name === "AbortError") return "ambiguous";
  // A body that could not be parsed: the POS answered, we just cannot read it.
  if (name === "SyntaxError") return "ambiguous";
  const code = transportCodeOf(err);
  if (code) return PRE_SEND_ERROR_CODES.has(code) ? "never_sent" : "ambiguous";
  // fetch()'s own generic network failure (TypeError: fetch failed) carries no
  // code when the socket dies mid-response. Assume the ticket may exist.
  if (name === "TypeError") return "ambiguous";
  // Anything else is one of our own checks, which run BEFORE the POST.
  return "never_sent";
}

/**
 * Astra F1 — the only POST outcome that may be retried automatically is the
 * vendor's documented IN-BAND refusal: a parseable OBJECT whose `success` is
 * explicitly negative ("0", 0 or false), on an HTTP status below 500
 * (`references/petpooja_save_order_api.md` §12, §16.1: HTTP 200 +
 * `{"success":"0","message":…}`).
 *
 * Returns the vendor's own message (bounded to 200 chars) for
 * `lastPetpoojaError`, or `null` when the body proves nothing about the POS's
 * side effect — an absent `success`, a non-object, an HTML error page or a
 * truncated body are all ambiguous, never retryable.
 *
 * Astra follow-up: a body that ALSO carries a recognised positive `status`
 * ("success") contradicts itself. `status:"success"` is the same ACK the 2xx
 * path accepts, so it cannot be read as proof the POS refused — one field would
 * claim the order registered while the other says it did not. A contradictory
 * body therefore proves nothing and must never authorise a re-POST.
 */
function kotInBandRefusalMessage(body: any): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  // A recognised positive status wins: treat the body as unproven, not refused.
  if ((body as any).status === "success") return null;
  const success = (body as any).success;
  const refused = success === "0" || success === 0 || success === false;
  if (!refused) return null;
  const message = typeof (body as any).message === "string" ? (body as any).message.trim() : "";
  return (message || "refused by POS server").slice(0, 200);
}

/** A non-empty string form of a vendor field, or "" when absent/empty. */
function ackField(value: any): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

/**
 * Identity form for vendor echoes: case-insensitive (the vendor sometimes
 * echoes our ids in a different case), whitespace already trimmed by ackField.
 * Display uses the raw value; only the comparison is normalised.
 */
function ackIdentity(value: any): string {
  return ackField(value).toLowerCase();
}

/**
 * ACK IDENTITY (audit 2026-12-14): a success-shaped acknowledgement is only
 * trusted when it describes the ticket WE sent. The vendor legitimately omits
 * echoes on some responses, so validation is conditional-on-present: an
 * absent/empty `clientOrderID`, `restID` or `code` proves nothing and must
 * keep the existing acceptance behaviour. A PRESENT value that contradicts
 * the request does prove the ack is not about our ticket.
 *
 * Mirrors the stock path's contradiction veto (item86ingSync.ts): a body that
 * says success while carrying an HTTP-style failure code, a failed status, or
 * another order/outlet's echo is parked for reconciliation, never recorded as
 * `synced` (which would stop every retry while the real ticket stayed live).
 *
 * Returns a bounded, operator-facing reason, or null when the ack is
 * consistent with the ticket we sent.
 */
function kotAckIdentityProblem(
  body: any,
  expected: { orderId: string; restId: string }
): string | null {
  const rawCode = (body as any)?.code;
  const numericCode =
    typeof rawCode === "number"
      ? rawCode
      : typeof rawCode === "string" && rawCode.trim() !== ""
        ? Number(rawCode.trim())
        : Number.NaN;
  if (Number.isFinite(numericCode) && numericCode >= 400) {
    return `The POS acknowledgement carried code ${numericCode} alongside a success flag — the KOT may already be at the kitchen`;
  }
  const status = ackField((body as any)?.status).toLowerCase();
  if (status === "failed" || status === "error") {
    return `The POS acknowledgement carried status "${ackField((body as any)?.status)}" alongside a success flag — the KOT may already be at the kitchen`;
  }
  const clientOrderId = ackField((body as any)?.clientOrderID);
  if (clientOrderId && ackIdentity(clientOrderId) !== ackIdentity(expected.orderId)) {
    return `The POS acknowledged client order ${clientOrderId.slice(0, 64)} instead of ${expected.orderId.slice(0, 64)} — the KOT may already be at the kitchen`;
  }
  const restId = ackField((body as any)?.restID);
  if (restId && ackIdentity(restId) !== ackIdentity(expected.restId)) {
    return `The POS acknowledged outlet ${restId.slice(0, 64)} instead of ${expected.restId.slice(0, 64)} — the KOT may already be at the kitchen`;
  }
  return null;
}

/**
 * Astra Finding 2 — what a previously persisted SEND claim proves.
 *
 * `petpoojaPushClaimedAt` is the dedicated lease taken immediately before a KOT
 * POST. Its TTL exists to stop two CONCURRENT senders; it is NOT evidence that
 * an expired sender failed to deliver. A sender can die after the POS accepted
 * the ticket and before the acceptance was recorded, so renewing an expired
 * lease re-POSTs an order the kitchen may already have.
 *
 * Presence is tested with `!= null` on purpose: `0`, `NaN` and an unrepresentable
 * string are all "a claim marker exists with no interpretable outcome", not
 * "never claimed". Only `null`/`undefined` mean no prior send.
 *
 *  - `none`       — no prior send claim; a fresh claim may be taken.
 *  - `busy`       — a live, interpretable lease: another sender owns it.
 *  - `unresolved` — expired or uninterpretable: the prior outcome is unknown, so
 *                   the row must be parked for reconciliation, never re-sent.
 *
 * The scheduler's `petpoojaClaimedAt` lease is deliberately NOT consulted here:
 * it is taken BEFORE this function is called, so treating it as a send fence
 * would deadlock every legitimate retry.
 *
 * Delegates to the shared `classifyPetpoojaPushClaim` (retryBackoff.ts) so the
 * direct-push and scheduler lanes agree on every Firestore timestamp shape —
 * including plain `{seconds, nanoseconds}` readings and the far-future skew cap.
 */
export type PushClaimDecision = "none" | "busy" | "unresolved";

export const PETPOOJA_PUSH_CLAIM_TTL_MS = 10 * 60 * 1000;

export function classifyPushClaim(
  data: any,
  nowMs: number,
  ttlMs: number = PETPOOJA_PUSH_CLAIM_TTL_MS
): PushClaimDecision {
  return classifyPetpoojaPushClaim(data, nowMs, ttlMs);
}

/** Static operator-facing reason for an unresolved prior send claim. */
const UNRESOLVED_PRIOR_SEND_REASON =
  "Prior Petpooja push claim expired or unreadable with no recorded acceptance — the POS may already hold this KOT; parked for manual reconciliation instead of a second POST";

/**
 * Astra F2: the quarantine patch for an unresolved prior send claim. Expired is
 * not "did not send" — the POS may already hold this KOT — so the row joins the
 * existing reconciliation quarantine (same fields as the scheduler's crash
 * lane), releases both claims and records a static reason.
 *
 * It is a PURE patch so its write can only happen inside the commit that also
 * decided `unresolved`, from the same fresh snapshot. It never touches
 * `petpoojaRetryCount` (no budget burn) or `petpoojaNextRetryAtMs` (an existing
 * value stays as inert metadata once the row leaves pending_retry), and it never
 * marks anything accepted or printed.
 */
export function unresolvedPriorSendParkPatch(): Record<string, any> {
  return {
    petpoojaStatus: "reconciliation_required",
    petpoojaSyncStatus: "reconciliation_required",
    kotSyncFailed: true,
    petpoojaAmbiguousProcessing: true,
    lastPetpoojaError: UNRESOLVED_PRIOR_SEND_REASON,
    petpoojaPushClaimedAt: null,
    petpoojaClaimedAt: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * The manual-reconciliation / dead-letter fence for a DIRECT push. Both status
 * spellings are consulted because `resolvable()` and `hasRecordedPosAcceptance`
 * already treat either one as authoritative: a legacy or partially-written row
 * can carry the park (or the dead-letter) on `petpoojaSyncStatus` alone, and a
 * fence that reads only `petpoojaStatus` would blindly re-POST an ambiguous KOT
 * the operator has not cleared yet.
 */
function isPetpoojaManualReconciliationParked(data: any): boolean {
  if (!data) return false;
  if (
    data.petpoojaStatus === "reconciliation_required" ||
    data.petpoojaSyncStatus === "reconciliation_required"
  ) {
    return true;
  }
  if (data.petpoojaAmbiguousProcessing === true) return true;
  return (
    !!data.kotSyncFailed &&
    (data.petpoojaStatus === "failed" || data.petpoojaSyncStatus === "failed")
  );
}

export interface PosAddonRow {
  posId: string;
  posGroupId: number;
  groupName: string;
  name: string;
  price: number;
}

export interface PosCatalogLine {
  /** The unit price the POS line must carry (catalog-derived). */
  unitPrice: number;
  /**
   * #19: the printed line name, taken from the CATALOG document
   * (`products/{id}.name`) — never the client/staff-written order line name,
   * which could put a premium label on a cheap POS item. Absent only on an
   * unresolvable line, which parks the order instead of printing `undefined`.
   */
  name?: string;
  /**
   * P1-J: the BASE POS identity of the priced catalog document. Absent when the
   * line selects a variation (the variation child item id is the line id then).
   */
  posItemId?: string;
  /** Present when the line selects a catalog variation option (M3). */
  variation?: { posItemId: string; posVariationId: string; name: string };
  addons: PosAddonRow[];
  /**
   * Vendor ruling 2026-11-02: menu-sync captured whether this item's price is
   * TAX INCLUSIVE (`products.petpoojaTaxInclusive`, from Push Menu's
   * `tax_inclusive` / backward-tax setting). `undefined` means the outlet's
   * capture did not say.
   *
   * NOT a classification input (owner decision 2026-12-16): a new exclusive
   * order (`pricing.taxModel === "exclusive"`) always sends ex-GST lines, and a
   * legacy order's tax model comes from its OWN persisted pricing stamp, never
   * from today's catalog flag — a catalog setting flipped after the customer
   * paid must not restate a paid ticket. The flag survives only as a
   * data-quality signal: a present-but-undecodable value parks the order
   * instead of silently assuming inclusive pricing.
   */
  taxInclusive?: boolean;
}

/**
 * POS-11 + M3 + P1-J: the POS lines for an order, in order, resolved from the
 * CATALOG, or a structural refusal.
 *
 * - Price: `products/{id}.price` plus the CATALOG prices of the selected
 *   options (PAY-16), never the order document's number.
 * - Identity: `products/{id}.petpoojaItemId` of the priced, branch-owned
 *   document. The order line's own ids are never read (they are client-written).
 * - Add-on: POS id and group id come from the catalog option/group, never from
 *   the client's modifier.
 * - Variation: the catalog variation option supplies posItemId (the line `id`),
 *   posVariationId, the option name and its absolute price.
 *
 * Anything unresolvable parks the order (structural): no fabricated ids, no
 * client price.
 */
async function resolveCatalogLines(order: any): Promise<PosCatalogLine[]> {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (items.length === 0) return [];

  // Owner decision 2026-12-16: new orders carry `pricing.taxModel ===
  // "exclusive"`. Their per-item captured catalog tax flag is irrelevant (every
  // menu price is ex-GST and GST was added on all of them), and a legacy order
  // no longer reads the flag to decide its tax model either (its persisted
  // `pricing` stamp does, so a later catalog change cannot restate a paid
  // ticket). The captured flag is still validated: a present-but-undecodable
  // value parks the order as broken outlet data.
  const exclusiveTaxModel = order?.pricing?.taxModel === "exclusive";
  // Paid-price snapshot (#14): the pricing engine freezes one line snapshot per
  // input item index onto `pricing.lineSnapshots`. When the array exists it is
  // authoritative: a missing/mismatched/incomplete entry is a structural gap,
  // never a silent fall-back to a drifted current catalog price. Orders from
  // before this field keep the legacy current-catalog pricing path.
  const rawLineSnapshots = order?.pricing?.lineSnapshots;
  const hasLineSnapshots = Array.isArray(rawLineSnapshots);
  const lineSnapshots: any[] = hasLineSnapshots ? (rawLineSnapshots as any[]) : [];

  const firestoreBranchId =
    typeof order?.branchId === "string" && order.branchId.trim()
      ? order.branchId.trim()
      : undefined;
  const keyOf = (item: any): string => String(item?.productId || item?.id || "");
  const wanted: string[] = Array.from(
    new Set<string>(items.map(keyOf).filter((key: string) => key !== ""))
  );
  const docByKey = new Map<string, any>();
  const priceByKey = new Map<string, number>();
  // Vendor ruling 2026-11-02: the captured per-item inclusive/exclusive flag.
  const taxInclusiveByKey = new Map<string, boolean | undefined>();
  // #4 (financial/blocker follow-up): a product whose captured flag is PRESENT
  // but null/undecodable (`petpoojaTaxInclusive: null` is exactly what menu
  // sync records for an undecodable `tax_inclusive`) must park structurally —
  // collapsing it to `undefined` silently assumed inclusive pricing and
  // under-collected. An ABSENT field stays legacy-allowed (`undefined`).
  const taxInclusiveInvalidByKey = new Map<string, string>();
  // PAY-16: the product's own option data, so selected options are priced from
  // the catalog rather than the order document.
  const optionsByKey = new Map<string, any[] | undefined>();

  const recordTaxInclusive = (id: string, data: any): void => {
    const raw = data?.petpoojaTaxInclusive;
    if (typeof raw === "boolean") {
      taxInclusiveByKey.set(id, raw);
      return;
    }
    taxInclusiveByKey.set(id, undefined);
    // Present-but-undecodable (null included): remember the shape's kind for
    // the structural gap below. Absent (`undefined`) is the legacy shape.
    if (raw !== undefined) {
      taxInclusiveInvalidByKey.set(id, raw === null ? "null" : typeof raw);
    }
  };

  if (wanted.length > 0 && db && typeof db.collection === "function") {
    try {
      if (typeof (db as any).getAll === "function") {
        const refs = wanted.map((id) => db.collection("products").doc(id));
        const snaps = await (db as any).getAll(...refs);
        // getAll preserves request order; key by the requested id rather than
        // trusting the snapshot's id field (absent on some datastore shims).
        wanted.forEach((id, index) => {
          const snap = snaps[index];
          const data = snap?.data?.();
          if (snap?.exists && data) {
            docByKey.set(id, data);
            // Option data is catalog identity/price/inventory metadata; read it
            // even when the catalog price field is missing so a paid-price
            // snapshot can still resolve POS option ids/names.
            optionsByKey.set(id, data?.customizations);
            // The captured tax flag is validated whenever the catalog doc
            // exists, NOT only when its price is numeric (W13-R6-F3): a
            // snapshot-priced line never reads priceByKey, so gating the flag
            // on the price silently dropped the structural gap for a product
            // with `petpoojaTaxInclusive: null` and an absent/nonnumeric price.
            recordTaxInclusive(id, data);
            if (typeof data.price === "number") {
              priceByKey.set(id, data.price);
            }
          }
        });
      } else {
        for (const id of wanted) {
          const snap = await db.collection("products").doc(id).get();
          const data = snap?.data?.();
          if (snap?.exists && data) {
            docByKey.set(id, data);
            optionsByKey.set(id, data?.customizations);
            // Same as the getAll branch: validate the captured tax flag on
            // every existing catalog doc, even without a numeric price.
            recordTaxInclusive(id, data);
            if (typeof data.price === "number") {
              priceByKey.set(id, data.price);
            }
          }
        }
      }
    } catch (err: any) {
      throw new PetpoojaStructuralError([
        {
          field: "products",
          reason: `catalog price read failed (${err?.message || err}) — refusing to price POS lines from the order document`,
        },
      ]);
    }
  }

  const gaps: PetpoojaStructuralGap[] = [];
  const lines = items.map((item: any, index: number): PosCatalogLine => {
    const key = keyOf(item);
    const catalogDoc = docByKey.get(key);
    // #19: the printed name is a property of the CATALOG document (menu-sync
    // writes `products.name` = the vendor item name), never of the
    // client-written order line.
    const catalogName = sanitizePrintedText(
      catalogDoc?.name ?? catalogDoc?.title ?? catalogDoc?.itemName ?? catalogDoc?.itemname,
      PRINTED_NAME_MAX
    );
    const catalogPrice = priceByKey.get(key);
    // #3 (before the no-price early return, so the token always lands): an
    // explicit 86 is POS truth at push time — never POST a KOT for it on a
    // retry. The canonical availability triplet ANDs (`effectiveStockValue`),
    // so a staff 86 recorded in `isAvailable`/`available` alone also refuses.
    // A doc asserting NONE of the flags is legacy/partner shape and stays allowed.
    if (effectiveStockValue(catalogDoc) === false) {
      gaps.push({
        field: `OrderItem.details[${index}].inStock`,
        reason: `item_now_out_of_stock: catalog product "${key || "(no id)"}" (${item?.name ?? "(unnamed)"}) is explicitly out of stock (availability triplet ANDs to false) — refusing to POST a KOT for an 86'd item`,
      });
    }
    // Paid-price snapshot (#14): when the order carries `pricing.lineSnapshots`
    // the customer's paid line price (basePrice + captured option deltas) is
    // authoritative, even if the catalog price/option prices drifted after
    // payment. The current catalog is still consulted for POS identity, names,
    // option/group/variation ids and the 86'd check above.
    let usingSnapshot = false;
    let snapshot: any = undefined;
    let snapshotBasePrice = 0;
    if (hasLineSnapshots) {
      snapshot = lineSnapshots[index];
      if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
        gaps.push({
          field: `OrderItem.details[${index}].pricing`,
          reason: `item "${item?.name ?? "(unnamed)"}" has no line price snapshot at pricing.lineSnapshots[${index}] — refusing to fall back to the current catalog price`,
        });
        return { unitPrice: 0, addons: [], ...(catalogName ? { name: catalogName } : {}) };
      }
      const snapshotProductId = String((snapshot as any).productId ?? "");
      if (snapshotProductId !== key) {
        gaps.push({
          field: `OrderItem.details[${index}].pricing`,
          reason: `line price snapshot product "${snapshotProductId || "(missing)"}" does not match item product "${key || "(no id)"}" — refusing to fall back to the current catalog price`,
        });
        return { unitPrice: 0, addons: [], ...(catalogName ? { name: catalogName } : {}) };
      }
      const rawBase = (snapshot as any).basePrice;
      const base = typeof rawBase === "number" ? rawBase : Number.NaN;
      if (!Number.isFinite(base) || base < 0) {
        gaps.push({
          field: `OrderItem.details[${index}].pricing`,
          reason: `line price snapshot for product "${key || "(no id)"}" has an invalid basePrice — refusing to fall back to the current catalog price`,
        });
        return { unitPrice: 0, addons: [], ...(catalogName ? { name: catalogName } : {}) };
      }
      usingSnapshot = true;
      snapshotBasePrice = base;
    } else {
      // Legacy orders (created before paid-price snapshots): current-catalog
      // pricing exactly as before.
      if (catalogPrice === undefined) {
        gaps.push({
          field: `OrderItem.details[${index}].price`,
          reason: `item "${item?.name ?? "(unnamed)"}" has no catalog price (product "${key || "(no id)"}") — refusing to relay the order document's price`,
        });
        return { unitPrice: 0, addons: [], ...(catalogName ? { name: catalogName } : {}) };
      }
      if (!Number.isFinite(catalogPrice) || catalogPrice < 0) {
        gaps.push({
          field: `OrderItem.details[${index}].price`,
          reason: `catalog product "${key || "(no id)"}" has an invalid catalog price — refusing to relay a clamped or fabricated line price`,
        });
      }
    }
    // #4: present-but-undecodable `petpoojaTaxInclusive` (null included) parks
    // instead of silently assuming inclusive pricing. See
    // `taxInclusiveInvalidByKey` above; absent stays legacy-allowed. This is
    // an outlet-DATA-QUALITY gate only — the flag is no longer a tax-model
    // source (the order's persisted pricing decides, so a catalog flag flipped
    // after payment can never restate a paid ticket). New exclusive-model
    // orders ignore the per-item captured flag entirely (the customer was
    // charged added GST on all menu prices).
    const taxInclusiveInvalidKind = taxInclusiveInvalidByKey.get(key);
    if (!exclusiveTaxModel && taxInclusiveInvalidKind !== undefined) {
      gaps.push({
        field: `OrderItem.details[${index}].tax_inclusive`,
        reason: `tax_inclusive_undecodable: catalog product "${key || "(no id)"}" carries an invalid petpoojaTaxInclusive flag (${taxInclusiveInvalidKind}) — refusing to assume tax-inclusive pricing`,
      });
    }
    // P1-J: the branch that owns the priced document must be this order's
    // branch. A catalog doc from another outlet carries another outlet's POS id
    // (and another outlet's price); relaying it would print a dish this
    // kitchen never priced. A doc without a branchId is a local/legacy doc —
    // its own POS identity still has to come from the doc itself.
    const docBranch = catalogDoc?.branchId;
    if (typeof docBranch === "string" && docBranch !== "" && firestoreBranchId && docBranch !== firestoreBranchId) {
      gaps.push({
        field: `OrderItem.details[${index}].id`,
        reason: `catalog product "${key}" belongs to branch "${docBranch}", not "${firestoreBranchId}" — refusing to relay another outlet's POS identity`,
      });
    }
    const posItemId = catalogPosItemId(key, catalogDoc, firestoreBranchId);
    if (posItemId === "") {
      gaps.push({
        field: `OrderItem.details[${index}].id`,
        reason: `item "${item?.name ?? "(unnamed)"}" has no verified Petpooja item id (no menu-sync mapping on product "${key || "(no id)"}")`,
      });
    }
    if (catalogName === "") {
      gaps.push({
        field: `OrderItem.details[${index}].name`,
        reason: `catalog product "${key || "(no id)"}" has no catalog name — refusing to print the order document's name on the KOT`,
      });
    }

    const customizations = optionsByKey.get(key);
    // M2a: the same server-side selection rules as the pricing engine, so a
    // cash order with a skipped required option / over-limit group /
    // unavailable option parks instead of printing a wrong KOT.
    // #19: legacy orders carry their add-ons as `selectedAddons`, which the
    // pricing path reads as modifiers (`item.modifiers || item.selectedAddons`);
    // validate against the merged selection set so a required group satisfied
    // only via selectedAddons is not falsely refused (and one satisfied by
    // neither still parks).
    const mergedModifierSelections = [
      ...(Array.isArray(item?.modifiers) ? item.modifiers : []),
      ...(Array.isArray(item?.selectedAddons) ? item.selectedAddons : []),
    ];
    validateOptionSelections(
      mergedModifierSelections.length > 0 || Array.isArray(item?.modifiers)
        ? { ...item, modifiers: mergedModifierSelections }
        : item,
      customizations
    );
    // option id -> { option, group } across every group on the product.
    const optionIndex = new Map<string, { option: any; group: any }>();
    if (Array.isArray(customizations)) {
      for (const group of customizations) {
        for (const option of Array.isArray(group?.options) ? group.options : []) {
          const id = String(option?.id ?? "").trim();
          if (id) optionIndex.set(id, { option, group });
        }
      }
    }

    const selections: Array<{ id: string; name: string; kind: "customization" | "modifier" }> = [];
    if (Array.isArray(item?.customizations)) {
      for (const c of item.customizations) {
        selections.push({
          id: String((c as any)?.id ?? (c as any)?.optionId ?? "").trim(),
          name: String((c as any)?.name ?? ""),
          kind: "customization",
        });
      }
    }
    if (Array.isArray(item?.modifiers)) {
      for (const m of item.modifiers) {
        selections.push({
          id: String((m as any)?.id ?? (m as any)?.optionId ?? "").trim(),
          name: String((m as any)?.name ?? ""),
          kind: "modifier",
        });
      }
    }
    // #19: legacy `selectedAddons` were priced (push-time repricing reads
    // `item.modifiers || item.selectedAddons`) but never became catalog
    // selections, so a legacy order omitted its add-ons from the KOT or failed
    // a required group. They are modifiers by another (older) name: include
    // them here — the seen-id dedupe below charges/prints each id once when
    // the same add-on appears in both lists.
    if (Array.isArray(item?.selectedAddons)) {
      for (const m of item.selectedAddons) {
        selections.push({
          id: String((m as any)?.id ?? (m as any)?.optionId ?? "").trim(),
          name: String((m as any)?.name ?? ""),
          kind: "modifier",
        });
      }
    }

    let variation: PosCatalogLine["variation"];
    const addons: PosAddonRow[] = [];
    // Order-independent pricing: base is the variation's absolute price when
    // selected, else the catalog base; add-on prices always add on top,
    // regardless of selection order (a variation must never discard them).
    let variationAbsolute: number | undefined;
    let addonPriceTotal = 0;
    // Paid-price snapshot option deltas (`optionId -> option.price delta`).
    // A selected option id absent here is an INCOMPLETE snapshot and parks —
    // never falls back to the current catalog option price.
    const snapshotOptionPrices: Record<string, unknown> | undefined =
      usingSnapshot &&
      snapshot &&
      (snapshot as any).optionPrices &&
      typeof (snapshot as any).optionPrices === "object" &&
      !Array.isArray((snapshot as any).optionPrices)
        ? ((snapshot as any).optionPrices as Record<string, unknown>)
        : undefined;
    const readSnapshotOptionPrice = (optionId: string): number | null => {
      if (
        !snapshotOptionPrices ||
        !Object.prototype.hasOwnProperty.call(snapshotOptionPrices, optionId)
      ) {
        return null;
      }
      const raw = snapshotOptionPrices[optionId];
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return null;
      return raw;
    };
    // Pricing charges each distinct option id once (applyCatalogBasePrice);
    // a duplicated selection — or the same id in both customizations and
    // modifiers — must not add its price (or a second add-on row) again here.
    const seenOptionIds = new Set<string>();

    for (const selection of selections) {
      if (selection.id) {
        if (seenOptionIds.has(selection.id)) continue;
        seenOptionIds.add(selection.id);
      }
      const match = selection.id ? optionIndex.get(selection.id) : undefined;
      if (!match) {
        gaps.push({
          field: `OrderItem.details[${index}].options`,
          reason: `${selection.kind} "${selection.name || selection.id || "(unnamed)"}" is not in the product's catalog option data`,
        });
        continue;
      }
      const { option, group } = match;
      if (group?.kind === "variation") {
        const posItemId = String(option?.posItemId ?? option?.id ?? "").trim();
        const posVariationId = String(option?.posVariationId ?? "").trim();
        if (!posItemId || !posVariationId) {
          gaps.push({
            field: `OrderItem.details[${index}].variation_id`,
            reason: `variation "${option?.name ?? selection.name}" has no verified POS variation id in the catalog`,
          });
          continue;
        }
        const catalogOptionName = sanitizePrintedText(option?.name, PRINTED_NAME_MAX);
        if (catalogOptionName === "") {
          // A nameless catalog variation must NOT borrow the client-written
          // selection name: that name is not a catalog truth and could dress
          // the line in a label the POS never priced. Park it structurally.
          gaps.push({
            field: `OrderItem.details[${index}].variation_name`,
            reason: `variation "${selection.name || selection.id || "(unnamed)"}" has no catalog option name in the product's option data — refusing to print the selection's name`,
          });
          continue;
        }
        if (usingSnapshot) {
          const snapshotDelta = readSnapshotOptionPrice(selection.id);
          if (snapshotDelta === null) {
            gaps.push({
              field: `OrderItem.details[${index}].options`,
              reason: `line price snapshot is incomplete: variation "${catalogOptionName}" (${selection.id}) has no valid paid option price at pricing.lineSnapshots[${index}].optionPrices — refusing to fall back to the current catalog price`,
            });
            continue;
          }
          variation = {
            posItemId,
            posVariationId,
            name: catalogOptionName,
          };
          // The pricing engine captures the option's delta over the paid base;
          // the effective variation absolute is paid base + captured delta.
          variationAbsolute = round2(snapshotBasePrice + snapshotDelta);
        } else {
          // #3: a missing/invalid absolutePrice must park, never silently fall
          // back to the base price — that misprices the line (and the COD cash
          // collected against it) while looking like a valid variation.
          const rawAbsolute = option?.absolutePrice;
          const absolute =
            rawAbsolute === undefined ||
            rawAbsolute === null ||
            typeof rawAbsolute === "boolean" ||
            (typeof rawAbsolute === "string" && rawAbsolute.trim() === "")
              ? Number.NaN
              : Number(rawAbsolute);
          if (!Number.isFinite(absolute) || absolute < 0) {
            gaps.push({
              field: `OrderItem.details[${index}].variation_price`,
              reason: `variation "${catalogOptionName}" has no valid absolutePrice in the catalog — refusing to fall back to the base price`,
            });
            continue;
          }
          variation = {
            posItemId,
            posVariationId,
            name: catalogOptionName,
          };
          // The variation's absolute price is the line base (not base + delta).
          variationAbsolute = absolute;
        }
      } else {
        const posGroupId = Number(group?.posGroupId);
        const posId = String(option?.id ?? "").trim();
        if (!posId || !Number.isInteger(posGroupId) || posGroupId <= 0) {
          gaps.push({
            field: `OrderItem.details[${index}].AddonItem.details[]`,
            reason: `add-on "${option?.name ?? selection.name}" has no verified POS addon/group id in the catalog`,
          });
          continue;
        }
        const catalogOptionName = sanitizePrintedText(option?.name, PRINTED_NAME_MAX);
        if (catalogOptionName === "") {
          // Same rule as variations: never fall back to the client-written
          // selection name for a nameless catalog add-on — park it.
          gaps.push({
            field: `OrderItem.details[${index}].AddonItem.details[].name`,
            reason: `add-on "${selection.name || selection.id || "(unnamed)"}" has no catalog option name in the product's option data — refusing to print the selection's name`,
          });
          continue;
        }
        let addonPrice: number;
        if (usingSnapshot) {
          const snapshotDelta = readSnapshotOptionPrice(selection.id);
          if (snapshotDelta === null) {
            gaps.push({
              field: `OrderItem.details[${index}].AddonItem.details[].price`,
              reason: `line price snapshot is incomplete: add-on "${catalogOptionName}" (${selection.id}) has no valid paid option price at pricing.lineSnapshots[${index}].optionPrices — refusing to fall back to the current catalog price`,
            });
            continue;
          }
          addonPrice = snapshotDelta;
        } else {
          // #3: a negative/NaN/missing catalog add-on price must park, never
          // silently coerce to 0 — a coerced 0 under-collects on COD.
          const rawPrice = option?.price;
          const price =
            rawPrice === undefined ||
            rawPrice === null ||
            typeof rawPrice === "boolean" ||
            (typeof rawPrice === "string" && rawPrice.trim() === "")
              ? Number.NaN
              : Number(rawPrice);
          if (!Number.isFinite(price) || price < 0) {
            gaps.push({
              field: `OrderItem.details[${index}].AddonItem.details[].price`,
              reason: `add-on "${catalogOptionName}" has an invalid catalog price — refusing to coerce it to 0`,
            });
            continue;
          }
          addonPrice = price;
        }
        addons.push({
          posId,
          posGroupId,
          groupName: sanitizePrintedText(group?.name, PRINTED_GROUP_MAX) || "Addons",
          name: catalogOptionName,
          price: addonPrice,
        });
        addonPriceTotal += addonPrice;
      }
    }

    const lineBasePrice = usingSnapshot ? snapshotBasePrice : (catalogPrice as number);
    const unitPrice = Math.round(
      Math.max(0, (variationAbsolute ?? lineBasePrice) + addonPriceTotal) * 100
    ) / 100;
    if (usingSnapshot) {
      const rawSnapshotUnit = (snapshot as any).unitPrice;
      // `unitPrice` is optional evidence: when finite >= 0 it must agree with
      // basePrice + selected option deltas (the engine's own arithmetic) or the
      // snapshot contradicts itself and parks instead of sending a wrong price.
      if (
        typeof rawSnapshotUnit === "number" &&
        Number.isFinite(rawSnapshotUnit) &&
        rawSnapshotUnit >= 0 &&
        Math.round(rawSnapshotUnit * 100) !== Math.round(unitPrice * 100)
      ) {
        gaps.push({
          field: `OrderItem.details[${index}].price`,
          reason: `line price snapshot unitPrice ${rawSnapshotUnit} does not match basePrice plus selected option deltas (${unitPrice}) for product "${key || "(no id)"}" — refusing to relay an inconsistent paid price`,
        });
      }
    }
    return {
      unitPrice,
      ...(catalogName ? { name: catalogName } : {}),
      ...(posItemId ? { posItemId } : {}),
      ...(variation ? { variation } : {}),
      addons,
      ...(!exclusiveTaxModel && taxInclusiveByKey.get(key) !== undefined
        ? { taxInclusive: taxInclusiveByKey.get(key) }
        : {}),
    };
  });

  if (gaps.length > 0) throw new PetpoojaStructuralError(gaps);
  return lines;
}

/**
 * Legacy capture-era proof for an online order that predates the
 * `paymentChannel: "razorpay"` marker. `hasCapturedPayment` reads only
 * server-owned capture evidence, and the walk-in/cash streams are excluded so
 * a counter tender can never be relabelled ONLINE.
 */
function isLegacyCapturedOnlineOrder(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (order.customerId === "cust_walkin") return false;
  if (hasServerPaymentChannel(order) || hasServerCashChannel(order)) return false;
  return hasCapturedPayment(order);
}

/** One fail-closed interpretation shared by pricing, fee binding and the wire. */
function resolveKotType(order: any): { orderType: "delivery" | "takeaway" | "dinein"; paymentType: "COD" | "CARD" | "ONLINE" } {
  const raw = String(order?.fulfillmentType || order?.orderType || order?.fulfillment || "").trim().toLowerCase().replace(/[ -]/g, "_");
  const orderType = raw === "delivery" ? "delivery" : raw === "takeaway" || raw === "pickup" || raw === "pick_up" ? "takeaway" : raw === "dinein" || raw === "dine_in" ? "dinein" : null;
  const tender = String(order?.paymentMethod || order?.payment?.method || "").trim().toLowerCase();
  // A2 #3 (preprod audit cycle 11): a counter sale is not a customer account.
  // New walk-ins write `userId: "cust_walkin"` and record the booking staff uid
  // in the dedicated server-owned `walkInActorUid`; an order created before that
  // fix still carries the staff uid in `userId`. Both shapes are recognised, and
  // a sentinel `userId` with no actor is still refused (fail closed).
  const walkInActor =
    typeof order?.walkInActorUid === "string" && order.walkInActorUid.trim()
      ? order.walkInActorUid.trim()
      : typeof order?.userId === "string" &&
          order.userId.trim() &&
          order.userId !== "cust_walkin"
        ? order.userId.trim()
        : "";
  const paidWalkIn = order?.customerId === "cust_walkin" &&
    walkInActor !== "" && order?.paymentStatus === "completed";
  // A pre-marker capture has no paymentChannel, so without this arm a paid
  // legacy order can be queued but can never build a KOT.
  const legacyCapturedOnline = isLegacyCapturedOnlineOrder(order);
  const paymentType = order?.paymentChannel === "razorpay" ? "ONLINE" : tender === "cod" || tender === "cash" ? "COD" : paidWalkIn && ["card", "upi", "razorpay"].includes(tender) ? "CARD" : legacyCapturedOnline ? "ONLINE" : null;
  const gaps: PetpoojaStructuralGap[] = [];
  if (!orderType) gaps.push({ field: "Order.details.order_type", reason: `unknown fulfillment type ${raw || "(missing)"}` });
  if (!paymentType) gaps.push({ field: "Order.details.payment_type", reason: `unverified payment type ${tender || "(missing)"}` });
  if (gaps.length || !orderType || !paymentType) throw new PetpoojaStructuralError(gaps);
  return { orderType, paymentType };
}

function kotOrderType(order: any): "delivery" | "takeaway" | "dinein" {
  return resolveKotType(order).orderType;
}

interface KotDeliveryFeeBinding {
  /** Fee for delivery_charges; undefined only for non-delivery orders. */
  fee?: number;
  /**
   * The outlet free-delivery threshold from the same quote the fee was read
   * from. Absent on legacy quotes; the pricing engine then applies Rs.300.
   */
  freeDeliveryThresholdPaise?: number;
  /** True when no verified quote could be used — the KOT still relays. */
  unverified: boolean;
  reason?: string;
}

/**
 * R6b — the cash delivery path. A cash order never calls createPaymentOrder,
 * so nothing has bound its courier quote. Before the KOT is built we bind it
 * here, in the same transaction as the online path, with ONE deliberate
 * difference: expiry is judged at the order's server-readable createdAt (+ a
 * small grace), because staff may accept long after the quote's TTL. The fee
 * was quoted while the customer was checking out; that is what must be true.
 *
 * A missing/invalid quote never blocks the kitchen: the caller relays with
 * delivery_charges 0 and an operator-visible flag. A client-written fee on the
 * order is never used as money.
 */
async function resolveKotDeliveryFee(
  order: any,
  orderId: string,
  branchId: string,
  orderType: "delivery" | "takeaway" | "dinein"
): Promise<KotDeliveryFeeBinding> {
  const resolved = await resolveKotDeliveryFeeFromQuote(order, orderId, branchId, orderType);
  if (orderType !== "delivery") return resolved;

  // R6c — the KOT relays what the CUSTOMER pays, not what the courier charges.
  // Pricing is server-owned and, for online orders, already contains the
  // customer-payable fee. Two shapes are authoritative:
  //   - deliveryFee > 0  → that is the charged fee (the quote's fare may differ
  //     after a promo, and COD must collect exactly this).
  //   - deliveryFee === 0 with a positive split.deliverySubsidyPaise → the brand
  //     absorbed the fare (free-delivery threshold), so the ticket must charge 0
  //     or the rider collects the subsidy in cash.
  // A 0 with NO subsidy means "not bound yet" (legacy/COD), so the quote flow
  // below stays in charge and keeps its verification flags.
  const pricedFee = Number(order?.pricing?.deliveryFee);
  const subsidyPaise = Number(order?.pricing?.split?.deliverySubsidyPaise ?? NaN);
  // `split` is the server pricing engine's own breakdown — legacy or
  // client-shaped pricing documents never carry it. Requiring it keeps the
  // quote-verification path (and its flags) in charge for those rows.
  const hasServerSplit = Boolean(order?.pricing?.split) && typeof order.pricing.split === "object";
  if (hasServerSplit && Number.isFinite(pricedFee) && pricedFee >= 0) {
    const absorbed = Number.isFinite(subsidyPaise) && subsidyPaise > 0;
    if (pricedFee > 0 || (pricedFee === 0 && absorbed)) {
      return { ...resolved, fee: Math.round(pricedFee * 100) / 100, unverified: false };
    }
  }
  return resolved;
}

async function resolveKotDeliveryFeeFromQuote(
  order: any,
  orderId: string,
  branchId: string,
  orderType: "delivery" | "takeaway" | "dinein"
): Promise<KotDeliveryFeeBinding> {
  if (orderType !== "delivery") return { unverified: false };

  // Already bound (online payment, or a previous accept): reuse it.
  const bound = await findDeliveryFeeQuoteForOrder(orderId);
  const boundFee = Number(bound?.fee);

  if (Number.isFinite(boundFee) && boundFee > 0) {
    const boundThreshold = deliveryQuoteFreeDeliveryThresholdPaise(bound);
    return {
      fee: Math.round(boundFee * 100) / 100,
      ...(boundThreshold !== undefined
        ? { freeDeliveryThresholdPaise: boundThreshold }
        : {}),
      unverified: false,
    };
  }

  const quoteId =
    typeof order?.deliveryQuoteId === "string" && order.deliveryQuoteId.trim()
      ? order.deliveryQuoteId.trim()
      : null;
  if (!quoteId) {
    return {
      fee: 0,
      unverified: true,
      reason: "no deliveryQuoteId on the order — the courier fee could not be verified",
    };
  }

  try {
    const boundQuote = await bindDeliveryQuote({
      quoteId,
      orderId,
      uid: String(order?.customerId || order?.userId || ""),
      branchId,
      expiryMode: "orderCreated",
    });
    return {
      fee: boundQuote.fee,
      ...(boundQuote.freeDeliveryThresholdPaise !== undefined
        ? { freeDeliveryThresholdPaise: boundQuote.freeDeliveryThresholdPaise }
        : {}),
      unverified: false,
    };
  } catch (err: any) {
    return {
      fee: 0,
      unverified: true,
      reason: `delivery quote ${quoteId} rejected: ${err?.message || err}`,
    };
  }
}

/**
 * Resolve server-authoritative pricing BEFORE a KOT/COD payload is built.
 *
 * Online orders carry `pricing` stamped by createPaymentOrder / the webhook.
 * Legacy and COD orders may have only client-authored `totalAmount` / `total`.
 * The old builder fell back to those values, so a client could choose the cash
 * amount printed on the KOT. This resolver recomputes against the catalog when
 * `pricing` is absent and writes the result back; the builder then refuses to
 * emit a payload without server pricing at all.
 */
async function ensureAuthoritativeOrderPricing(
  order: any,
  orderId: string,
  branchId: string
): Promise<any> {
  const existing = order?.pricing;
  if (existing && Number.isFinite(Number(existing.grandTotal))) return order;

  const items = Array.isArray(order?.items) ? order.items : [];
  if (items.length === 0) {
    // #1/#2: item-less is a deterministic structural block, not a retryable
    // pricing failure — park `blocked_configuration` with no retry burn.
    throw new PetpoojaKotBlockedError(
      "OrderItem.details",
      `Order ${orderId} has no items — refusing KOT without authoritative pricing`,
      422
    );
  }
  // #2: a present-but-invalid quantity (fractional/zero/negative/non-numeric)
  // is likewise structural. Absent stays the legacy default of 1 (validated
  // identically by the formatter/financials on the pre-stamped path).
  for (const [itemIndex, item] of items.entries()) {
    const rawQuantity = (item as any)?.quantity;
    if (rawQuantity === undefined || rawQuantity === null) continue;
    const quantity = Number(rawQuantity);
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new PetpoojaKotBlockedError(
        `OrderItem.details[${itemIndex}].quantity`,
        `item "${(item as any)?.name ?? "(unnamed)"}" has an invalid item quantity — refusing KOT`,
        422
      );
    }
  }

  const orderType = kotOrderType(order);
  // Raw courier COST for the pricing engine only (it applies the free-delivery
  // threshold and records any subsidy in `split`). The customer-payable fee is
  // resolved by the caller AFTER this pricing is written — resolving it here
  // would override a free-delivery 0 with the courier quote.
  const courierQuote =
    orderType === "delivery"
      ? await resolveKotDeliveryFeeFromQuote(order, orderId, branchId, orderType)
      : undefined;

  const pricing = await calculateOrderPricing({
    // The engine resolves the authoritative catalog price; `price` is only the
    // validated line shape it expects. Product ids and quantities must be the
    // real order values, never fabricated.
    items: items.map((item: any) => ({
      id: String(item?.lineId || item?.id || item?.productId || ""),
      productId: String(item?.productId || item?.id || ""),
      name: String(item?.name || ""),
      price: lineUnitPrice(item),
      quantity: Number(item?.quantity) || 1,
      customizations: item?.customizations,
      // #19: mirror the catalog-selection merge above — legacy selectedAddons
      // are priced/deduped (by id, in the engine) alongside modifiers so the
      // repriced total and the resolved KOT lines reconcile.
      modifiers: [
        ...(Array.isArray(item?.modifiers) ? item.modifiers : []),
        ...(Array.isArray(item?.selectedAddons) ? item.selectedAddons : []),
      ],
    })),
    branchId,
    orderType,
    // R6/R6b: the fee is NEVER read off the order document (client-writable).
    // Only the courier quote bound to THIS order supplies the courier cost.
    // When no quote could be verified the cost is 0 and the caller flags the
    // order after pricing — the kitchen still cooks.
    serverDeliveryFee:
      orderType === "delivery" ? (courierQuote?.fee ?? 0) : undefined,
    // The SAME outlet threshold the quote carries, so the kitchen total and
    // the customer charge waive at the same basket. Absent on a legacy quote:
    // the engine keeps its documented Rs.300 default.
    ...(courierQuote?.freeDeliveryThresholdPaise !== undefined
      ? { freeDeliveryThresholdPaise: courierQuote.freeDeliveryThresholdPaise }
      : {}),
    couponCode: order?.couponCode,
    // Customer-scoped coupons (per-customer limits / customerScope) must be
    // evaluated against the ORDER's customer when an unpriced legacy/COD
    // order is repriced here; dropping it silently lost the discount and
    // inflated the KOT total above what the customer was charged.
    customerId:
      typeof order?.customerId === "string" && order.customerId.trim()
        ? order.customerId
        : typeof order?.userId === "string" && order.userId.trim()
          ? order.userId
          : null,
    // The client always sends zero points after D31–D33; never let a legacy
    // client payload re-introduce a redemption into a POS total.
    loyaltyPointsToRedeem: 0,
  });

  // Every money copy moves in ONE write (same rule as the razorpay re-price):
  // writing only `pricing` left `totals`, the flat mirrors and the draft receipt
  // quoting the old bill while the KOT/settlement readers saw the new one.
  const pricingFields = orderPricingFieldsOf(pricing);
  const existingPricing =
    existing && typeof existing === "object" ? (existing as Record<string, any>) : {};
  const existingTotals =
    order?.totals && typeof order.totals === "object" ? (order.totals as Record<string, any>) : {};
  const pricingPatch = {
    // Spread the existing maps first: promo/alias fields stamped at draft time
    // that the breakdown does not know about survive the re-price.
    pricing: { ...existingPricing, ...pricingFields.pricing },
    totals: { ...existingTotals, ...pricingFields.totals },
    subtotal: pricingFields.subtotal,
    tax: pricingFields.tax,
    deliveryFee: pricingFields.deliveryFee,
    total: pricingFields.total,
  };
  const receiptBase =
    order?.onlineDraftReceipt && typeof order.onlineDraftReceipt === "object"
      ? (order.onlineDraftReceipt as Record<string, unknown>)
      : undefined;
  const onlineDraftReceipt = receiptBase
    ? refreshedOnlineDraftReceipt(receiptBase, pricing)
    : undefined;

  await db
    .collection("orders")
    .doc(orderId)
    .set(
      {
        ...pricingPatch,
        ...(onlineDraftReceipt ? { onlineDraftReceipt } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

  return {
    ...order,
    ...pricingPatch,
    ...(onlineDraftReceipt ? { onlineDraftReceipt } : {}),
  };
}

export function formatPetpoojaOrderPayload(
  order: any,
  branch: any,
  resId: string,
  firestoreBranchId?: string,
  orderDocId?: string,
  /**
   * R6b: the courier fee the caller verified for THIS KOT (server-resolved).
   * Overrides `pricing.deliveryFee`; 0 is a real value (unverified quote) and
   * undefined means "not a delivery KOT — use the stored pricing".
   */
  kotDeliveryFee?: number,
  /**
   * M3: catalog-resolved POS lines (price, add-on ids/group ids, variation
   * identity). The push path ALWAYS supplies them; undefined only for
   * direct/fixture callers that have no catalog.
   */
  catalogLines?: PosCatalogLine[],
  /**
   * KOT-PHONE: the customer contact the caller resolved (server-side, via the
   * shared `core/dropContact`). The push path ALWAYS supplies it; undefined
   * only for fixture callers, which fall back to the order's own fields.
   */
  customerContact?: { phone: string; name?: string },
  /**
   * Vendor ruling 2026-11-02, used ONLY for LEGACY orders (no
   * `pricing.taxModel`) by DIRECT/FIXTURE callers — the push path passes
   * nothing. New exclusive-model orders (`taxModel: "exclusive"`, owner
   * decision 2026-12-16) always emit `tax_inclusive: false` with food GST
   * item_tax rows and 5% packaging GST, ignoring this option and the per-item
   * captured catalog flag. For legacy orders `taxInclusive` decides:
   *   - `true` (default, old inclusive menu): a line declares
   *     `tax_inclusive: true` and carries NO `item_tax` key; the bottom Tax
   *     block reports no food GST and `tax_total` counts only packaging GST.
   *   - `false` (legacy ex-GST order/fixture): lines carry `item_tax`, the Tax
   *     block carries FOOD GST, and GST is added on top of the line prices.
   * When omitted, the order's OWN persisted `pricing.taxInclusive` decides —
   * an explicit `false` means ex-GST, anything else (including absence) means
   * inclusive. The per-item catalog capture (`catalogLine.taxInclusive`) is
   * NEVER a source: a catalog flag flipped after payment must not restate a
   * paid ticket's tax model.
   */
  options?: { taxInclusive?: boolean }
) {
  const { orderType: fulfillment, paymentType } = resolveKotType(order);
  // #1: an item-less order can never be a KOT — including the reconciled
  // zero-total case below, where an empty order at ₹0 would otherwise look
  // "reconciled" and POST an empty ticket. Structural block, here and in
  // `ensureAuthoritativeOrderPricing` (the unpriced lane).
  if (!Array.isArray(order?.items) || order.items.length === 0) {
    throw new PetpoojaKotBlockedError(
      "OrderItem.details",
      `Order ${orderDocId || order?.id || "(unknown)"} has no items — refusing KOT without authoritative pricing`,
      422
    );
  }
  // Official V2.1.0 order_type is a letter code: H (home delivery),
  // P (parcel/takeaway), D (dine-in). Only that letter form is EMITTED - the
  // numeric 1/2/3 form is not part of the documented contract. `orderTypeLegacy`
  // exists only for internal branches in this builder.
  const orderTypeCode =
    fulfillment === "delivery" ? "H" : fulfillment === "takeaway" ? "P" : "D";
  const orderTypeLegacy = fulfillment === "delivery" ? "1" : fulfillment === "takeaway" ? "2" : "3";

  // Hoisted so each line can carry its own share of the tax: Petpooja expects
  // `item_tax[]` on the line, and a line's share can only be derived once the
  // order's tax total is known.
  //
  // POS-11: every money figure below comes from the SERVER catalog line price
  // (`catalogLinePrices`), never from the price written on the order document.
  const lineUnit = (item: any, index: number): number => {
    if (!catalogLines) return lineUnitPrice(item);
    const resolved = Number(catalogLines[index]?.unitPrice);
    if (!Number.isFinite(resolved) || resolved < 0) {
      throw new PetpoojaStructuralError([
        {
          field: `OrderItem.details[${index}].price`,
          reason: `item "${item?.name ?? "(unnamed)"}" has no server catalog price`,
        },
      ]);
    }
    return resolved;
  };
  const preItems = order.items || [];
  // Present quantities pass through verbatim (fractional/zero/negative/NaN
  // are then refused by `petpoojaFinancials`/`allocatePetpoojaTax` as typed
  // structural blocks); only an absent quantity keeps the legacy default 1.
  const lineQuantity = (item: any): number => {
    const raw = item?.quantity;
    return raw === undefined || raw === null ? 1 : Number(raw);
  };
  // Uniform typed refusal for every present-but-invalid quantity, before the
  // tax allocation reads weights (a negative weight would otherwise surface
  // as an allocation-input error instead of the quantity truth).
  for (const item of preItems) {
    const quantity = lineQuantity(item);
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new BlockedConfigurationError("BLOCKED_CONFIGURATION: invalid item quantity");
    }
  }
  const pricing = order?.pricing;
  // Owner decision 2026-12-16: new orders carry `pricing.taxModel ===
  // "exclusive"` — catalog prices are EX-GST, GST is added on food and on the
  // packaging fee, and every line declares tax_inclusive:false. Legacy orders
  // without the stamp (GST-inclusive menu) keep the old behaviour exactly.
  const exclusiveTaxModel = pricing?.taxModel === "exclusive";
  const preGst = Number(pricing?.gst) || 0;
  const packagingGst = exclusiveTaxModel ? Number(pricing?.packagingGst) || 0 : 0;
  const rawFoodGst = pricing?.foodGst;
  // Food GST is allocated across item_tax rows; packaging GST is NEVER spread
  // across lines (it is reported only in the Order pc_tax fields + tax_total).
  // Exclusive fallback when foodGst is absent: total GST - packagingGst.
  const foodGst = exclusiveTaxModel
    ? rawFoodGst !== undefined &&
      rawFoodGst !== null &&
      rawFoodGst !== "" &&
      Number.isFinite(Number(rawFoodGst))
      ? Number(rawFoodGst)
      : Math.max(0, preGst - packagingGst)
    : preGst;
  const branchTaxes = outletTaxes(branch);
  // Owner decision 2026-12-16 + audit finding (legacy/mixed classification): a
  // legacy order is GST-INCLUSIVE BY DEFINITION. Its tax model comes from the
  // order's OWN persisted stamp, never from the catalog flag captured today:
  // menu sync may have flipped `products.petpoojaTaxInclusive` after the
  // customer paid, and re-deriving a paid ticket from current catalog state
  // restated the same order as ex-GST (adding GST the customer was never
  // charged). So the classification, in order of authority:
  //   - a new exclusive-model order (pricing.taxModel === "exclusive") is
  //     always ex-GST for every line — the customer paid added GST;
  //   - a legacy order is ex-GST only when its persisted pricing EXPLICITLY
  //     says `pricing.taxInclusive === false` (the pre-stamp ex-GST fixture
  //     shape) or a direct caller passes an explicit answer (fixture/testing
  //     override, never the push path);
  //   - otherwise the legacy default holds: prices already contain GST and the
  //     lines assert no item_tax at all.
  // The per-line catalog `taxInclusive` flag is deliberately NOT a source.
  const orderTaxInclusive = (_index?: number): boolean => {
    if (exclusiveTaxModel) return false;
    if (typeof options?.taxInclusive === "boolean") return options.taxInclusive;
    if (typeof order?.pricing?.taxInclusive === "boolean") return order.pricing.taxInclusive;
    return true;
  };
  // Computed once so the mixed-basket guard, the line rows and the bottom Tax
  // block all read the SAME per-line answer.
  const lineTaxInclusiveByIndex: boolean[] = preItems.map((_item: any, index: number) =>
    orderTaxInclusive(index)
  );
  const anyExclusiveLine = lineTaxInclusiveByIndex.some((inclusive: boolean) => !inclusive);
  const anyInclusiveLine = lineTaxInclusiveByIndex.some((inclusive: boolean) => inclusive);
  // Mixed legacy basket guard: half the lines asserting an inclusive price and
  // half adding GST on top would make the food-GST allocation — and therefore
  // the KOT total — unprovable. Classification is order-wide today, so this
  // cannot fire; it stays as a hard structural fence so a future per-line
  // source (or a caller-built `catalogLines` mix) blocks with a clear reason
  // instead of silently mis-allocating GST across an inconsistent basket.
  if (anyExclusiveLine && anyInclusiveLine) {
    throw new PetpoojaStructuralError([
      {
        field: "OrderItem.details.tax_inclusive",
        reason:
          "mixed_tax_inclusive: this basket would send both GST-inclusive and ex-GST lines, so no single food-GST allocation can be true for every line — confirm the order's persisted pricing before relaying",
      },
    ]);
  }
  // Which captured outlet rows the FOOD GST may be split across. New
  // exclusive-model orders carry GST ADDED on top at a known 5% rate, so only
  // the captured rows that COMPOSE that rate may carry item_tax: an outlet
  // catalogue with CGST 2.5 + SGST 2.5 + a packing/service row at 18% must send
  // the 2.5/2.5 pair (or the single 5% row), never an even split across all
  // three (that asserted 6% of rate against a 5% amount, and put packing tax on
  // the food lines).
  //
  // Legacy ex-GST rows (explicitly stamped `pricing.taxInclusive: false`) try
  // the same selection against the rate their OWN GST computes to; a row set
  // that cannot compose it falls back to the historical even split instead of
  // blocking (a pre-stamp fixture's extracted GST is not a declared add-on
  // rate). New exclusive-model orders BLOCK instead — see the gap check below.
  const foodBaseWeights: number[] = preItems.map(
    (it: any, index: number) => lineUnit(it, index) * lineQuantity(it)
  );
  const taxableFoodBase = foodBaseWeights.reduce(
    (sum: number, weight: number) => sum + weight,
    0
  );
  let foodTaxRows = branchTaxes;
  let foodTaxWeights = branchTaxes.map(() => 1);
  let foodTaxRowGap: string | null = null;
  if (!anyExclusiveLine) {
    // No food GST is asserted at all (all-inclusive basket): no rows.
    foodTaxRows = [];
    foodTaxWeights = [];
  } else if (foodGst > 0 && branchTaxes.length > 0) {
    // Reuses the SAME subset search the sandbox runner gates on
    // (`resolveFoodGstTaxRows`), so an outlet catalogue is read identically on
    // the relay and production paths.
    const targetRatePct = exclusiveTaxModel
      ? PETPOOJA_FOOD_GST_RATE_PCT
      : taxableFoodBase > 0
        ? Math.round((foodGst / taxableFoodBase) * 100 * 100) / 100
        : 0;
    const resolved = resolveFoodGstTaxRows(branchTaxes, targetRatePct);
    if (resolved.gap === null) {
      foodTaxRows = resolved.rows;
      foodTaxWeights = foodGstRowWeights(resolved.rows);
    } else if (exclusiveTaxModel) {
      // A new-model ticket has no honest alternative: park instead of asserting
      // a rate the outlet cannot represent.
      foodTaxRows = resolved.rows;
      foodTaxWeights = foodGstRowWeights(resolved.rows);
      foodTaxRowGap = resolved.gap;
    }
  } else {
    // No food GST added (a zero-rated basket) or no captured catalogue at all
    // (the positive-GST guard below owns that refusal): no food rows.
    foodTaxRows = [];
    foodTaxWeights = [];
  }
  // R4b: the FOOD GST is divided across lines in EXACT integer paise (largest
  // remainder), so the Tax rows can be the literal sum of the serialized
  // item_tax amounts instead of an independently rounded figure. Packaging GST
  // is excluded from item_tax allocation.
  const itemGstAmounts = allocatePetpoojaTax(foodGst, foodBaseWeights);
  // Structural gaps (unverified POS ids) are collected for the WHOLE order and
  // thrown once, so an operator sees every problem in one refusal.
  const structuralGaps: PetpoojaStructuralGap[] = [];

  const orderItems = (order.items || []).map((item: any, itemIndex: number) => {
    // POS-11: catalog-derived unit price, not the order document's price.
    const unit = lineUnit(item, itemIndex);
    const qty = lineQuantity(item);
    // M3 + P1-J: when the caller resolved catalog lines (the push path ALWAYS
    // does), the POS ids, variation and add-on rows come from the CATALOG —
    // never from the line's own ids, which are client-written. An injected
    // `petpoojaItemId` / `meta.petpoojaItemId` / `itemId` is ignored outright.
    const catalogLine = catalogLines ? (catalogLines[itemIndex] as PosCatalogLine) : undefined;
    // #4 (formatter defence): a resolved line whose tax flag is PRESENT but
    // not a boolean (null/undecodable, cast through by a caller) parks
    // structurally. The flag is not a classification source any more (the
    // order's persisted pricing decides), but an undecodable capture is still
    // an outlet-data fault an operator has to fix — silently ignoring it hid
    // a broken menu sync. The push path's resolver already gaps this at the
    // catalog doc; this keeps direct formatter callers honest too.
    if (
      !exclusiveTaxModel &&
      catalogLine &&
      "taxInclusive" in catalogLine &&
      (catalogLine as any).taxInclusive !== undefined &&
      typeof (catalogLine as any).taxInclusive !== "boolean"
    ) {
      structuralGaps.push({
        field: `OrderItem.details[${itemIndex}].tax_inclusive`,
        reason: `tax_inclusive_undecodable: item "${item?.name ?? "(unnamed)"}" carries an invalid taxInclusive flag on its resolved POS line — refusing to assume tax-inclusive pricing`,
      });
    }
    const itemPosId = catalogLine
      ? catalogLine.variation?.posItemId || catalogLine.posItemId || ""
      : legacyLinePosItemId(item, firestoreBranchId);
    if (itemPosId === "") {
      structuralGaps.push({
        field: `OrderItem.details[${itemIndex}].id`,
        reason: `item "${item?.name ?? "(unnamed)"}" has no verified Petpooja item id (no menu-sync mapping)`,
      });
    }

    // R4b: NEVER fabricate an id. An add-on goes out only with the POS's own
    // addon id and numeric group id; the old `mod.id || "addon"` +
    // `Number(...) || 0` fallbacks invented both.
    // M3: with a resolved catalog line, the ids/group/price ADD come from the
    // catalog option; the client's modifier is only the selection key.
    // Legacy fixture path only (the push path always supplies catalog lines):
    // modifiers and legacy selectedAddons merged, deduped by POS/local id.
    const rawAddons: any[] = [];
    {
      const seenLegacyAddonKeys = new Set<string>();
      for (const mod of [
        ...(Array.isArray(item.modifiers) ? item.modifiers : []),
        ...(Array.isArray(item.selectedAddons) ? item.selectedAddons : []),
      ]) {
        const key = String(
          mod?.petpoojaItemId ?? mod?.petpoojaAddonId ?? mod?.petpoojaOptionId ?? mod?.id ?? mod?.optionId ?? mod?.name ?? ""
        ).trim();
        if (key !== "") {
          if (seenLegacyAddonKeys.has(key)) continue;
          seenLegacyAddonKeys.add(key);
        }
        rawAddons.push(mod);
      }
    }
    const addons = catalogLine
      ? catalogLine.addons.map((addon) => ({
          id: addon.posId,
          name: sanitizePrintedText(addon.name, PRINTED_NAME_MAX),
          group_name: sanitizePrintedText(addon.groupName, PRINTED_GROUP_MAX) || "Addons",
          price: money(addon.price),
          // The vendor sample types group_id as an integer, not a string.
          group_id: addon.posGroupId,
          quantity: "1",
        }))
      : rawAddons.map((mod: any) => {
          const addonId = firstPosId([mod?.petpoojaItemId, mod?.petpoojaAddonId, mod?.petpoojaOptionId]);
          const groupIdRaw = mod?.petpoojaGroupId ?? mod?.petpoojaGroup_id ?? mod?.posGroupId;
          const groupId = Number(groupIdRaw);
          const groupVerified =
            groupIdRaw !== undefined &&
            groupIdRaw !== null &&
            groupIdRaw !== "" &&
            Number.isInteger(groupId) &&
            groupId > 0;
          if (!addonId) {
            structuralGaps.push({
              field: `OrderItem.details[${itemIndex}].AddonItem.details[].id`,
              reason: `add-on "${mod?.name ?? "(unnamed)"}" has no verified Petpooja addon id`,
            });
          }
          if (!groupVerified) {
            structuralGaps.push({
              field: `OrderItem.details[${itemIndex}].AddonItem.details[].group_id`,
              reason: `add-on "${mod?.name ?? "(unnamed)"}" has no verified Petpooja group id`,
            });
          }
          return {
            id: addonId,
            name: sanitizePrintedText(mod.name, PRINTED_NAME_MAX),
            group_name: sanitizePrintedText(mod.groupName || mod.group_name, PRINTED_GROUP_MAX) || "Addons",
            // CartModifier carries `priceDelta`; `price` is the legacy spelling.
            price: money(mod.price ?? mod.priceDelta ?? 0),
            // The vendor sample types group_id as an integer, not a string.
            group_id: groupVerified ? groupId : 0,
            quantity: "1",
          };
        });

    // M3: a variation comes from the catalog. Without a resolved catalog line,
    // keep the legacy behaviour (verified explicit POS fields only).
    let variationId: string;
    let variationName: string;
    let lineName: string;
    if (catalogLine) {
      variationId = catalogLine.variation?.posVariationId || "";
      variationName = sanitizePrintedText(catalogLine.variation?.name, PRINTED_NAME_MAX);
      // #19: the printed name is the CATALOG name (plus the catalog variation
      // label where available) — never the client-written item name, which
      // could dress a cheap catalog item in a premium label. A catalog line
      // with no name parks the order rather than printing `undefined (...)`.
      const catalogLineName = sanitizePrintedText(catalogLine.name, PRINTED_NAME_MAX);
      if (catalogLineName === "") {
        structuralGaps.push({
          field: `OrderItem.details[${itemIndex}].name`,
          reason: `item "${item?.name ?? "(unnamed)"}" has no catalog name on its resolved POS line — refusing to print the order document's name`,
        });
        lineName = "";
      } else {
        // Re-cap the COMPOSED line: catalog name and variation label are each
        // capped individually, so their sum could exceed the ticket width.
        lineName =
          catalogLine.variation && variationName !== ""
            ? sanitizePrintedText(`${catalogLineName} (${variationName})`, PRINTED_NAME_MAX)
            : catalogLineName;
      }
    } else {
      // R4b: a variation without a verified POS id cannot be matched by the POS;
      // sending the local name/id would print the wrong dish.
      variationId = firstPosId([item.petpoojaVariationId, item.posVariationId]);
      variationName = sanitizePrintedText(item.petpoojaVariationName || item.variationName || "", PRINTED_NAME_MAX);
      if (variationName && !variationId) {
        structuralGaps.push({
          field: `OrderItem.details[${itemIndex}].variation_id`,
          reason: `item "${item?.name ?? "(unnamed)"}" carries variation "${variationName}" without a verified Petpooja variation id`,
        });
      }
      lineName = sanitizePrintedText(item.name, PRINTED_NAME_MAX);
      if (lineName === "") {
        structuralGaps.push({
          field: `OrderItem.details[${itemIndex}].name`,
          reason: `item at index ${itemIndex} has no name to print — the vendor requires a line name`,
        });
      }
    }

    // Each line's share of FOOD GST (packaging GST is never allocated across
    // lines), split across the SELECTED food rows — rate-weighted (a 2.5/2.5
    // pair is 50/50, a single 5 row takes all) and exact in integer paise, so
    // no unrelated 18% packing row can ever carry food tax. Legacy rows keep
    // their historical even split.
    const lineGst = itemGstAmounts[itemIndex] ?? 0;
    const lineTaxSplit = foodTaxRows.length
      ? allocatePetpoojaTax(lineGst, foodTaxWeights)
      : [];
    // Vendor ruling 2026-11-02: for a tax-INCLUSIVE line "item_tax should not be
    // calculated and avoided in the orderitem object for such items" — the key
    // is OMITTED (not an empty array), so no food GST is asserted for a price
    // that already contains it. An EXCLUSIVE line keeps its item_tax rows.
    const lineTaxInclusive = lineTaxInclusiveByIndex[itemIndex];

    return {
      id: itemPosId,
      name: lineName,
      // R4 (internal) + vendor ruling 2026-11-02: the flag now states the truth
      // for THIS line, and the tax shape follows it.
      tax_inclusive: lineTaxInclusive,
      gst_liability: "restaurant",
      ...(lineTaxInclusive
        ? {}
        : {
            item_tax: foodTaxRows.map((t, taxIndex) => ({
              id: t.id,
              name: sanitizePrintedText(t.name, PRINTED_GROUP_MAX),
              tax_percentage: String(t.rate),
              amount: money(lineTaxSplit[taxIndex] ?? 0),
            })),
          }),
      // No per-line discount exists in this order model; order-level discounts
      // travel as `discount_type` + `discount_total`. The vendor sample defines
      // `final_price = price - item_discount` — a UNIT figure, not the line
      // total. The old line-total form broke that invariant for qty > 1.
      item_discount: money(0),
      price: money(unit),
      final_price: money(unit),
      quantity: String(qty),
      description: joinPrintedInstructions(
        item.fulfillmentInstructions,
        item.notes,
        item.specialInstructions
      ),
      variation_name: variationId ? variationName : "",
      variation_id: variationId,
      AddonItem: { details: addons },
    };
  });

  if (structuralGaps.length > 0) {
    throw new PetpoojaStructuralError(structuralGaps);
  }

  if (!pricing || !Number.isFinite(Number(pricing.grandTotal))) {
    // #2: deterministic pre-POST refusal — typed structural block (422 kept
    // for direct callers), so orderPush parks it without a retry burn.
    throw new PetpoojaKotBlockedError(
      "Order.details.total",
      `Order ${orderDocId || order?.id || "(unknown)"} has no server-authoritative pricing — refusing KOT instead of using client totals`,
      422
    );
  }
  // Every money field comes from the server-stamped pricing object. Legacy
  // `order.taxAmount` / `order.totalAmount` / `order.total` are client-writable
  // and must never decide a KOT total or COD cash amount.
  // POS-11/R4b: a positive FOOD GST with NO captured tax rows would print a
  // tax_total the Tax[] section cannot explain — the vendor's own consistency
  // rule. Block instead of emitting an empty tax split. Only meaningful for an
  // EXCLUSIVE menu: an inclusive line carries no item_tax at all. Packaging GST
  // is reported on the Order (pc_tax) and never needs item-tax rows.
  if (anyExclusiveLine && foodGst > 0 && branchTaxes.length === 0) {
    throw new PetpoojaStructuralError([
      {
        field: "Tax.details",
        reason:
          "positive order GST has no matched tax rows — capture the outlet's tax catalogue before relaying",
      },
    ]);
  }
  // An exclusive order whose captured catalogue cannot compose the 5% food
  // rate (no row, or no subset, summing to it) is a STRUCTURAL gap: the only
  // alternatives would be an even split across unrelated rates (asserting a
  // percentage the amounts do not follow) or dropping food GST from the ticket.
  // Both print a wrong tax block, so the order parks for the vendor/operator.
  if (foodTaxRowGap) {
    throw new PetpoojaStructuralError([
      {
        field: "Tax.details",
        reason: `food_gst_rows_unrepresentable: ${foodTaxRowGap}`,
      },
    ]);
  }
  // R6b: the caller's verified courier fee wins; the stored value is only a
  // fallback for callers that did not resolve one (non-delivery never does).
  const isDelivery = orderTypeLegacy === "1";
  // A takeaway/dine-in order is not delivered by anyone, so no delivery charge
  // is owed. Keeping a stale stored fee in `delivery_charges` while omitting it
  // from `total` is exactly the mismatch the vendor rejected on 2026-11-02.
  const deliveryFee = !isDelivery
    ? 0
    : kotDeliveryFee !== undefined
      ? Math.round(Number(kotDeliveryFee) * 100) / 100
      : Number(pricing.deliveryFee) || 0;
  const packagingFee = Number(pricing.packagingFee) || 0;
  const packagingGstPercentage =
    packagingFee > 0 && packagingGst > 0
      ? String(round2((packagingGst / packagingFee) * 100))
      : "0";
  const discountAmount = Number(pricing.discount) || 0;
  const loyaltyDiscount = Number(pricing.loyaltyDiscount) || 0;
  const grandTotal = Number(pricing.grandTotal);

  // Petpooja's binding 2 November 2026 ruling: `total` is what the CUSTOMER
  // pays for this order — delivery_charges and packing_charges (and any GST on
  // them) ARE included. `enable_delivery` still says who delivers (0 for a
  // third-party courier, 1 for our own rider). GST is ADDED on top for new
  // exclusive-model orders (food GST + packaging GST); legacy inclusive prices
  // already contain food GST.
  const restaurantDelivery =
    isDelivery && String(order?.dispatchType || "") === "manual_branch_terminal";
  // Charge GST = packaging GST (owner decision 2026-12-16: 5% on the packaging
  // fee). Delivery stays untaxed (`dc_tax_percentage` is always "0"). Threaded
  // as one number so total, tax_total and the pc detail rows cannot drift.
  const chargeTax = packagingGst;
  const financials = petpoojaFinancials({
    items: orderItems,
    // Both the coupon discount and the coin (loyalty) discount reduce the amount
    // due, so the POS total reconciles to the customer total.
    discount: discountAmount + loyaltyDiscount,
    packagingFee,
    deliveryFee,
    customerTotal: grandTotal,
    isDelivery,
    restaurantDelivery,
    paymentType,
    // Vendor ruling: an inclusive line carries NO item_tax, so summing the
    // lines already yields only the EXCLUSIVE lines' food GST. `taxIncluded:
    // false` therefore means "add whatever item_tax the lines actually carry",
    // which is 0 for an all-inclusive order and the food GST for a mixed or
    // exclusive one — never a double-add.
    taxIncluded: false,
    chargeTax,
  });

  // The ticket must collect exactly what the customer was charged (or owes on
  // COD). A mismatch is an alarm, not a block: legacy/fixture rows legitimately
  // carry a total the component sum cannot reconstruct, and refusing to print
  // would strand a real order. The free-delivery fare bug is fixed at its
  // source (resolveKotDeliveryFee now relays pricing.deliveryFee), so this
  // catches any future drift without taking the kitchen offline.
  if (Number.isFinite(grandTotal) && grandTotal >= 0) {
    const kotTotalPaise = Math.round(Number(financials.total) * 100);
    const customerTotalPaise = Math.round(grandTotal * 100);
    if (kotTotalPaise !== customerTotalPaise) {
      console.error("[Petpooja] KOT total does not reconcile to the customer total", {
        orderId: order?.id,
        kotTotalPaise,
        customerTotalPaise,
      });
    }
  }

  // Normalized (never invented) contact + the clock fields Save Order marks
  // required. Table number rides along whenever the order carries one —
  // dine-in KOTs are useless to the floor without it.
  //
  // KOT-PHONE: a real customer-app order has NO `customerPhone` and empty
  // `contactPhone` strings, so the old three-field read relayed `phone: ""`.
  // The caller now resolves the contact through the shared
  // `core/dropContact` (order fields → verified Auth profile); this builder only
  // normalises what it is given. Fixture callers that pass nothing keep the
  // legacy order-field read.
  const customerPhone = customerContact
    ? normalizeCustomerPhone(customerContact.phone)
    : normalizeCustomerPhone(
        order.customerPhone ||
          order.customer?.phone ||
          order.address?.contactPhone ||
          order.deliveryAddress?.contactPhone
      );
  const { preorderDate, preorderTime, createdOn } = petpoojaClock();
  const tableNo = sanitizePrintedText(order.tableNumber, PRINTED_TABLE_MAX);

  // ---------------------------------------------------------------------------
  // STRUCTURE IS LOCKED TO THE VENDOR'S OWN SAMPLE (2026-10-26).
  //
  // Petpooja rejected the five sandbox test orders as structurally wrong and
  // sent back the exact body they accept. The whole envelope is:
  //
  //   {
  //     app_key, app_secret, access_token,
  //     orderinfo: {
  //       OrderInfo: { Restaurant, Customer, Order, OrderItem, Tax },
  //       udid: "",
  //       device_type: "Web"
  //     }
  //   }
  //
  // Differences from what this builder used to emit, all of them vendor-driven:
  //   - `udid` / `device_type` belong INSIDE `orderinfo`, not at the root.
  //   - There is no `Discount` member (discounts are the two Order scalars).
  //   - No legacy duplicate members under `orderinfo` (Order/Customer/...);
  //     the POS parser expects every sibling to be `OrderInfo`/`udid`/
  //     `device_type`.
  //   - `final_price` is a UNIT figure (`price - item_discount`), never the
  //     line total.
  //   - `Tax[].price` is the numeric percentage ("2.5"), not "2.5%".
  //   - `enable_delivery`, `min_prep_time`, `urgent_time`, `group_id` are
  //     NUMBERS; `no_of_persons`, `collect_cash`, `otp` are strings.
  //   - Order carries `sc_tax_amount`, `dc_tax_amount`, `pc_tax_amount`,
  //     `dc_gst_details`, `pc_gst_details`, `ondc_bap`, `urgent_order`,
  //     `urgent_time`, `no_of_persons`, `description`, `collect_cash`, `otp`.
  // ---------------------------------------------------------------------------
  const restaurantDetails = {
    // The authoritative restaurant identifier in this contract. Fail-closed:
    // this is the verified branch.petpoojaStoreId, never a guess.
    restID: resId,
    res_name: sanitizePrintedText(branch?.name, PRINTED_NAME_MAX) || "Burgonomics",
    address: sanitizePrintedText(branch?.address, PRINTED_ADDRESS_MAX),
    contact_information: sanitizePrintedText(branch?.phone, PRINTED_TABLE_MAX),
  };

  // The delivery app saves the address at `deliveryAddress` (line1/line2/
  // landmark/city/state/pincode, usually WITHOUT a `full`); counter/legacy
  // orders at `address.street`. Compose from the present components (full
  // wins when stored) so the rider never gets a KOT with a truncated address.
  // Never invent a component. Delivery-only: a takeaway/dine-in ticket
  // carries no customer address at all.
  const isDeliveryOrder = fulfillment === "delivery";
  const customerAddress =
    orderTypeLegacy === "1"
      ? composeCustomerAddress(order.deliveryAddress) ||
        composeCustomerAddress(order.address) ||
        sanitizePrintedText(order.customerAddress, PRINTED_ADDRESS_MAX)
      : "";

  const customerLat = order.deliveryAddress?.lat ?? order.address?.lat;
  const customerLng = order.deliveryAddress?.lng ?? order.address?.lng;
  const customerDetails = {
    name: sanitizePrintedText(
      pickPrintedText(
        order.customerName,
        customerContact?.name,
        order.customer?.name,
        order.address?.contactName,
        order.deliveryAddress?.contactName
      ) || "Customer",
      PRINTED_NAME_MAX
    ),
    phone: customerPhone,
    address: customerAddress,
    // #19 PII minimization: email + coordinates are delivery-only data, like
    // the address above. A takeaway/dine-in ticket must not over-send them to
    // the POS. Name/phone stay (the kitchen/counter still needs to call back).
    email: isDeliveryOrder
      ? sanitizePrintedText(order.customerEmail || order.customer?.email || "", PRINTED_CONTACT_MAX)
      : "",
    latitude:
      isDeliveryOrder && customerLat !== undefined && customerLat !== null
        ? sanitizePrintedText(customerLat, PRINTED_TABLE_MAX)
        : "",
    longitude:
      isDeliveryOrder && customerLng !== undefined && customerLng !== null
        ? sanitizePrintedText(customerLng, PRINTED_TABLE_MAX)
        : "",
  };

  // `no_of_persons` is a documented STRING of digits on the wire. Coerce any
  // client-written shape (text, negatives, fractions, huge numbers) to a
  // clamped non-negative integer instead of relaying it verbatim.
  const rawNoOfPersons = Number(order.guestCount ?? order.noOfPersons ?? 0);
  const noOfPersons = Number.isFinite(rawNoOfPersons)
    ? Math.min(99, Math.max(0, Math.trunc(rawNoOfPersons)))
    : 0;
  // MIN_PREP_TIME: an explicit order value wins, then the branch's kitchen
  // prep time. Branch documents are heterogeneous: production
  // `branches/hl-road` stores it as `prepTimeMinutes`, while others use
  // `defaultPrepTimeMinutes` — read both (nullish-first) instead of sending 0
  // just because the outlet used the other spelling.
  const prepTimeMinutes = Number(
    order.prepTimeMinutes ??
      branch?.defaultPrepTimeMinutes ??
      branch?.prepTimeMinutes ??
      0
  );

  const orderDetails = {
    // `orderID` is the CLIENT reference the POS echoes in its order-status
    // callback, and our webhook resolves it with `orders/{orderID}`. It must
    // therefore be the Firestore document id, not the decorative order number.
    orderID: orderDocId || order.id || order.orderNumber || "",
    preorder_date: preorderDate,
    preorder_time: preorderTime,
    service_charge: money(0),
    sc_tax_amount: money(0),
    delivery_charges: money(deliveryFee),
    // Delivery stays untaxed (owner decision 2026-12-16: GST on packaging only).
    dc_tax_percentage: "0",
    dc_tax_amount: money(0),
    dc_gst_details: [
      { gst_liable: "restaurant", amount: money(0) },
    ],
    packing_charges: money(packagingFee),
    // Packaging carries 5% GST in the new exclusive model (legacy rows keep 0).
    pc_tax_amount: money(packagingGst),
    pc_tax_percentage: packagingGstPercentage,
    pc_gst_details: [
      { gst_liable: "restaurant", amount: money(packagingGst) },
    ],
    // Documented letter code: H (home delivery), P (parcel/takeaway), D (dine-in).
    order_type: orderTypeCode,
    // Not an ONDC order.
    ondc_bap: "",
    // advanced_order "N" = immediate order (we never schedule), so preorder_*
    // describe "now", never a fake slot.
    advanced_order: "N",
    urgent_order: false,
    urgent_time: 0,
    // Petpooja accepts COD / CARD / ONLINE only.
    payment_type: paymentType,
    table_no: tableNo,
    no_of_persons: String(noOfPersons),
    // ONE order discount: coupon + Grill-Coins, exactly the figure
    // `petpoojaFinancials` subtracted to compute `total` and `collect_cash`.
    // Re-reading `pricing.discount` here reported a SMALLER discount than the
    // total it collected (a ₹50 ticket discount against an ₹80-reduced total)
    // and broke the till/settlement reconciliation on every coin order.
    discount_total: financials.discountTotal,
    // Petpooja 2 Nov 2026: `total_tax` carries only tax that was actually
    // ADDED — food GST for an exclusive menu PLUS the 5% packaging GST
    // (`pricing.packagingGst`; delivery untaxed). An inclusive line asserts no
    // item_tax, so its included tax is not repeated here. Bottom Tax rows stay
    // FOOD GST only (the exact sum of item_tax), as the vendor ruling requires.
    tax_total: financials.taxTotal,
    // Discounts are sent as discount_type + discount_total (spec §8).
    discount_type: "F",
    // Petpooja 2 Nov 2026 (binding): `total` is what is collected for this
    // order — item amounts less discount, plus packing, plus delivery, plus
    // any GST on those charges. `collect_cash` equals it on COD.
    total: financials.total,
    // #19: both server order writers persist the customer's instructions as
    // `fulfillmentInstructions`, but cooking/allergy `notes` can coexist with
    // it — join every distinct non-empty source instead of dropping all but
    // the first.
    description: appendItemNotesToOrderDescription(
      joinPrintedInstructions(
        order.fulfillmentInstructions,
        order.notes,
        order.specialInstructions
      ),
      orderItems.map((line: any) => ({
        name: line.name,
        quantity: line.quantity,
        note: line.description,
      }))
    ),
    created_on: createdOn,
    // Documented contract: 1 only when the restaurant's own rider delivers
    // (0 for a third-party courier, so it cannot touch delivery statuses).
    enable_delivery: financials.enable_delivery,
    min_prep_time: Number.isFinite(prepTimeMinutes) && prepTimeMinutes > 0 ? prepTimeMinutes : 0,
    // The POS reads the URL it POSTs order-status updates (Accept / Food Ready
    // / Reject) from Order.details.
    callback_url: getCallbackUrl(),
    // Vendor ruling: on COD this EQUALS `total` exactly (same 2dp string);
    // prepaid online collects nothing at the door.
    collect_cash: financials.collect_cash,
    // Deliberately empty: the delivery OTP is the customer/rider verification
    // secret and must not be printed on a kitchen ticket.
    otp: "",
  };

  // Official Tax[] shape: id / title / type / price / tax / restaurant_liable_amt.
  // The ids must name rows that exist on the outlet. `price` is the numeric
  // percentage, matching the vendor sample (not "2.5%").
  //
  // Petpooja 2 Nov 2026 ruling: "The Tax object at the bottom should only
  // include the FOOD GST." For a tax-INCLUSIVE order no food GST is added at
  // all (the lines omit item_tax), so the block is emitted with an EMPTY
  // `details: []` — the key the vendor's schema requires stays present and
  // valid while asserting no food tax. An EXCLUSIVE order keeps the rows that
  // actually carry food GST (`foodTaxRows` — the selected 5% subset, never an
  // unrelated packing/service row), each the EXACT sum of its serialized
  // item_tax amounts (R4b). A zero-food-GST basket therefore reports no rows.
  const taxDetails = anyExclusiveLine
    ? foodTaxRows.map((t) => {
        const rowTotal = sumPetpoojaItemTax(orderItems, t.id);
        return {
          id: t.id,
          title: sanitizePrintedText(t.name, PRINTED_GROUP_MAX),
          type: "P",
          price: String(t.rate),
          tax: money(rowTotal),
          restaurant_liable_amt: money(rowTotal),
        };
      })
    : [];

  return {
    orderinfo: {
      OrderInfo: {
        Restaurant: { details: restaurantDetails },
        Customer: { details: customerDetails },
        Order: { details: orderDetails },
        OrderItem: { details: orderItems },
        Tax: { details: taxDetails },
      },
      // Vendor sample: both are siblings of OrderInfo, inside the `orderinfo`
      // envelope. They used to be emitted at the ROOT, where the POS ignores
      // them.
      udid: "",
      device_type: "Web",
    },
  };
}

const recentBusyPushes = new Map<string, number>();

export function wasPushDeferredBusy(orderId: string): boolean {
  const ts = recentBusyPushes.get(orderId);
  if (!ts) return false;
  if (Date.now() - ts > 60_000) {
    recentBusyPushes.delete(orderId);
    return false;
  }
  return true;
}

// The cash / paid-counter-UPI classification predicates live in
// `payments/posSyncQueue` (imported above, `isCashOrPayAtStoreOrder`
// re-exported): `orders/orderStatus` needs the identical classification to
// durably queue the accept transition in its own transaction, and it cannot
// import this module (this module imports the completed-status family from
// orderStatus).

/** Statuses that never warrant a KOT even as a first departure from PLACED. */
function statusCodeOf(order: any): string {
  return String(
    typeof order?.status === "object" ? order?.status?.code ?? "" : order?.status ?? ""
  )
    .trim()
    .toUpperCase();
}

/**
 * Manual-push kitchen admission (#7): may a STAFF caller (the caller-present
 * `POST /petpooja/pushOrder` lane, and the staff-retry inline push) print this
 * order's KOT right now?
 *
 * The server lanes are admitted upstream — the capture confirm writes the
 * `paymentChannel: "razorpay"` marker and the durable queue stamp atomically,
 * server cash is born with `paymentChannel: "cash"`, the accept trigger only
 * fires after the KDS bump's own admission gate, and the scheduler only retries
 * rows already queued by one of those lanes. A manual caller, by contrast, can
 * name ANY order by id at ANY lifecycle point, so the fresh claim snapshot must
 * re-verify admission before anything is claimed or written:
 *
 *   - a server payment marker (`razorpay` capture, or server `cash`) admits at
 *     any status — those orders are born admitted;
 *   - the walk-in counter stream (`requiresServerCaptureForKitchen` false, no
 *     server cash marker) admits only AFTER staff acceptance (first departure
 *     from PLACED) with a settled tender: a paid counter-UPI walk-in
 *     (`isPaidCounterUpiWalkIn`) or a cash tender rung up at the counter;
 *   - the gateway-required lane admits only the same staff-accepted cash tender
 *     (the `isCashKotAcceptTransition` lane): a PLACED online draft or a PLACED
 *     cash order that staff have not accepted yet prints NO ticket — a later
 *     payment confirm or staff acceptance queues it normally, because this
 *     refusal writes nothing.
 */
export function isKitchenAdmittedForManualKotPush(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (hasServerPaymentChannel(order)) return true;
  const code = statusCodeOf(order);
  const accepted = code !== "" && code !== "PLACED" && code !== "PENDING";
  // Pre-marker capture-era online orders are queue-admitted; the manual retry
  // surface must be able to repair them too (same server-owned capture proof).
  if (accepted && isLegacyCapturedOnlineOrder(order)) return true;
  if (!requiresServerCaptureForKitchen(order)) {
    if (hasServerCashChannel(order)) return true;
    return (
      accepted &&
      (isPaidCounterUpiWalkIn(order) || isCashOrPayAtStoreOrder(order))
    );
  }
  return accepted && isCashOrPayAtStoreOrder(order);
}

/**
 * Kitchen admission for the DURABLE QUEUE and the caller-less scheduler lane
 * (`queueOrderForPetpoojaRetry` / `retryPendingPetpoojaOrdersWorker`).
 *
 * The manual predicate above is the baseline (server `razorpay`/`cash`
 * markers, staff-accepted cash, paid accepted walk-ins). One legacy
 * carve-out is added for pre-marker captures: a non-walk-in order carrying a
 * captured/paid payment status (`hasCapturedPayment`, whose status fields are
 * server-owned in firestore.rules) was admitted by a trusted confirm lane
 * before the `paymentChannel` marker existed, and queueing/retrying it must
 * not strand a paid ticket. The walk-in stream gets NO carve-out: its
 * admission is acceptance-based and the manual predicate already judged it.
 * A PLACED unpaid draft (pending status, no marker, no capture) fails both
 * arms, so it can never enter `pending_retry` and be pushed caller-less.
 */
export function isKitchenAdmittedForKotQueue(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (isKitchenAdmittedForManualKotPush(order)) return true;
  if (order?.customerId === "cust_walkin") return false;
  return hasCapturedPayment(order);
}

/** Typed 409 refusal for {@link isKitchenAdmittedForManualKotPush} failures. */
export function assertKitchenAdmittedForManualKotPush(order: any): void {
  if (isKitchenAdmittedForManualKotPush(order)) return;
  throw serviceError(
    "ORDER_NOT_PAID",
    "This order has no server-confirmed payment or staff acceptance, so a manual KOT push cannot print it. Confirm the payment or accept the order first.",
    409
  );
}

/**
 * Canonical terminal codes: the ONE completed family (orderStatus.ts), plus the
 * cancellation spellings this repository also stores.
 */
export function deriveTerminalStatusCodes(
  completedCodes: ReadonlySet<string> = COMPLETED_STATUS_CODES
): ReadonlySet<string> {
  return new Set<string>([
    // CANCELLED: orderStatus.ts cancelled meta. CANCELED: the alias read by
    // payments/routeTransfers.ts (isOrderTerminalForRouteTransfer) and
    // razorpay.service.ts:388.
    "CANCELLED",
    "CANCELED",
    // DELIVERED / COMPLETED (dine-in delivered) / PICKED_UP (takeaway
    // delivered) come from the shared set — never re-list them here.
    ...completedCodes,
  ]);
}

export const TERMINAL_STATUS_CODES: ReadonlySet<string> = Object.freeze(
  deriveTerminalStatusCodes()
);

/** Kinds that mean the order is closed (never "in_progress"/"upcoming"). */
const TERMINAL_STATUS_KINDS = new Set(["cancelled", "completed"]);

/**
 * Astra Finding 3 — is this order closed, so no KOT may ever be sent for it?
 *
 * Deliberately NOT a flag-only test: a structured status can arrive with the
 * delivered/completed code and kind but no `terminal` flag, and the legacy
 * vocabulary writes `{kind:"completed"}` alone. Non-terminal live states
 * (READY_TO_SERVE, READY_FOR_PICKUP, OUT_FOR_DELIVERY, PREPARING) must stay
 * sendable, so only the code/kind/flag facts below count.
 */
export function isCancelledOrTerminal(order: any): boolean {
  if (TERMINAL_STATUS_CODES.has(statusCodeOf(order))) return true;
  if (order?.status?.terminal === true) return true;
  const kind = String(order?.status?.kind ?? "").trim().toLowerCase();
  return TERMINAL_STATUS_KINDS.has(kind);
}

/** Static operator-facing reason for a terminal retry row that was retired. */
const TERMINAL_ORDER_RETIRED_REASON =
  "Order became terminal (cancelled/delivered) before its KOT was sent — retired as not_applicable instead of sending a ticket for a closed order";

/**
 * Astra F3: the retirement patch for an HONEST, never-sent terminal order.
 *
 * Callers must only apply this when nothing was ever sent for the order (no
 * acceptance marker and no unknown prior send claim). It therefore never writes
 * `synced` — that would assert a KOT exists — and it does not burn the retry
 * budget or set `kotSyncFailed`, because a closed order owes no manual entry.
 */
export function terminalOrderRetirementPatch(): Record<string, any> {
  return {
    petpoojaStatus: "not_applicable",
    petpoojaSyncStatus: "not_applicable",
    lastPetpoojaError: TERMINAL_ORDER_RETIRED_REASON,
    petpoojaClaimedAt: null,
    petpoojaPushClaimedAt: null,
    petpoojaNextRetryAtMs: null,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * True when this row has PROVEN POS delivery recorded (an acceptance id, an
 * id-less acceptance, `synced`, or an existing reconciliation park). These are
 * facts about what the POS KNOWS, so they must be preserved exactly — never
 * rewritten as `not_applicable`, `failed`, or a new quarantine.
 */
export function hasRecordedPosAcceptance(order: any): boolean {
  if (order?.petpoojaOrderId || order?.petpoojaAcceptedNoId) return true;
  if (order?.petpoojaStatus === "synced") return true;
  if (order?.petpoojaStatus === "reconciliation_required") return true;
  if (order?.petpoojaSyncStatus === "reconciliation_required") return true;
  if (order?.petpoojaAmbiguousProcessing === true) return true;
  return false;
}

/**
 * POS statuses that already RECORD an outcome (an acceptance, a deliberate
 * reconciliation park, a configuration block, a dead-letter, or "no ticket
 * owed"). A repair must never rewrite any of these: they are operator-visible
 * decisions, not bookkeeping gaps.
 */
const ACCEPTANCE_SETTLED_STATUSES: ReadonlySet<string> = new Set([
  "synced",
  "accepted_unconfirmed",
  "reconciliation_required",
  "blocked_configuration",
  "pending_configuration",
  "failed",
  "not_applicable",
]);

/**
 * W2-R6-F1 — self-healing repair for an ACCEPTANCE MARKER that disagrees with
 * the recorded status.
 *
 * `petpoojaOrderId` / `petpoojaAcceptedNoId` are written only after the POS
 * acknowledged a POST, so their presence is PROOF of acceptance. Several lanes
 * can leave that proof behind with a non-acceptance status still on the row
 * (a crashed ack write, a non-atomic queue stamp, an operator resolution):
 * `pending_retry` or — worse — `processing`. Every dedupe lane then answered
 * "already pushed" WITHOUT writing the canonical status, and the retry
 * scheduler's crash lane skipped the row because
 * `hasRecordedPosAcceptance` was true: the order was stranded in `processing`
 * forever (no retry lane takes `processing`, the alert lane reads acceptance).
 *
 * Returns the canonical acceptance patch when the row needs the repair, or
 * `null` when it is already settled. The repair never POSTs and never changes
 * WHAT the POS knows — it only records the acceptance that already exists and
 * releases the stale claims that kept the row out of every lane.
 *
 * W3-R6-F1: BOTH status spellings are consulted, because the sibling predicates
 * that already guard this row (`isPetpoojaManualReconciliationParked`,
 * `hasRecordedPosAcceptance`) treat either one as authoritative. A row can
 * carry the acceptance marker while the operator-visible outcome lives on
 * `petpoojaSyncStatus` alone (`reconciliation_required` / `failed` / `synced`
 * with `petpoojaStatus` absent or stale) — repairing from `petpoojaStatus`
 * only would overwrite that outcome and null its claims, silently dropping a
 * manual-reconciliation park the operator still owes.
 */
/**
 * True when the row already records a POS SETTLEMENT, with or without an
 * acceptance id: `synced` is the status the push itself writes after a
 * successful send, and the crash lane already treats it as a dedupe
 * (`petpooja.scheduler.ts` skips `synced`). A bare `synced` row (status
 * recorded, acceptance markers lost to an out-of-band edit or a migration gap)
 * therefore must not be POSTed by the manual push path either - the same
 * condition that keeps it out of the retry lane keeps it out of the KOT lane,
 * so a double-tap cannot fire a duplicate KOT for an order the POS already has.
 */
export function hasSettledPosPushMarker(row: any): boolean {
  if (!row) return false;
  if (row.petpoojaOrderId || row.petpoojaAcceptedNoId) return true;
  const canonical = typeof row.petpoojaStatus === "string" ? row.petpoojaStatus.trim().toLowerCase() : "";
  const mirror = typeof row.petpoojaSyncStatus === "string" ? row.petpoojaSyncStatus.trim().toLowerCase() : "";
  return canonical === "synced" || mirror === "synced";
}

export function strandedAcceptanceRepairPatch(order: any): Record<string, any> | null {
  const posOrderId =
    typeof order?.petpoojaOrderId === "string" ? order.petpoojaOrderId.trim() : "";
  const acceptedNoId = order?.petpoojaAcceptedNoId === true || !!order?.petpoojaAcceptedNoId;
  if (!posOrderId && !acceptedNoId) return null;
  const statusOf = (value: any) => (typeof value === "string" ? value.trim() : "");
  const currentStatus = statusOf(order?.petpoojaStatus);
  const syncStatus = statusOf(order?.petpoojaSyncStatus);
  // Operator-visible decisions are not bookkeeping gaps. The manual-
  // reconciliation / dead-letter fence reads BOTH spellings (and the
  // ambiguous-processing flag, which stands alone because a partially written
  // row can carry it with neither status set).
  if (isPetpoojaManualReconciliationParked(order)) return null;
  if (ACCEPTANCE_SETTLED_STATUSES.has(currentStatus)) return null;
  if (ACCEPTANCE_SETTLED_STATUSES.has(syncStatus)) return null;
  // Canonical acceptance state: a POS id means the ticket is traceable at the
  // outlet (`synced`); an id-less ack is `accepted_unconfirmed` — never
  // `synced`, which would assert a reconciliation handle we do not have.
  const canonical = posOrderId ? "synced" : "accepted_unconfirmed";
  if (currentStatus === canonical) return null;
  return {
    petpoojaStatus: canonical,
    petpoojaSyncStatus: canonical,
    // The stale scheduler claim / send claim are what kept this row invisible
    // to the retry lane and unrepairable by it. Releasing them cannot POST.
    petpoojaClaimedAt: null,
    petpoojaPushClaimedAt: null,
    petpoojaNextRetryAtMs: null,
    petpoojaAcceptanceRepairedAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Commit `strandedAcceptanceRepairPatch` behind a FRESH transactional read.
 *
 * Fail closed without `runTransaction`: a plain read-then-write could overwrite
 * a newer acceptance/retry state (the same rule the quarantine lanes follow), so
 * the row is left to the crash lane or an operator instead. Never throws — a
 * dedupe answer must not fail because the repair could not be written.
 */
async function repairStrandedAcceptance(
  orderRef: any,
  lane: string,
  orderId: string
): Promise<boolean> {
  if (!db || typeof (db as any).runTransaction !== "function") {
    console.warn(
      `[Petpooja KOT Push] no transaction support — cannot atomically repair the stranded acceptance status for order ${orderId} (${lane}); leaving it to the crash lane / operator`
    );
    return false;
  }
  try {
    return await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(orderRef);
      const data = (fresh?.exists ? fresh.data() : undefined) as any;
      const patch = strandedAcceptanceRepairPatch(data);
      if (!patch) return false;
      tx.set(orderRef, patch, { merge: true });
      return true;
    });
  } catch (err: any) {
    console.warn(
      `[Petpooja KOT Push] failed to repair the stranded acceptance status for order ${orderId} (${lane}) — leaving it to the crash lane / operator:`,
      err?.message || err
    );
    return false;
  }
}

/**
 * The one transition that may push a cash/PAID-counter-UPI KOT: the FIRST
 * departure from PLACED into any non-terminal, non-cancelled status (the KDS
 * accept bump normally lands on PREPARING; a direct PLACED → READY or CONFIRMED
 * must not silently
 * skip the ticket). Both snapshots are required, so an unrelated update
 * (totals, rider, notes) or a later bump (PREPARING → READY, DELIVERED,
 * CANCELLED) does nothing.
 */
export function isCashKotAcceptTransition(before: any, after: any): boolean {
  // PRE-ACCEPTANCE family, not the literal PLACED: a legacy cash order stored
  // at PENDING/ORDER_PLACED is the same unaccepted state everywhere else
  // (`customerCancel`, `expireUnpaidOrders`), so accepting it must still queue
  // the KOT - otherwise the kitchen never sees the order.
  if (!PRE_ACCEPTANCE_STATUS_CODES.has(statusCodeOf(before))) return false;
  const afterCode = statusCodeOf(after);
  // A non-departure (PLACED → PLACED, e.g. a totals/notes update) is not an
  // acceptance.
  if (!afterCode || PRE_ACCEPTANCE_STATUS_CODES.has(afterCode)) return false;
  if (isCancelledOrTerminal(after)) return false;
  return isCashOrPayAtStoreOrder(after) || isPaidCounterUpiWalkIn(after);
}

/**
 * CASH-KOT server entry: send the KOT for a cash / pay-at-store order when a
 * STAFF member accepts it (the first departure from PLACED), never at creation.
 *
 * Cash orders never reach the Razorpay capture webhook (the online KOT path),
 * and the client's own POST /petpooja/pushOrder is rejected for customers
 * (staff-only route). Gatekeeping on staff acceptance is what makes a
 * client-written "cod" flag safe: the ticket only prints after a staff member
 * has decided the order is real. The push is the same idempotent path the
 * webhook and retry worker use, so a redelivered update event cannot duplicate
 * a KOT.
 *
 * Returns null when this is not the accept transition (nothing to do).
 */
export async function pushKotForCashOrderOnAccept(
  orderId: string,
  before: any,
  after: any
): Promise<boolean | null> {
  if (!isCashKotAcceptTransition(before, after)) return null;
  return pushOrderToPetpooja(orderId);
}

/**
 * Owner decision 2026-11-20: a COD order the SERVER created must reach the
 * kitchen immediately. F04 ("no KOT before payment") is about an online order
 * whose money has not arrived; a COD order has no gateway money to wait for.
 *
 * The distinction that makes this safe is the `paymentChannel: "cash"` marker,
 * which ONLY `orders/createCashOrder` writes — a client that types
 * `payment.method: "cod"` into a payload gets no marker and therefore still
 * waits for staff acceptance (`pushKotForCashOrderOnAccept` above). This is the
 * same server-proof rule F04 established for `paymentChannel: "razorpay"`.
 */
export function isServerAuthorisedCashOrder(order: any): boolean {
  return (
    order?.paymentChannel === "cash" &&
    isCashOrPayAtStoreOrder(order) &&
    !isCancelledOrTerminal(order)
  );
}

/** KOT-on-create for a server-priced COD order. Returns null when not applicable. */
export async function pushKotForServerCashOrderOnCreate(
  orderId: string,
  order: any
): Promise<boolean | null> {
  if (!isServerAuthorisedCashOrder(order)) return null;
  return pushOrderToPetpooja(orderId);
}

/**
 * P1-K: the staff resolve path for a parked (ambiguous) KOT.
 *
 * Petpooja exposes NO order-lookup API (references/petpooja_save_order_api.md
 * §16.2: only `save_order`, `update_order_status` and `mapped_restaurant_menus`
 * exist, and no route returns an order id — §16.3), so we cannot ask the POS
 * whether it holds the ticket. A human who can SEE the outlet's printer/order
 * list is therefore the only reconciler. They confirm one of two truths:
 *
 *   - `printed` — the KOT exists at the POS. Record it as a human-confirmed
 *     print (never a fabricated printer acknowledgement) and make every later
 *     dedupe short-circuit, so no automatic or replayed push prints it twice.
 *   - `retry`   — the KOT is NOT at the POS. Clear the ambiguity so exactly one
 *     deliberate push can be sent; the normal idempotency guards then hold.
 *
 * P1-K follow-up: `accepted_unconfirmed` is a FIRST-CLASS resolvable state. It
 * is the sandbox's normal answer — the relay accepted the payload and issued no
 * `orderID` — so the order carries `petpoojaAcceptedNoId`, which dedupes every
 * later push into silence. Without admitting it here, a paid order whose ticket
 * never printed had no exit at all: "retry" was deduped and this route refused.
 * For that state `retry` additionally CLEARS the acceptance dedupe inside the
 * same transaction that records the staff statement, then sends exactly one
 * fresh push.
 *
 * ACCEPTANCE GENERATION (final review). The POS can answer a retried push with
 * ANOTHER id-less acceptance — normal in the sandbox, possible in production.
 * That left `accepted_unconfirmed` visible again, so a client whose response was
 * lost retried the identical decision and printed a second ticket. A decision is
 * therefore bound to the acceptance it consumed:
 *   - every recorded POS acceptance bumps `petpoojaAcceptanceGeneration`;
 *   - a retry records `petpoojaResolvedGeneration` (the acceptance it consumed,
 *     or the NEW acceptance its own push produced) and `petpoojaResolution`;
 *   - a repeat of the same decision while that acceptance is still the current
 *     one is a no-op (`reused: true`) and sends NOTHING, whoever asks;
 *   - an optional client `idempotencyToken` is stored and also dedupes a repeat
 *     of that exact client decision (it can never UN-cover a covered
 *     acceptance);
 *   - a genuinely new failure (no acceptance left, the push never landed) is a
 *     new decision and stays resolvable.
 *
 * `printed` binds the same generation claim (`petpoojaResolvedGeneration`) and
 * is terminal coverage for that acceptance: a later or racing `retry` sees the
 * recorded `printed` resolution as a conflict and is refused. Legacy printed
 * rows written without a generation claim are recognised from the resolution
 * plus their recorded acceptance marker.
 *
 * The caller is branch-scoped: a Branch-A staff member cannot resolve Branch-B's
 * ticket.
 */

/** Same-instance single-flight: a double tap must not stack two KOT POSTs. */
const resolveRetryInFlight = new Set<string>();

/** How long a durable resolve-retry claim blocks another instance. */
const RESOLVE_RETRY_CLAIM_TTL_MS = 2 * 60 * 1000;

/**
 * Same-instance per-order resolve lock: a `printed` and a `retry` decision for
 * the same order must serialise here so exactly one wins and the loser
 * re-reads the winner's recorded resolution (and is refused as a conflict)
 * instead of both acting on the same stale pre-read. Cross-instance, the
 * transactions in each lane re-check coverage/conflicts on a fresh read.
 */
const resolveLockByOrder = new Map<string, Promise<void>>();

async function withResolveOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const previous = resolveLockByOrder.get(orderId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chain = previous.then(() => mine);
  resolveLockByOrder.set(orderId, chain);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (resolveLockByOrder.get(orderId) === chain) resolveLockByOrder.delete(orderId);
  }
}

/** The acceptance counter on the order, as a number (absent ⇒ 0). */
function acceptanceGenerationOf(order: any): number {
  const raw = Number(order?.petpoojaAcceptanceGeneration);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** The generation the last staff decision covered; -1 when none is recorded. */
function resolvedGenerationOf(order: any): number {
  const raw = Number(order?.petpoojaResolvedGeneration);
  return Number.isFinite(raw) ? raw : -1;
}

/** True while the order presents a POS acceptance (with or without an id). */
function hasPosAcceptance(order: any): boolean {
  return (
    !!order?.petpoojaOrderId ||
    order?.petpoojaAcceptedNoId === true ||
    order?.petpoojaStatus === "accepted_unconfirmed" ||
    order?.petpoojaSyncStatus === "accepted_unconfirmed"
  );
}

export interface ResolveKotResult {
  resolved: "printed" | "retry";
  orderId: string;
  /** True only for the caller that actually sent the one fresh push. */
  pushed?: boolean;
  /** True when another press/instance already handled this resolution. */
  reused?: boolean;
  /**
   * True when a POS acceptance (with or without an id) is recorded on the
   * order after this press. Explicit counterpart to `pushed`: a failed or
   * busy inline push is `pushed: false, recorded: false, reused: false` —
   * never dressed up as a reuse.
   */
  recorded?: boolean;
  /** The acceptance generation this decision is bound to (client-readable). */
  acceptanceGeneration?: number;
  /** Echo of the client's optional decision token, when one was supplied. */
  idempotencyToken?: string;
}

export async function resolvePetpoojaKotAmbiguity(
  orderId: string,
  resolution: "printed" | "retry",
  caller: StaffCaller,
  options?: { idempotencyToken?: string }
): Promise<ResolveKotResult> {
  return withResolveOrderLock(orderId, () =>
    resolvePetpoojaKotAmbiguityInternal(orderId, resolution, caller, options)
  );
}

async function resolvePetpoojaKotAmbiguityInternal(
  orderId: string,
  resolution: "printed" | "retry",
  caller: StaffCaller,
  options?: { idempotencyToken?: string }
): Promise<ResolveKotResult> {
  if (resolution !== "printed" && resolution !== "retry") {
    throw new Error("Unsupported reconciliation outcome — use 'printed' or 'retry'");
  }
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) throw new Error(`Order ${orderId} does not exist`);
  const order = orderDoc.data() || {};
  const branchId = await assertOrderBranchAccess(caller, order as Record<string, any>);

  // DISABLED BRIDGE: a staff "retry" is a REQUEST TO POST THIS KOT. With the
  // integration explicitly disabled there is nothing to send, so refuse before
  // the decision writes anything — no status flip, no retry lease, no cleared
  // acceptance dedupe. Refusing early (rather than letting the inner push throw
  // after the decision write) is what keeps the order's queue state untouched
  // and re-enabling the flag able to resume it. A "printed" statement is NOT
  // gated: it sends nothing and records a human's observation of a ticket that
  // was already at the POS before the bridge was switched off.
  if (resolution === "retry") {
    assertPetpoojaEnabled(`KOT reconciliation retry for order ${orderId}`);
  }

  const idempotencyToken =
    typeof options?.idempotencyToken === "string" && options.idempotencyToken.trim()
      ? options.idempotencyToken.trim().slice(0, 100)
      : null;

  /**
   * States a human may resolve. `accepted_unconfirmed` is the id-less ack.
   * A dead-lettered order (`failed` + `kotSyncFailed`, no POS acceptance) is
   * resolvable too: staff confirm `printed`, or `retry` re-queues exactly one
   * deliberate push below. The direct-push guard in `pushOrderToPetpooja`
   * still refuses to blindly re-POST it until this staff decision clears the
   * marker — admission here is the ONLY exit from the dead-letter state.
   *
   * A `blocked_configuration` park (same `kotSyncFailed` companion) is
   * resolvable for the same reason (#2): it was never POSTed, so there is no
   * acceptance to duplicate — after the mapping/config fix lands, staff
   * `retry` re-queues exactly one deliberate attempt below (fresh budget,
   * worker/inline idempotency guards intact), while `posSyncQueueFields`
   * still refuses to auto-requeue a blocked row from a duplicate confirm.
   * Nothing auto-retries: the scheduler only scans `pending_retry`, which
   * only this staff decision writes.
   */
  const resolvable = (d: any): boolean =>
    d?.petpoojaStatus === "reconciliation_required" ||
    d?.petpoojaSyncStatus === "reconciliation_required" ||
    d?.petpoojaAmbiguousProcessing === true ||
    d?.petpoojaAcceptedUnrecorded === true ||
    (d?.petpoojaAcceptedNoId === true && !d?.petpoojaOrderId) ||
    d?.petpoojaStatus === "accepted_unconfirmed" ||
    d?.petpoojaSyncStatus === "accepted_unconfirmed" ||
    (d?.kotSyncFailed === true &&
      (d?.petpoojaStatus === "failed" ||
        d?.petpoojaSyncStatus === "failed" ||
        d?.petpoojaStatus === "blocked_configuration" ||
        d?.petpoojaSyncStatus === "blocked_configuration"));

  // A press that lands while THIS resolution is still running is a double tap:
  // answer it with the in-flight outcome instead of a second push (or a
  // timing-dependent conflict). Deterministic regardless of which half of the
  // pair wins the race. Scoped to `retry`: a `printed` statement is a different
  // truth and must never be answered by a retry that is merely in flight.
  if (resolution === "retry" && resolveRetryInFlight.has(orderId)) {
    return {
      resolved: resolution,
      orderId,
      pushed: false,
      reused: true,
      acceptanceGeneration: acceptanceGenerationOf(order),
    };
  }

  /**
   * True when a recorded staff decision has already covered the acceptance
   * generation currently on the order. `printed` is TERMINAL coverage: it is
   * recognised from the resolution plus the acceptance it recorded (legacy
   * rows written before `printed` bound a generation carry
   * `petpoojaAcceptedNoId: true` with no resolved generation, and must still
   * block any later retry), or from an explicitly covered generation.
   */
  const generationCoversAcceptance = (d: any): boolean =>
    resolvedGenerationOf(d) >= 0 && resolvedGenerationOf(d) >= acceptanceGenerationOf(d);

  const printedAlreadyCovered = (d: any): boolean =>
    d?.petpoojaResolution === "printed" &&
    (hasPosAcceptance(d) || generationCoversAcceptance(d));

  const retryGenerationCovered = (d: any): boolean =>
    d?.petpoojaResolution === "retry" && hasPosAcceptance(d) && generationCoversAcceptance(d);

  /**
   * True when this exact acceptance was already covered by a staff decision
   * (`printed` or `retry`), so sending again would print the food twice. This
   * is the cross-process half of the double-tap guard: it survives the
   * in-flight lease, a dropped response, and a client that retries blindly.
   */
  const retryAlreadyCovered = (d: any): boolean => {
    // A staff-confirmed print is terminal: the ticket is at the POS, so no
    // later retry may clear the dedupe and POST a second KOT.
    if (printedAlreadyCovered(d)) return true;
    if (!hasPosAcceptance(d)) return false;
    if (d?.petpoojaResolution !== "retry") return false;
    // An explicit client token identifies ONE decision: replaying it is the same
    // decision, even if a later (uncovered) acceptance generation exists. A
    // DIFFERENT token is a new decision, but it can NEVER un-cover an acceptance
    // an earlier decision already covered — otherwise re-sending with a fresh
    // token would reprint the food. Coverage is decided by the generation.
    if (idempotencyToken && d?.petpoojaResolveToken === idempotencyToken) return true;
    return generationCoversAcceptance(d);
  };

  /**
   * The recorded resolution when it CONFLICTS with the requested one: the
   * recorded decision already covers the current acceptance (or, for an
   * in-flight inline retry claim, is actively sending the one authorised
   * push). A different resolution recorded against an acceptance that has
   * since been superseded by an UNCOVERED new generation is a genuinely new
   * decision and does not conflict. Runs for resolvable id-less rows too —
   * a `printed` row reads resolvable (`petpoojaAcceptedNoId`) yet must refuse
   * a retry, never silently re-push.
   */
  const conflictingResolution = (d: any): string | null => {
    const recorded = d?.petpoojaResolution;
    if (!recorded || recorded === resolution) return null;
    if (recorded === "printed" && printedAlreadyCovered(d)) return recorded;
    if (recorded === "retry" && retryGenerationCovered(d)) return recorded;
    if (recorded === "retry" && resolution === "printed") {
      // An authorised retry whose push has not been recorded yet is a live
      // claim on this acceptance episode: `petpoojaRetryCoversNextAcceptance`
      // marks exactly that (the ambiguous lane writes it with the retry), so
      // a racing `printed` must not overwrite the authorised retry — even
      // after the short inline-claim TTL ages out, because the worker push
      // this decision authorised may still be outstanding.
      if (d?.petpoojaRetryCoversNextAcceptance === true) return recorded;
      const claimedAt = Number(d?.petpoojaResolveRetryAt);
      if (
        Number.isFinite(claimedAt) &&
        claimedAt > 0 &&
        Date.now() - claimedAt < RESOLVE_RETRY_CLAIM_TTL_MS
      ) {
        return recorded;
      }
    }
    return null;
  };

  const conflictError = (recorded: string): Error =>
    new Error(
      `Order ${orderId} was already resolved as "${recorded}" — it cannot now be resolved as "${resolution}"`
    );

  if (!resolvable(order as any)) {
    // Idempotent replay: the SAME resolution already recorded on this order is
    // not an error — a double press must not read as "nothing to resolve".
    // A DIFFERENT resolution on a settled order is a real conflict. Checked
    // before the registered-id conflict so a landed retry replays as a no-op.
    const recorded = (order as any).petpoojaResolution;
    if (recorded === resolution) {
      return {
        resolved: resolution,
        orderId,
        pushed: false,
        reused: true,
        acceptanceGeneration: acceptanceGenerationOf(order),
        ...(idempotencyToken ? { idempotencyToken } : {}),
      };
    }
    // A registered ticket is never re-sent: the POS already holds it. Only a
    // RETRY conflicts with that — `printed` on a settled order is simply not
    // parked (see below).
    if (resolution === "retry" && (order as any).petpoojaOrderId) {
      throw new Error(
        `Order ${orderId} carries a POS order id (${(order as any).petpoojaOrderId}) — the ticket is already registered; confirm it as printed instead of retrying`
      );
    }
    if (recorded) {
      throw new Error(
        `Order ${orderId} was already resolved as "${recorded}" — it cannot now be resolved as "${resolution}"`
      );
    }
    throw new Error(
      `Order ${orderId} is not parked for reconciliation — nothing to resolve`
    );
  }
  // Resolvable rows can still carry a settled conflicting decision: a
  // staff-confirmed `printed` leaves `petpoojaAcceptedNoId: true`, which
  // `resolvable()` admits, so the different-resolution guard above (behind
  // `!resolvable`) never ran for it. Run it here too — `printed` vs `retry`
  // on the same acceptance is refused, never silently re-pushed.
  const preReadConflict = conflictingResolution(order as any);
  if (preReadConflict) throw conflictError(preReadConflict);

  // Idempotent replay of the SAME terminal decision: already confirmed
  // printed for this acceptance — report it, write nothing, send nothing.
  if (resolution === "printed" && printedAlreadyCovered(order as any)) {
    return {
      resolved: "printed",
      orderId,
      pushed: false,
      reused: true,
      acceptanceGeneration: acceptanceGenerationOf(order),
      ...(idempotencyToken ? { idempotencyToken } : {}),
    };
  }

  if ((order as any).petpoojaOrderId && resolution === "retry") {
    throw new Error(
      `Order ${orderId} carries a POS order id (${(order as any).petpoojaOrderId}) — the ticket is already registered; confirm it as printed instead of retrying`
    );
  }

  // The POS accepted this exact ticket and a previous retry decision already
  // covered that acceptance: sending again prints the food twice. This is the
  // dropped-response replay the final review found.
  if (resolution === "retry" && retryAlreadyCovered(order as any)) {
    return {
      resolved: "retry",
      orderId,
      pushed: false,
      reused: true,
      acceptanceGeneration: acceptanceGenerationOf(order),
      ...(idempotencyToken ? { idempotencyToken } : {}),
    };
  }

  const now = FieldValue.serverTimestamp();
  const resolvedBy = (caller as any)?.uid || (caller as any)?.email || "staff";
  const evidence = {
    petpoojaAmbiguousProcessing: false,
    petpoojaResolvedBy: resolvedBy,
    petpoojaResolvedAt: now,
    petpoojaResolution: resolution,
    petpoojaResolvedBranchId: branchId,
    updatedAt: now,
    // A staff decision closes the dead-letter generation: its alert markers
    // must not suppress the alert for a LATER dead-letter of this order.
    kotDeadLetterAlertAt: null,
    kotDeadLetterEscalatedAt: null,
  };

  // --- printed: keep the acceptance dedupe, the ticket IS at the POS ---------
  // `printed` is a TERMINAL coverage state: it binds the acceptance generation
  // it confirms (`petpoojaResolvedGeneration`), exactly like a retry binds the
  // generation it consumed. Without that claim a later retry read the row as a
  // fresh resolvable id-less acceptance and POSTed a second KOT.
  if (resolution === "printed") {
    const printedFields = (d: any): Record<string, any> => ({
      ...evidence,
      petpoojaStatus: "synced",
      petpoojaSyncStatus: "synced",
      // A human looked at the outlet and confirmed the ticket. That is real
      // print evidence (unlike a relay ACK), so it is recorded as such — and
      // attributed, never dressed up as a printer acknowledgement.
      kotPrinted: true,
      kotPrintedAt: now,
      kotPrintedSource: "staff_confirmed",
      kotSyncFailed: false,
      petpoojaAcceptedNoId: true,
      petpoojaAcceptedNoIdSource: d?.petpoojaAcceptedNoIdSource || "staff_confirmed_print",
      ...(d?.petpoojaEnableDelivery === 0 || d?.petpoojaEnableDelivery === 1
        ? { petpoojaEnableDelivery: d.petpoojaEnableDelivery }
        : {}),
      // Bind this decision to the acceptance it confirms, and cancel any
      // pending retry cover: no later decision may treat this acceptance as
      // uncovered again.
      petpoojaAcceptanceGeneration: acceptanceGenerationOf(d),
      petpoojaResolvedGeneration: acceptanceGenerationOf(d),
      petpoojaRetryCoversNextAcceptance: false,
      ...(idempotencyToken ? { petpoojaResolveToken: idempotencyToken } : {}),
      lastPetpoojaError: null,
      petpoojaPushClaimedAt: null,
      petpoojaClaimedAt: null,
      petpoojaResolveRetryAt: null,
    });

    // Transactional when available: re-read inside the transaction so a
    // concurrent retry that claimed first wins and this `printed` is refused
    // (and vice versa in the retry lane), instead of both overwriting the
    // other's recorded resolution from the same stale pre-read.
    if (db && typeof (db as any).runTransaction === "function") {
      const outcome: any = await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(orderDoc.ref);
        const d = (fresh.exists ? fresh.data() : undefined) as any;
        if (!d) return { missing: true as const };
        await assertOrderBranchAccess(caller, d);
        const conflict = conflictingResolution(d);
        if (conflict) return { conflictRecorded: conflict };
        if (printedAlreadyCovered(d)) return { alreadyPrinted: true as const };
        if (!resolvable(d)) return { notParked: true as const, recorded: d.petpoojaResolution };
        tx.set(orderDoc.ref, printedFields(d), { merge: true });
        return { claimed: true as const, generation: acceptanceGenerationOf(d) };
      });
      if (outcome?.missing) throw new Error(`Order ${orderId} does not exist`);
      if (outcome?.conflictRecorded) throw conflictError(outcome.conflictRecorded);
      if (outcome?.notParked) {
        if (outcome.recorded) throw conflictError(outcome.recorded);
        throw new Error(`Order ${orderId} is not parked for reconciliation — nothing to resolve`);
      }
      return {
        resolved: "printed",
        orderId,
        ...(outcome?.alreadyPrinted ? { pushed: false, reused: true } : {}),
        acceptanceGeneration: outcome?.generation ?? acceptanceGenerationOf(order),
        ...(idempotencyToken ? { idempotencyToken } : {}),
      };
    }

    await orderDoc.ref.set(printedFields(order), { merge: true });
    return {
      resolved: "printed",
      orderId,
      acceptanceGeneration: acceptanceGenerationOf(order),
      ...(idempotencyToken ? { idempotencyToken } : {}),
    };
  }

  // --- retry ---------------------------------------------------------------
  // An acceptance marker that already dedupes later pushes is what makes this
  // state unrecoverable, so clearing it is the whole point of the retry.
  const clearsAcceptanceDedupe =
    (order as any).petpoojaAcceptedNoId === true && !(order as any).petpoojaOrderId;

  if (!clearsAcceptanceDedupe) {
    // Ambiguous POST with no acceptance marker: the retry worker owns the one
    // deliberate attempt (its pending_retry lease is the single-push lock).
    // A staff decision is a fresh, human-authorised attempt: reset the
    // automatic retry counter, or the scheduler's "exhausted" check (which runs
    // before the due check) dead-letters the very row the operator just asked
    // to push. A failure of THIS attempt starts counting again from 1.
    //
    // Nothing was accepted, so there is no acceptance generation to cover: the
    // decision is recorded against the CURRENT generation but `hasPosAcceptance`
    // stays false, which is exactly what makes a genuinely new failure
    // resolvable again (the next decision is allowed to send).
    //
    // TRANSACTIONAL (#29): this lane used to write with a plain `set` from the
    // stale pre-read, so a concurrent `printed` (or a POS acceptance, or a POS
    // status-callback convergence) landing between the pre-read and this write
    // was silently overwritten back to `pending_retry` — and the worker then
    // POSTed a second KOT for a ticket that already existed. Mirror the printed
    // and clears-acceptance lanes: re-read inside the transaction, and refuse
    // (conflict) when the fresh row is already accepted or already carries a
    // conflicting resolution. Without transactional storage there is no
    // race-safe re-read, so this lane refuses outright (503) like the
    // clears-acceptance lane below.
    const retryFields = (d: any): Record<string, any> => ({
      ...evidence,
      petpoojaStatus: "pending_retry",
      petpoojaSyncStatus: "pending_retry",
      petpoojaRetryCount: 0,
      kotSyncFailed: false,
      // STAFF DECISION, not an automatic retry: a human is asking for the one
      // attempt the worker will now make, so it must NOT wait out the
      // exponential backoff. Due immediately (the lease above is what keeps
      // it single-push). The worker's own next failure reschedules normally.
      petpoojaNextRetryAtMs: null,
      // Nothing is accepted yet, so the baseline generation is 0 (defined,
      // never `undefined`, so a read-back always compares numbers).
      petpoojaAcceptanceGeneration: acceptanceGenerationOf(d),
      petpoojaResolvedGeneration: acceptanceGenerationOf(d),
      // The push this decision authorises has NOT been recorded yet (the
      // worker performs it). The first acceptance written afterwards belongs
      // to this decision and is covered by it.
      petpoojaRetryCoversNextAcceptance: true,
      // Claim marker for the authorised push (mirrors the inline lane): a
      // racing `printed` sees this recorded retry as a conflict instead of
      // overwriting the pending_retry the worker is about to send.
      petpoojaResolveRetryAt: Date.now(),
      petpoojaResolveRetryBy: resolvedBy,
      ...(idempotencyToken ? { petpoojaResolveToken: idempotencyToken } : {}),
      petpoojaPushClaimedAt: null,
      petpoojaClaimedAt: null,
    });

    if (!(db && typeof (db as any).runTransaction === "function")) {
      const err: any = new Error(
        "KOT reconciliation requires transactional storage — refusing to re-queue an ambiguous KOT without a race-safe re-read."
      );
      err.statusCode = 503;
      err.code = "TRANSACTION_UNAVAILABLE";
      throw err;
    }

    const outcome: any = await (db as any).runTransaction(async (tx: any) => {
      const fresh = await tx.get(orderDoc.ref);
      const d = (fresh.exists ? fresh.data() : undefined) as any;
      if (!d) return { missing: true as const };
      await assertOrderBranchAccess(caller, d);
      // A concurrent `printed` that landed first is a conflicting terminal
      // decision — refuse rather than overwriting it back to pending_retry.
      const txConflict = conflictingResolution(d);
      if (txConflict) return { conflictRecorded: txConflict };
      // A concurrent acceptance that landed first is POS truth: the ticket
      // exists, so re-queueing would let the worker POST a second KOT.
      if (d.petpoojaOrderId) return { alreadyRegistered: true as const };
      if (d.petpoojaAcceptedNoId === true) return { alreadyAcceptedNoId: true as const };
      if (!resolvable(d)) return { notParked: true as const, recorded: d.petpoojaResolution };
      tx.set(orderDoc.ref, retryFields(d), { merge: true });
      return { claimed: true as const, generation: acceptanceGenerationOf(d) };
    });

    if (outcome?.missing) throw new Error(`Order ${orderId} does not exist`);
    if (outcome?.conflictRecorded) throw conflictError(outcome.conflictRecorded);
    if (outcome?.alreadyRegistered) {
      throw new Error(
        `Order ${orderId} carries a POS order id — the ticket is already registered; confirm it as printed instead of retrying`
      );
    }
    if (outcome?.alreadyAcceptedNoId) {
      throw new Error(
        `Order ${orderId} was already accepted by the POS without an id — it cannot now be resolved as "retry"; confirm it as printed instead`
      );
    }
    if (outcome?.notParked) {
      // The same decision landing first is an idempotent replay, not a write.
      if (outcome.recorded === resolution) {
        return {
          resolved: "retry",
          orderId,
          pushed: false,
          reused: true,
          acceptanceGeneration: acceptanceGenerationOf(order),
          ...(idempotencyToken ? { idempotencyToken } : {}),
        };
      }
      if (outcome.recorded) throw conflictError(outcome.recorded);
      throw new Error(`Order ${orderId} is not parked for reconciliation — nothing to resolve`);
    }
    return {
      resolved: "retry",
      orderId,
      // The deliberate push is handed to the single-push worker lane, so this
      // call itself sent nothing.
      pushed: false,
      acceptanceGeneration: outcome?.generation ?? acceptanceGenerationOf(order),
      ...(idempotencyToken ? { idempotencyToken } : {}),
    };
  }

  // Same-instance guard: a double tap must not stack two POSTs. The durable
  // claim below is the cross-instance half of the same guarantee.
  const inFlightAlready = resolveRetryInFlight.has(orderId);
  if (inFlightAlready) {
    return {
      resolved: "retry",
      orderId,
      pushed: false,
      reused: true,
      acceptanceGeneration: acceptanceGenerationOf(order),
    };
  }
  resolveRetryInFlight.add(orderId);

  try {
    // Transaction: ONE caller clears the dedupe and records the staff statement
    // that the kitchen did NOT print. The fresh claim is what makes a second
    // press a no-op instead of a second KOT.
    const outcome: any =
      db && typeof (db as any).runTransaction === "function"
        ? await (db as any).runTransaction(async (tx: any) => {
            const fresh = await tx.get(orderDoc.ref);
            const d = (fresh.exists ? fresh.data() : undefined) as any;
            if (!d) return { missing: true as const };
            await assertOrderBranchAccess(caller, d);
            if (d.petpoojaOrderId) return { alreadyRegistered: true as const };
            // A concurrent `printed` that landed first is a conflicting
            // terminal decision, not a covered retry: refuse it rather than
            // clearing the dedupe and POSTing a second KOT. Checked before
            // `notParked`/`alreadyCovered` so the loser is refused, not
            // silently answered as a replay.
            const txConflict = conflictingResolution(d);
            if (txConflict) return { conflictRecorded: txConflict };
            if (!resolvable(d)) return { notParked: true as const };
            if (d.petpoojaAcceptedNoId !== true) return { resolvedElsewhere: true as const };
            // Re-check INSIDE the transaction: a concurrent identical decision
            // may have covered this acceptance between the pre-read and here.
            if (retryAlreadyCovered(d)) return { alreadyCovered: true as const };
            const claimedAt = Number(d.petpoojaResolveRetryAt);
            if (
              Number.isFinite(claimedAt) &&
              claimedAt > 0 &&
              Date.now() - claimedAt < RESOLVE_RETRY_CLAIM_TTL_MS
            ) {
              return { busy: true as const };
            }
            tx.set(
              orderDoc.ref,
              {
                ...evidence,
                petpoojaStatus: "pending_retry",
                petpoojaSyncStatus: "pending_retry",
                // OPERATOR-AUTHORISED ATTEMPT: the same fresh budget the
                // ambiguous-POST retry lane above grants. Without this, the
                // scheduler's "exhausted" check (which runs before the due
                // check) dead-letters the very row an operator just asked to
                // push. A failure of THIS attempt starts counting again from 1.
                petpoojaRetryCount: 0,
                kotSyncFailed: false,
                // The dedupe this state relied on is now explicitly lifted by a
                // human. Written as `false`/`null`, never `undefined`.
                petpoojaAcceptedNoId: false,
                petpoojaAcceptedNoIdAt: null,
                petpoojaAcceptedNoIdAck: null,
                // KOT-IDEMPOTENCY: the client-key record belongs to the
                // acceptance being lifted, so it is lifted with it. Otherwise a
                // replay of the OLD key would answer "already accepted" for a
                // ticket the POS no longer demonstrably holds, and the one
                // deliberate push this decision authorises would be swallowed.
                petpoojaKotIdempotencyResult: false,
                // Bind the decision to the acceptance it consumed. When this
                // push produces a NEW id-less acceptance, the marker is moved
                // forward to that generation (see the post-push write). The
                // baseline is written explicitly so a read-back always compares
                // numbers, never `undefined`.
                petpoojaAcceptanceGeneration: acceptanceGenerationOf(d),
                petpoojaResolvedGeneration: acceptanceGenerationOf(d),
                // Same as the worker lane: this decision authorises ONE push, so
                // an acceptance produced by it is covered by it even if the
                // post-push read-back never lands.
                petpoojaRetryCoversNextAcceptance: true,
                ...(idempotencyToken ? { petpoojaResolveToken: idempotencyToken } : {}),
                // The explicit statement, attributed and timestamped.
                petpoojaKotNotPrintedConfirmedBy: resolvedBy,
                petpoojaKotNotPrintedConfirmedAt: now,
                petpoojaResolveRetryAt: Date.now(),
                petpoojaResolveRetryBy: resolvedBy,
                // Same rule as the ambiguous lane above: a staff retry is an
                // explicit decision to push NOW, so the backoff does not gate
                // it. The push this decision authorises happens inline.
                petpoojaNextRetryAtMs: null,
                petpoojaPushClaimedAt: null,
                petpoojaClaimedAt: null,
              },
              { merge: true }
            );
            return { claimed: true as const, generation: acceptanceGenerationOf(d) };
          })
        : { noTransaction: true as const };

    if (outcome?.missing) throw new Error(`Order ${orderId} does not exist`);
    if (outcome?.conflictRecorded) throw conflictError(outcome.conflictRecorded);
    if (outcome?.alreadyRegistered) {
      throw new Error(
        `Order ${orderId} carries a POS order id — the ticket is already registered; confirm it as printed instead of retrying`
      );
    }
    if (outcome?.notParked) {
      throw new Error(
        `Order ${orderId} is not parked for reconciliation — nothing to resolve`
      );
    }
    if (outcome?.noTransaction) {
      const err: any = new Error(
        "KOT reconciliation requires transactional storage — refusing to clear the acceptance dedupe without a race-safe re-read."
      );
      err.statusCode = 503;
      err.code = "TRANSACTION_UNAVAILABLE";
      throw err;
    }
    if (outcome?.busy || outcome?.resolvedElsewhere || outcome?.alreadyCovered) {
      return {
        resolved: "retry",
        orderId,
        pushed: false,
        reused: true,
        acceptanceGeneration: acceptanceGenerationOf(order),
        ...(idempotencyToken ? { idempotencyToken } : {}),
      };
    }

    // Exactly one fresh push. pushOrderToPetpooja re-claims, re-reads and
    // dedupes on its own, so a concurrent automatic path still cannot double
    // print; on a retryable failure it parks pending_retry for the worker.
    const pushed = await pushOrderToPetpooja(orderId, caller).catch((err: any) => {
      console.warn(
        `[Petpooja KOT Resolve] fresh push after staff retry failed for ${orderId}:`,
        err?.message || err
      );
      return false;
    });

    // A fresh ID-LESS acceptance is a NEW generation (the generation bump is
    // written by pushOrderToPetpooja on every recorded acceptance). Move this
    // decision's marker onto it: the decision sent THIS ticket, so a replay of
    // the same decision must never do it again — even though the order reads
    // `accepted_unconfirmed` once more. Read-back only; nothing is written when
    // the push did not produce a new acceptance (a genuinely new failure).
    let covered = resolvedGenerationOf(order);
    // Explicit outcome for the caller (#29): `pushed` alone cannot distinguish
    // "our POST was accepted" from a dedupe/busy/failure answer, so `reused`
    // must not be derived as `!pushed` (a failed push reported as a reuse —
    // Partner then tells staff "already settled" for a ticket that never
    // landed). Record whether an acceptance is on the row after the push, and
    // report `reused` only when the push was answered from an acceptance that
    // already existed at claim time (no new acceptance generation).
    const consumedGeneration =
      outcome?.generation ?? acceptanceGenerationOf(order);
    let recordedAcceptance = false;
    let acceptedGenerationAfter = -1;
    try {
      const fresh = await orderDoc.ref.get();
      const after = (fresh.exists ? fresh.data() : undefined) as any;
      recordedAcceptance = hasPosAcceptance(after);
      acceptedGenerationAfter = acceptanceGenerationOf(after);
      const committed = resolvedGenerationOf(after);
      if (committed > covered) covered = committed;
      const currentAccepted = acceptanceGenerationOf(after);
      if (pushed && currentAccepted > covered) {
        covered = currentAccepted;
        await orderDoc.ref.set({ petpoojaResolvedGeneration: covered }, { merge: true });
      }
    } catch (err: any) {
      // Best-effort: the decision marker from the claim transaction still
      // covers the acceptance it consumed, so the duplicate-KOT guarantee does
      // not depend on this read-back.
      console.warn(
        `[Petpooja KOT Resolve] could not record the post-push acceptance generation for ${orderId}:`,
        err?.message || err
      );
    }

    // Release our durable claim so a LATER deliberate retry is still possible
    // when the push did not land (pending_retry keeps the worker's own lease).
    try {
      await orderDoc.ref.set({ petpoojaResolveRetryAt: null }, { merge: true });
    } catch {
      // Best-effort: the claim ages out via RESOLVE_RETRY_CLAIM_TTL_MS.
    }

    return {
      resolved: "retry",
      orderId,
      pushed,
      recorded: recordedAcceptance,
      reused:
        !!pushed &&
        recordedAcceptance &&
        acceptedGenerationAfter >= 0 &&
        acceptedGenerationAfter <= consumedGeneration,
      acceptanceGeneration: covered,
      ...(idempotencyToken ? { idempotencyToken } : {}),
    };
  } finally {
    resolveRetryInFlight.delete(orderId);
  }
}

/** New payload for `petpoojaAcceptanceGeneration` (read-then-increment). */
function nextAcceptanceGeneration(order: any): number {
  return acceptanceGenerationOf(order) + 1;
}

/**
 * A staff `retry` decision authorises exactly ONE push, and that push may be
 * performed by the 5-minute worker rather than inline (the ambiguous-POST lane).
 * `petpoojaRetryCoversNextAcceptance` marks a decision whose push has not been
 * recorded yet; the first acceptance written afterwards BELONGS to that
 * decision, so it must be covered by it. Without this, the worker's own id-less
 * acceptance looked like a brand-new resolvable state and the next identical
 * client retry printed a second ticket.
 *
 * Returns the extra fields to merge into the acceptance write (empty when no
 * decision is waiting).
 */
function acceptanceCoverPatch(order: any, generation: number): Record<string, any> {
  if (order?.petpoojaRetryCoversNextAcceptance !== true) return {};
  return {
    petpoojaResolvedGeneration: generation,
    petpoojaRetryCoversNextAcceptance: false,
  };
}

/**
 * Every recorded POS acceptance is a NEW acceptance generation. A staff retry
 * decision is bound to the generation it consumed (see
 * `resolvePetpoojaKotAmbiguity`), so the counter must move on every accepted
 * ticket — with an id, without an id, and via the guarded post-ack park.
 *
 * These fields are merged into the SAME write that records the acceptance, so
 * the generation and the cover decision can never disagree (a failed bookkeeping
 * pre-write used to be able to leave the counter behind the acceptance).
 */
function acceptanceGenerationFields(order: any): Record<string, any> {
  const generation = nextAcceptanceGeneration(order);
  return {
    petpoojaAcceptanceGeneration: generation,
    petpoojaAcceptanceAt: FieldValue.serverTimestamp(),
    ...acceptanceCoverPatch(order, generation),
  };
}

// ---------------------------------------------------------------------------
// KOT-IDEMPOTENCY (client contract, 2026-12-01)
//
// The Partner app stamps every client KOT push — and every outbox REPLAY of
// that same KOT — with `X-Idempotency-Key: kot-<orderId>`. That key names ONE
// CLIENT REQUEST, so a replay after a lost response must be answered from what
// the server already recorded instead of ringing the kitchen a second time.
//
// Only an ACCEPTED outcome is persisted: `petpoojaKotIdempotencyKey`,
// `petpoojaKotIdempotencyResult: true` and `...At` are merged into the SAME
// write that records the POS acceptance, so the key can never claim an
// acceptance the order document does not carry. The record lives ON the order
// document, so it can never dedupe a different order's KOT, and it needs no TTL
// of its own: it is lifted (result set to false) by the staff reconciliation
// retry that lifts the acceptance marker it belongs to.
//
// Deliberately ASYMMETRIC — a key whose attempt was NOT accepted is not a
// dedupe. The Partner outbox replays the same key precisely BECAUSE the previous
// attempt never reached the POS, so short-circuiting it would strand the ticket
// forever. Acceptance is the line:
//   - accepted under this key  → replay answers `true`, no POST;
//   - not accepted             → the replay is a real attempt, and every
//                                order-scoped guard (acceptance marker, send
//                                claim lease, reconciliation park) still applies
//                                exactly as it did before this record existed.
// ---------------------------------------------------------------------------

const KOT_IDEMPOTENCY_KEY_MAX = 128;
/** URL-safe token: the Partner sends `kot-<orderId>`; nothing else is required. */
const KOT_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]+$/;

function invalidKotIdempotencyKeyError(
  reason: string
): Error & { code: string; statusCode: number } {
  const err = new Error(`Invalid X-Idempotency-Key header: ${reason}`) as Error & {
    code: string;
    statusCode: number;
  };
  err.code = "KOT_IDEMPOTENCY_KEY_INVALID";
  err.statusCode = 400;
  return err;
}

/**
 * Normalizes a client idempotency key from the wire.
 *
 * `null` means "this caller supplied no key" — every server-side caller (the
 * capture webhook, the retry worker, the cash-accept trigger, staff retry) does.
 * A PRESENT but unusable key is REFUSED with a typed 400 rather than silently
 * ignored: ignoring it would answer a replay with a second KOT, which is exactly
 * the failure the key exists to prevent.
 */
function normalizeKotIdempotencyKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw) || typeof raw !== "string") {
    throw invalidKotIdempotencyKeyError("the header must be a single string value");
  }
  const key = raw.trim();
  if (key === "") return null;
  if (key.length > KOT_IDEMPOTENCY_KEY_MAX) {
    throw invalidKotIdempotencyKeyError(`longer than ${KOT_IDEMPOTENCY_KEY_MAX} characters`);
  }
  if (!KOT_IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw invalidKotIdempotencyKeyError("only A-Z a-z 0-9 _ . : - are allowed");
  }
  return key;
}

export interface KotPushOptions {
  /**
   * The raw `X-Idempotency-Key` header (or an already-extracted client key).
   * Normalized by `pushOrderToPetpooja`; server callers pass nothing.
   */
  idempotencyKey?: unknown;
}

/** Acceptance-write fields binding the client key to the accepted outcome. */
function kotIdempotencyAcceptanceFields(key: string | null): Record<string, any> {
  if (!key) return {};
  return {
    petpoojaKotIdempotencyKey: key,
    petpoojaKotIdempotencyResult: true,
    petpoojaKotIdempotencyAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Durably queue an order for the POS retry worker when a push attempt wrote
 * nothing (failed claim transaction, disabled bridge thrown before the
 * claim, a caller catching the throw). ALWAYS transactional (W2-R6-F2): the
 * fresh snapshot inside the transaction decides via the ONE shared guarded
 * helper (`posSyncQueueFields`), so a row already owned by a recorded
 * acceptance, a reconciliation park, an in-flight `processing` claim, or a
 * dead-letter is never overwritten — and a terminal order is never queued.
 * Without `runTransaction` it FAILS CLOSED (returns `false`, writes nothing):
 * a read-then-set stamp could drag a freshly `synced` row back into the retry
 * lane. Returns whether a `pending_retry` stamp is on the order afterwards (an
 * order already `pending_retry` counts: the stamp is re-written
 * idempotently). Total by design: it never throws into a payment/status path
 * that has already succeeded, it just reports `false`.
 */
export async function queueOrderForPetpoojaRetry(
  orderId: string,
  caller?: StaffCaller
): Promise<boolean> {
  try {
    if (!db || typeof db.collection !== "function") return false;
    const orderRef = db.collection("orders").doc(orderId);
    // Kitchen admission is enforced HERE, on the fresh snapshot, for every
    // caller: a row that enters `pending_retry` will be pushed by the
    // caller-less scheduler, so an unpaid order queued during a disabled
    // bridge / failed claim must never acquire the stamp. Caller-present
    // (manual staff) queues use the strict manual predicate; server lanes
    // (no caller) use the queue predicate (manual + legacy-capture carve-out).
    const admitted = (data: any): boolean =>
      caller
        ? isKitchenAdmittedForManualKotPush(data)
        : isKitchenAdmittedForKotQueue(data);
    if (typeof (db as any).runTransaction === "function") {
      return await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(orderRef);
        const data = (fresh.exists ? fresh.data() : undefined) as any;
        if (!data || isCancelledOrTerminal(data)) return false;
        if (!admitted(data)) return false;
        const fields = posSyncQueueFields(data);
        if (Object.keys(fields).length === 0) return false;
        tx.set(orderRef, fields, { merge: true });
        return true;
      });
    }
    // W2-R6-F2 — FAIL CLOSED. This used to do a plain read-then-set: nothing
    // made the `pending_retry` stamp conditional on the state it just read, so
    // an acceptance (or a newer retry state) committing in between was written
    // over — the queue stamp could drag a `synced` row back into the retry lane.
    // A missing `runTransaction` cannot justify that write. Report `false` and
    // leave the row to a transactional lane (webhook/cash-confirm stamps) or an
    // operator; total by contract, so it never throws into a payment path.
    console.warn(
      `[Petpooja KOT Push] no transaction support — refusing to queue order ${orderId} for retry without an atomic recheck (no write)`
    );
    return false;
  } catch {
    return false;
  }
}

export async function pushOrderToPetpooja(
  orderId: string,
  caller?: StaffCaller,
  options?: KotPushOptions
): Promise<boolean> {
  const orderDoc = await db.collection("orders").doc(orderId).get();
  if (!orderDoc.exists) {
    throw new Error(`Order ${orderId} does not exist`);
  }

  const order = orderDoc.data()!;
  // The snapshot the acceptance-generation bump is computed from. `order` is
  // the pre-claim read; a staff retry decision (or another acceptance) can land
  // between it and the POS ack, and computing the generation/cover fields from
  // the stale snapshot would regress the counter and leave the new acceptance
  // uncovered (a replayed staff retry could then POST a second KOT). Refreshed
  // at claim time and again when the ack lands, before any acceptance write.
  let acceptanceBaseOrder: any = order;
  // Staff boundary: branch-A staff cannot push Branch-B's KOT. System
  // callers (scheduler) pass no caller and skip the check.
  if (caller) await assertOrderBranchAccess(caller, order);
  const branchId = order.branchId;
  // KOT-IDEMPOTENCY: the client's `X-Idempotency-Key`, normalized once. `null`
  // for every server-side caller. A malformed key throws a typed 400 here,
  // BEFORE any lease is taken or anything is sent.
  const idempotencyKey = normalizeKotIdempotencyKey(options?.idempotencyKey);

  // ZERO-MOCK runtime gate: in a declared-production process the mock branch
  // below would stamp a synthetic `pp_kot_*` id and mark the KOT printed when
  // nothing was sent — refuse instead (boot assert is the first line, this is
  // the belt-and-braces check for a config flipped after boot).
  assertLivePetpoojaContext(`KOT push for order ${orderId}`);

  // KOT-IDEMPOTENCY: a replay of a request the POS already ACCEPTED is answered
  // from the record that acceptance wrote, without contacting the vendor. This
  // is checked BEFORE the order-scoped marker below so the answer is attributed
  // to the client's own request, and it can only fire when the acceptance is
  // still recorded (`...Result` is lifted by the staff retry that lifts the
  // marker — see `resolvePetpoojaKotAmbiguity`). A DIFFERENT key on an accepted
  // order is not a dedupe miss: the order-scoped marker below still refuses it.
  if (
    idempotencyKey !== null &&
    order.petpoojaKotIdempotencyKey === idempotencyKey &&
    order.petpoojaKotIdempotencyResult === true
  ) {
    console.warn(
      `[Petpooja KOT Push] Order ${orderId} already accepted under idempotency key ${idempotencyKey} — replay answered from the recorded result, no second POST`
    );
    return true;
  }

  // Idempotency: the relayed marker is written ONLY on a successful push, so
  // its presence IS the already-pushed marker — independent of the status
  // field, which later bookkeeping may have moved off "synced". Replays (a
  // second Razorpay event, a double-tapped KDS button, the retry worker
  // racing a completed push) must never fire a duplicate KOT at the kitchen.
  //
  // TWO accepted shapes, because Petpooja does not always return an id:
  //  - `petpoojaOrderId`  — accepted, POS told us its id.
  //  - `petpoojaAcceptedNoId` — accepted, POS omitted the id (see the ack
  //    handling below). The order IS at the POS either way, so both dedupe.
  if (hasSettledPosPushMarker(order)) {
    // W2-R6-F1: an acceptance marker must never be a BARE return. If the row
    // still carries a non-acceptance status (a crashed ack write, a non-atomic
    // queue stamp, an operator resolution), answer "already pushed" AND record
    // the canonical acceptance state so the row stops being stranded in
    // `processing` / `pending_retry` with no lane that owns it. The cheap
    // predicate runs first: a row that is already settled costs no transaction.
    const repaired = strandedAcceptanceRepairPatch(order)
      ? await repairStrandedAcceptance(orderDoc.ref, "pre-read dedupe", orderId)
      : false;
    console.warn(
      `[Petpooja KOT Push] Order ${orderId} already pushed (${
        order.petpoojaOrderId || "accepted, POS returned no id"
      }) — deduped, no duplicate KOT${
        repaired
          ? "; recorded the canonical acceptance status and released the stale claims"
          : ""
      }`
    );
    return true;
  }

  // Manual reconciliation guard: an order flagged as ambiguous or parked for
  // reconciliation must NEVER be blindly re-pushed by direct callers or retry
  // loops. Operator intervention is required to verify physical POS/kitchen state first.
  if (isPetpoojaManualReconciliationParked(order)) {
    console.warn(
      `[Petpooja KOT Push] Order ${orderId} is parked for manual reconciliation (reconciliation marker / kotSyncFailed) — blocking blind direct push until operator resolves ambiguity`
    );
    return false;
  }

  // DISABLED BRIDGE: PETPOOJA_ENABLED=false must not POST. Placed AFTER the
  // dedupe/reconciliation guards (so an already-accepted order stays deduped
  // and a parked/ambiguous order keeps its flags) and BEFORE the claim
  // transaction (so the refusal takes no lease, writes no status, burns no
  // retry attempt and never consumes the courier quote). Throwing — rather
  // than parking the order — is deliberate: a status write here would relabel
  // a queued order into a state the retry worker or the alert lane owns, and
  // re-enabling the flag must resume that exact queue untouched.
  assertPetpoojaEnabled(`KOT push for order ${orderId}`);

  // Astra F3: a closed order owes no kitchen ticket — but a row with POS history
  // (an acceptance marker, or an unknown prior SEND claim) must still reach the
  // transactional F2 quarantine, never a blanket early return. The claim
  // transaction below enforces the no-POST rule on the FRESH snapshot, so no
  // cheap pre-read refusal is needed here.

  // Transactional claim (finding: duplicate-KOT race): the read above is
  // NOT a lock — `payment.captured` + `order.paid` webhooks, a KDS double
  // tap, and the retry worker can all pass the dedupe concurrently and each
  // POST a KOT, ringing the kitchen N times for one paid order. This claim
  // serializes them exactly like the scheduler's pending_retry lease, on a
  // DEDICATED field (petpoojaPushClaimedAt) so the scheduler's own
  // petpoojaClaimedAt lease (taken BEFORE it calls this function) is never
  // mistaken for a competing push. Datastores without runTransaction fall back
  // to the same fence over a fresh read below (Astra F2).
  const PUSH_CLAIM_TTL_MS = 10 * 60 * 1000;

  /**
   * Refuse a prior send claim that cannot be shown to be inactive.
   *
   * Only the "busy" decision is handled here: "none" lets the caller proceed and
   * "unresolved" is decided (and its quarantine committed) by the caller, so this
   * helper never writes a park.
   */
  const fencePriorSendClaim = (decision: PushClaimDecision): boolean => {
    if (decision === "none") return true;
    // The in-flight owner either completes (KOT at the kitchen) or its catch
    // parks pending_retry for the retry worker — either way this caller must not
    // stack a second POST on top of it. Honest failure/deferred return: busy is
    // NOT confirmed success.
    if (recentBusyPushes.size > 500) {
      const now = Date.now();
      for (const [k, v] of recentBusyPushes.entries()) {
        if (now - v > 60_000) recentBusyPushes.delete(k);
      }
    }
    recentBusyPushes.set(orderId, Date.now());
    console.warn(
      `[Petpooja KOT Push] Order ${orderId} push already in flight — yielding to the owner`
    );
    return false;
  };

  if (db && typeof (db as any).runTransaction === "function") {
    let claim:
      | "claimed"
      | "dup"
      | "busy"
      | "gone"
      | "blocked"
      | "parked"
      | "retired"
      | "terminal"
      | "notAdmitted";
    /** W2-R6-F1: the claim transaction itself recorded a stranded acceptance. */
    let acceptanceRepairedInClaim = false;
    try {
      claim = await (db as any).runTransaction(async (tx: any) => {
        const fresh = await tx.get(orderDoc.ref);
        const data = (fresh.exists ? fresh.data() : undefined) as any;
        if (!data) return "gone";
        acceptanceBaseOrder = data;
        // Manual reconciliation guard inside claim transaction (pre-read race check)
        if (isPetpoojaManualReconciliationParked(data)) {
          return "blocked";
        }
        // A racing caller finished the push while we were reading — reuse
        // its outcome, never POST a second KOT. Both accepted shapes count.
        // Acceptance is PROVEN, so it outranks any stale send claim below.
        // W2-R6-F1: the same transaction RECORDS the canonical acceptance
        // status when the marker landed without it (a crashed ack write can
        // leave `processing` behind), so a claimed row cannot be stranded here.
        if (hasSettledPosPushMarker(data)) {
          const repair = strandedAcceptanceRepairPatch(data);
          if (repair) {
            tx.set(orderDoc.ref, repair, { merge: true });
            acceptanceRepairedInClaim = true;
          }
          return "dup";
        }
        // Manual-push kitchen admission (#7) BEFORE any write-producing
        // branch below (unresolved-claim park, terminal retirement): a staff
        // caller must not cause ANY state write on an order with no
        // server-confirmed payment or staff acceptance. A lazy-loaded unpaid
        // order carrying a stale claim must not be parked by this call — it
        // stays untouched so a later payment confirm queues normally. Refused
        // with NO write at all. Server lanes (no caller) were admitted
        // upstream; see `isKitchenAdmittedForManualKotPush`.
        if (caller && !isKitchenAdmittedForManualKotPush(data)) {
          return "notAdmitted";
        }
        // Astra F2: a prior send claim can only be honoured or parked — never
        // silently renewed.
        const decision = classifyPushClaim(data, Date.now(), PUSH_CLAIM_TTL_MS);
        if (decision === "busy") return "busy";
        if (decision === "unresolved") {
          // RACE SAFETY: the quarantine is written by THIS transaction, from the
          // snapshot it just read. All reads precede the write, so there is no
          // read-after-write hazard. Writing it outside would let a sender's
          // late ACK or an operator resolution commit in between, and the plain
          // follow-up write would then relabel an ACCEPTED row as
          // reconciliation_required and clear the newer claims.
          tx.set(orderDoc.ref, unresolvedPriorSendParkPatch(), { merge: true });
          return "parked";
        }
        // Astra F3: a closed order must never be sent a KOT. Checked on the FRESH
        // snapshot, AFTER acceptance/ambiguity/F2 priority (those rows already
        // have POS history and are never retired as "never sent").
        //
        // Only a row the retry machinery actually OWNS is retired atomically.
        // A direct push of an order that was never queued (no pending_retry /
        // processing state) is simply refused: writing a retirement there would
        // add Petpooja bookkeeping metadata to an untouched order for no reason.
        if (isCancelledOrTerminal(data)) {
          const queuedWork =
            data.petpoojaStatus === "pending_retry" || data.petpoojaStatus === "processing";
          if (queuedWork) {
            tx.set(orderDoc.ref, terminalOrderRetirementPatch(), { merge: true });
            return "retired";
          }
          return "terminal";
        }
        tx.set(
          orderDoc.ref,
          {
            petpoojaPushClaimedAt: Date.now(),
            // F5 (claim visibility): a hard kill mid-POST must be VISIBLE to
            // the crash lane, which scans `petpoojaStatus == "processing"`.
            // The lease alone is not enough once the process dies before the
            // post-ack write.
            petpoojaStatus: "processing",
            petpoojaSyncStatus: "processing",
          },
          { merge: true }
        );
        return "claimed";
      });
    } catch (err: any) {
      // Nothing was claimed, sent or written by the failed transaction.
      // Attempt the durable queue once (a contention-aborted claim often
      // lets this fresh transaction through), then surface a typed
      // retryable error instead of a silent `false` callers mislogged as
      // "the retry worker owns it". `queuedForRetry` makes the outcome
      // honest: `true` only when a guarded `pending_retry` stamp is on the
      // order; `false` when acceptance/park/processing/terminal state (or a
      // vanished order) already owns the row — the scheduler's thrown-push
      // release is the existing failure path for its `processing` claim.
      const queuedForRetry = await queueOrderForPetpoojaRetry(orderId, caller);
      console.warn(
        `[Petpooja KOT Push] claim transaction failed for order ${orderId} — ${
          queuedForRetry
            ? "order durably queued pending_retry for the retry worker"
            : "order NOT queued by this attempt (no retry state written)"
        }:`,
        err?.message || err
      );
      throw new PetpoojaClaimUnavailableError(orderId, err, queuedForRetry);
    }
    if (claim === "notAdmitted") {
      // Typed 409, and still no write: `acceptanceBaseOrder` is the fresh
      // snapshot the claim transaction just read, so the refusal is decided
      // on exactly the state that refused the claim.
      assertKitchenAdmittedForManualKotPush(acceptanceBaseOrder);
      return false;
    }
    if (claim === "blocked") {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} is parked for manual reconciliation inside claim transaction — blocking push`
      );
      return false;
    }
    if (claim === "parked") {
      // The quarantine COMMITTED inside the transaction above. Nothing is
      // written here: a second, plain set could only overwrite a newer state.
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} — ${UNRESOLVED_PRIOR_SEND_REASON}`
      );
      return false;
    }
    if (claim === "retired") {
      // Terminal row retired inside the transaction; no POST, nothing to add.
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} — ${TERMINAL_ORDER_RETIRED_REASON}`
      );
      return false;
    }
    if (claim === "terminal") {
      // Closed order that the retry machinery does not own: refuse, write
      // nothing. The row keeps whatever state it already had.
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} is terminal (cancelled/delivered) — refusing to send a KOT`
      );
      return false;
    }
    if (claim === "dup") {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} already pushed by a concurrent caller — deduped, no duplicate KOT${
          acceptanceRepairedInClaim
            ? "; recorded the canonical acceptance status and released the stale claims"
            : ""
        }`
      );
      return true;
    }
    if (claim === "busy") {
      return fencePriorSendClaim("busy");
    }
    if (claim === "gone") {
      console.warn(`[Petpooja KOT Push] Order ${orderId} vanished before push — refusing`);
      return false;
    }
  } else {
    // No transaction support: re-read, then apply the SAME fence before any POST.
    // A datastore capability gap must never become a duplicate-KOT bypass — but
    // it also cannot justify a plain read-then-write quarantine: without an
    // atomic recheck that write could clobber a concurrent acceptance. So an
    // unresolved prior send is REFUSED here (no POST, no mutation) and left for
    // the scheduler's transactional crash lane or an operator.
    const freshSnap = await orderDoc.ref.get();
    const freshData = (freshSnap?.exists ? freshSnap.data() : undefined) as any;
    if (!freshData) {
      console.warn(`[Petpooja KOT Push] Order ${orderId} vanished before push — refusing`);
      return false;
    }
    acceptanceBaseOrder = freshData;
    // Acceptance still wins: never park an order the POS already holds.
    if (freshData.petpoojaOrderId || freshData.petpoojaAcceptedNoId) {
      // W2-R6-F1: without a transaction the canonical acceptance status cannot
      // be recorded safely (a plain read-then-write could clobber a newer
      // state), so the dedupe stays honest and the crash lane / operator own it.
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} already pushed (acceptance marker present) — deduped, no duplicate KOT (no transaction support: stranded status left unrepaired)`
      );
      return true;
    }
    // Same manual-reconciliation fence as the transactional claim, on the FRESH
    // read: a park that landed after the pre-read must stop this caller too.
    // Refused without mutation — the transactional lane parks atomically; here
    // a plain write could clobber the newer state.
    if (isPetpoojaManualReconciliationParked(freshData)) {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} is parked for manual reconciliation on the fresh read — refusing push (no transaction support: refused without mutation)`
      );
      return false;
    }
    // A terminal row needs no KOT. Without atomicity we cannot safely write the
    // retirement, so refuse WITHOUT mutation (no POST, no clobber).
    if (isCancelledOrTerminal(freshData)) {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} is terminal — refusing to send a KOT (no transaction support: refused without mutation)`
      );
      return false;
    }
    // Same manual-push admission as the transactional claim, on the fresh
    // read: refused without mutation (typed 409 from the assert).
    if (caller) assertKitchenAdmittedForManualKotPush(freshData);
    const decision = classifyPushClaim(freshData, Date.now(), PUSH_CLAIM_TTL_MS);
    if (decision === "unresolved") {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} — ${UNRESOLVED_PRIOR_SEND_REASON} (no transaction support: refused without mutation)`
      );
      return false;
    }
    if (!fencePriorSendClaim(decision)) return false;
  }

  // Mock Mode Return
  if (config.mock.petpoojaPos) {
    const mockPetpoojaOrderId = `pp_kot_${Date.now()}`;
    await orderDoc.ref.set(
      {
        petpoojaOrderId: mockPetpoojaOrderId,
        petpoojaStatus: "synced",
        petpoojaSyncStatus: "synced",
        petpoojaMock: true,
        // KOT Truth: network relay acceptance or mock delivery is NOT physical printer proof.
        // kotPrinted / kotPrintedAt are never manufactured without physical printer proof.
        kotPushedAt: FieldValue.serverTimestamp(),
        petpoojaPushClaimedAt: null,
        petpoojaClaimedAt: null,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return true;
  }

  // Point of no return (F3): true once the POS ACKNOWLEDGED a POST. Any later
  // failure (including Firestore writes) must never become a retry.
  let posAccepted = false;
  let posAcceptedOrderId = "";
  let posAcceptedAckBody: string | null = null;
  let sentEnableDelivery: 0 | 1 | null = null;

  try {
    let branchData: any = null;
    if (branchId) {
      const branchSnap = await db.collection("branches").doc(branchId).get();
      if (branchSnap.exists) {
        branchData = branchSnap.data();
      }
    }

    // #2: missing vendor URL configuration is deterministic and pre-POST.
    // Wrap the client's plain refusal (its file is out of this lane) into the
    // typed structural block so the catch parks `blocked_configuration`
    // without a retry burn or message-text matching.
    let petpoojaConfig: ReturnType<typeof getPetpoojaConfig>;
    try {
      petpoojaConfig = getPetpoojaConfig("order");
    } catch (configErr: any) {
      throw new PetpoojaKotBlockedError(
        "petpoojaConfig",
        `Petpooja client configuration unavailable — ${String(configErr?.message || configErr)}`,
        503
      );
    }

    // SEC-11: resID lives in `branch_secrets/{branchId}` (brand-only) since the
    // branch document is readable by every operator role. The ONLY legacy
    // read is inside `loadBranchSecrets` itself (non-strict mode, alerted);
    // in strict mode a `branches.petpoojaStoreId`-only outlet refuses here
    // instead of silently binding through the staff-readable field.
    // Fail-closed: resID must come from the linked outlet only.
    // Fallback chains (branch.id, order.branchId, order.store.*) could send
    // KOT to the wrong outlet — fail instead of guessing.
    const secrets = branchId ? await loadBranchSecrets(branchId) : null;
    const resId = secrets?.petpoojaStoreId || "";
    if (!resId) {
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "p0_critical",
        message: `Order ${orderId} has no linked Petpooja outlet (branch_secrets.petpoojaStoreId) — cannot push KOT to unknown outlet`,
        orderId,
        branchId,
      });
      // #2: an unlinked outlet is deterministic pre-POST configuration —
      // typed structural block (503 kept for direct callers), parked
      // `blocked_configuration` with no retry burn, no POST to a guessed outlet.
      throw new PetpoojaKotBlockedError(
        "Restaurant.details.restID",
        "Branch Petpooja Store ID not configured — cannot push KOT to an unlinked outlet",
        503
      );
    }

    // B02: never build a KOT/COD payload from client-authored totals. Resolve
    // and persist server pricing first; the formatter itself also fails closed.
    // The customer-payable delivery fee is resolved AFTER pricing is written:
    // resolveKotDeliveryFee reads pricing.deliveryFee/split, so a free-delivery
    // order relays 0 instead of the raw courier quote. (Pricing itself takes
    // the quote as courier cost — see ensureAuthoritativeOrderPricing.)
    const pricedOrder = await ensureAuthoritativeOrderPricing(order, orderId, branchId);
    const deliveryBinding = await resolveKotDeliveryFee(
      pricedOrder,
      orderId,
      branchId,
      kotOrderType(pricedOrder)
    );
    if (deliveryBinding.unverified) {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId}: courier fee UNVERIFIED — relaying with delivery_charges 0. ${deliveryBinding.reason}`
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Courier fee unverified for order ${orderId} — KOT relayed with delivery_charges 0 (${deliveryBinding.reason})`,
        orderId,
        branchId,
      });
    }
    await orderDoc.ref.set(
      {
        deliveryFeeUnverified: deliveryBinding.unverified,
        deliveryFeeUnverifiedReason: deliveryBinding.unverified
          ? deliveryBinding.reason || "delivery quote could not be verified"
          : null,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    // POS-11 + M3: price every POS line from the catalog and take the add-on /
    // variation POS ids from it too; park instead of relaying the order
    // document's (client-written) price or modifier ids.
    const catalogLines = await resolveCatalogLines(pricedOrder);
    // KOT-PHONE: the ONE shared contact resolver. A persisted phone costs no
    // I/O; only a genuinely contactless order pays for the verified-profile
    // lookup, and that lookup already degrades to "" + a log on failure — so a
    // broken Auth call can never stop the kitchen ticket.
    const customerContact = await resolveKotCustomerPhone(pricedOrder);
    const payload = formatPetpoojaOrderPayload(
      pricedOrder,
      branchData,
      resId,
      branchId,
      orderId,
      deliveryBinding.fee,
      catalogLines,
      { phone: customerContact.phone, name: customerContact.name }
    );

    // KNOWN-BROKEN KOT FENCE: never POST a ticket whose money or contact is
    // already known to be wrong. Each case parks structurally
    // (`blocked_configuration`) rather than `pending_retry`: a retry cannot
    // reconcile a total, conjure a phone or invent pricing, so it would only
    // burn attempts and keep the kitchen blind.
    const payloadOrderInfo = payload?.orderinfo?.OrderInfo;
    const currentEnableDelivery: 0 | 1 =
      Number(payloadOrderInfo?.Order?.details?.enable_delivery) === 1 ? 1 : 0;
    sentEnableDelivery = currentEnableDelivery;
    const resolvedTotalPaise = Math.round(
      Number(payloadOrderInfo?.Order?.details?.total) * 100
    );
    const customerTotalPaise = Math.round(
      Number(pricedOrder?.pricing?.grandTotal) * 100
    );
    // The KOT total may legitimately differ from the customer grandTotal by
    // the delivery fee this push re-binds (R6b): a COD order prices the quote
    // at push time, and a takeaway relays no delivery charge even if one was
    // stored. Anything ELSE is a real mismatch. The exclusive-GST model
    // (foodGst + packagingGst) is included in both the KOT total and the
    // stamped grandTotal, so it reconciles here without adjustment.
    const relayedDeliveryFeePaise = Math.round(
      Number(payloadOrderInfo?.Order?.details?.delivery_charges) * 100
    );
    const pricedDeliveryFeePaise =
      Math.round(Number(pricedOrder?.pricing?.deliveryFee) * 100) || 0;
    const expectedKotTotalPaise =
      customerTotalPaise - pricedDeliveryFeePaise + relayedDeliveryFeePaise;
    // #1: a reconciled ₹0 order is REAL (100% coupon): resolved == expected
    // == 0 pushes with total/collect_cash 0.00. Zero alone is not broken —
    // only a non-finite, negative, or MISMATCHED total is. (An item-less ₹0
    // order never reaches here: the formatter/ensure path blocks it above.)
    if (
      !Number.isFinite(resolvedTotalPaise) ||
      !Number.isFinite(expectedKotTotalPaise) ||
      resolvedTotalPaise < 0 ||
      expectedKotTotalPaise < 0
    ) {
      throw new PetpoojaKotBlockedError(
        "Order.details.total",
        `resolved KOT total is ${Number.isFinite(resolvedTotalPaise) ? (resolvedTotalPaise / 100).toFixed(2) : String(payloadOrderInfo?.Order?.details?.total)} (expected ${Number.isFinite(expectedKotTotalPaise) ? (expectedKotTotalPaise / 100).toFixed(2) : "non-finite"}) — pricing data missing or invalid upstream`
      );
    }
    if (resolvedTotalPaise !== expectedKotTotalPaise) {
      throw new PetpoojaKotBlockedError(
        "Order.details.total",
        `KOT total ${(resolvedTotalPaise / 100).toFixed(2)} does not reconcile to the customer grandTotal ${(customerTotalPaise / 100).toFixed(2)} (expected ${(expectedKotTotalPaise / 100).toFixed(2)} after the ${(relayedDeliveryFeePaise / 100).toFixed(2)} relayed delivery charge vs ${(pricedDeliveryFeePaise / 100).toFixed(2)} already priced) — on COD the printed collect_cash would be wrong`
      );
    }
    if (
      String(payloadOrderInfo?.Order?.details?.order_type) === "H" &&
      !payloadOrderInfo?.Customer?.details?.phone
    ) {
      throw new PetpoojaKotBlockedError(
        "Customer.details.phone",
        "delivery KOT has no customer phone — the rider could never reach the customer"
      );
    }

    // Debug visibility: missing contact or zero totals push a broken KOT that
    // looks successful. Flag loudly instead of masking with fallbacks.
    if (!payload.orderinfo.OrderInfo.Customer.details.phone) {
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "medium",
        message: `KOT push for order ${orderId} has no customer phone — rider contact will fail`,
        orderId,
        branchId,
      });
    }

    const response = await fetch(petpoojaConfig.orderUrl, {
            method: "POST",
            // Loop: hung gateway held the function until platform timeout.
            signal: AbortSignal.timeout(15_000),
            // #23: credentials ride in headers/body — never follow a redirect
            // (fetch would replay them to the redirect target).
            redirect: "error",
      headers: {
        "Content-Type": "application/json",
        // Headers used by the tested sandbox relay (all five scenarios
        // returned HTTP 200 with them). `Content_key` is kept for the older
        // gateway build that reads that spelling.
        "Content-Type-Override": "application/json",
        "app-key": petpoojaConfig.appKey,
        "app-secret": petpoojaConfig.appSecret,
        "access-token": petpoojaConfig.accessToken,
        Content_key: petpoojaConfig.appKey,
        Authorization: `Bearer ${petpoojaConfig.accessToken}`,
      },
      body: JSON.stringify({
        app_key: petpoojaConfig.appKey,
        app_secret: petpoojaConfig.appSecret,
        access_token: petpoojaConfig.accessToken,
        ...payload,
      }),
    });

    // TRANSPORT TRUTH, before any body parsing. The ack below inspects only the
    // JSON body, so an HTTP failure whose body still says success:"1" - a
    // gateway/proxy error page, a WAF interstitial, a 5xx from a half-broken
    // upstream - was accepted as a registered KOT. That is a fabricated success:
    // the order is marked synced, kotPrinted:true and the claim released, so the
    // retry worker never looks at it again. Fail closed instead and let the catch
    // below park it for reconciliation, which is NOT retried.
    //
    // Astra Finding 1 (High): an HTTP failure STATUS alone proves nothing. A
    // gateway 502/504 can be returned after the POS already saved the order, and
    // a relay/WAF refusal is not the vendor's own refusal — so only an in-band
    // refusal below 500 may be retried automatically.
    if (!response.ok) {
      const statusLabel = response.status ?? "(no status)";
      // A 5xx never needs its body read: no gateway error status proves the POS
      // performed no side effect.
      if (typeof response.status === "number" && response.status < 500) {
        let failureBody: any = null;
        try {
          failureBody = await response.json();
        } catch {
          // Unparseable / empty / HTML: proves no vendor refusal.
          failureBody = null;
        }
        const vendorMessage = kotInBandRefusalMessage(failureBody);
        if (vendorMessage) {
          // PROVEN REJECTION: the POS ANSWERED and refused IN-BAND. This is the
          // only POST outcome that may be retried automatically.
          const rejected: any = new Error(
            `Petpooja KOT push HTTP ${statusLabel} - ${vendorMessage}`.slice(0, 200)
          );
          rejected.petpoojaKotProvenRejection = true;
          // Carried so the park policy can tell a PERMANENT 4xx refusal (a
          // mapping/token fix, never a retry) from a transient one.
          if (typeof response.status === "number") {
            rejected.petpoojaHttpStatus = response.status;
          }
          throw rejected;
        }
      }
      // Ambiguous: the request was written and the outcome is unknown. Parking
      // (not retrying) is what prevents a duplicate kitchen ticket.
      const ambiguousDetail = `Petpooja KOT push HTTP ${statusLabel} — the POS may already hold this KOT`;
      throw markKotAmbiguous(new Error(ambiguousDetail), ambiguousDetail);
    }

    // P1-K: a 200 whose body cannot be parsed is NOT a rejection — the POS may
    // have registered the ticket before the stream was truncated. Wrap it as
    // ambiguous so the catch below parks instead of retrying.
    let result: any;
    try {
      result = await response.json();
    } catch (parseErr: any) {
      throw markKotAmbiguous(
        parseErr,
        `The POS answered HTTP ${response.status ?? 200} with an unreadable body — the KOT may already be at the kitchen (${parseErr?.message || parseErr})`
      );
    }
    // A parseable but non-object body (a bare string, a number) proves nothing
    // about acceptance either.
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw markKotAmbiguous(
        new Error(
          `The POS answered HTTP ${response.status ?? 200} with a non-ack body (${JSON.stringify(result).slice(0, 120)}) — the KOT may already be at the kitchen`
        ),
        "The POS answered with a non-ack body — the KOT may already be at the kitchen"
      );
    }

    // Astra F1 (round 7): a CONTRADICTORY ack. The acceptance predicate below
    // accepts `status:"success"` on its own, so a body that ALSO says
    // success:"0"/0/false would be recorded as an acceptance — with an order id
    // as `synced` + `petpoojaOrderId`, without one as `accepted_unconfirmed`.
    // Both are fabrications: the same body says the POS REFUSED the ticket.
    //
    // A genuine acceptance never carries an explicit negative success, so the
    // contradiction wins and the row is parked. Checked HERE — after the object
    // validation, before `ok`, `posAccepted` and any acceptance write — so no
    // acceptance state can exist to defend.
    const explicitNegativeSuccess =
      result.success === "0" || result.success === 0 || result.success === false;
    if (explicitNegativeSuccess && result.status === "success") {
      const contradictoryDetail =
        "The POS acknowledgement contradicted itself (explicit refusal with a success status) — the KOT may already be at the kitchen";
      throw markKotAmbiguous(new Error(contradictoryDetail), contradictoryDetail);
    }

    // Official SaveOrderResponse signals success as success:"1". A bare
    // status:"success" is NOT a SaveOrder acceptance: the vendor uses that field
    // on other callbacks, and accepting it let a status/menu-shaped body register
    // a KOT that may never have been saved. Unknown shapes are parked as
    // ambiguous rather than accepted or retried.
    const ok =
      result.success === "1" || result.success === 1 || result.success === true;

    // ACK IDENTITY (audit 2026-12-14): `success:"1"` alone does not prove the
    // ack describes OUR ticket. The vendor may echo a failure code, a failed
    // status, or another order/outlet, and accepting that as `synced` marks the
    // WRONG POS ticket while the real kitchen ticket stays live. Only a
    // success-shaped ack is vetoed here: a refusal keeps the existing retry
    // policy below. Absent/empty echoes are accepted exactly as before.
    if (ok) {
      const identityProblem = kotAckIdentityProblem(result, {
        orderId,
        restId: String(resId),
      });
      if (identityProblem) {
        throw markKotAmbiguous(new Error(identityProblem), identityProblem);
      }
    }

    // An ack WITHOUT an order id confirms network relay acceptance by the POS server.
    // Petpooja's sandbox answers {"success":"1","message":"Your order is
    // saved.","restID":"31z58ciw0h","clientOrderID":"<our id>","orderID":"",
    // "code":200} and leaves `orderID` empty. An acceptance confirms that the POS
    // cloud server accepted the payload, NOT that a physical kitchen ticket printed.
    //
    // Deduplication rules:
    //  - When the response is acknowledged with an order ID, record `petpoojaOrderId`.
    //  - When acknowledged without an order ID, record `petpoojaAcceptedNoId: true`.
    //  - NEVER invent a fake POS id or claim `kotPrinted: true` from a relay response.
    //  - Stamp `kotPushedAt` to record when the relay succeeded.
    // Both shapes prevent retry loops from firing duplicate KOTs.
    const petpoojaOrderId =
      result.petpooja_order_id || result.order_id || result.orderID || result.orderId || "";
    // F3 (polish stress sweep): from here on the POS has ACCEPTED the ticket.
    // Recorded in memory BEFORE the first write so a rejected write cannot
    // erase the fact that the POST was acknowledged.
    if (ok) {
      posAccepted = true;
      posAcceptedOrderId = String(petpoojaOrderId || "");
      // Refresh the generation base from the CURRENT document before the
      // acceptance write: a staff decision that landed while the POST was in
      // flight (e.g. `petpoojaRetryCoversNextAcceptance`) belongs to this
      // acceptance and must be honoured by the fields written below.
      try {
        const freshSnap = await orderDoc.ref.get();
        const freshData = (freshSnap?.exists ? freshSnap.data() : undefined) as any;
        if (freshData) acceptanceBaseOrder = freshData;
      } catch {
        // Best-effort: fall back to the claim-time snapshot.
      }
      try {
        posAcceptedAckBody = JSON.stringify(result).slice(0, 500);
      } catch {
        posAcceptedAckBody = null;
      }
    }
    if (ok && petpoojaOrderId) {
      await orderDoc.ref.set(
        {
          petpoojaOrderId,
          petpoojaStatus: "synced",
          petpoojaSyncStatus: "synced",
          petpoojaEnableDelivery: currentEnableDelivery,
          ...acceptanceGenerationFields(acceptanceBaseOrder),
          // KOT-IDEMPOTENCY: the client key and its result land in the SAME
          // write as the acceptance, so the two can never disagree.
          ...kotIdempotencyAcceptanceFields(idempotencyKey),
          // KOT Truth: A relay response is network acceptance by the POS server,
          // NOT physical-printer proof. Do NOT manufacture kotPrinted or kotPrintedAt.
          // kotPushedAt records the successful relay timestamp; genuine historical
          // printer evidence (if any) is preserved via merge.
          kotPushedAt: FieldValue.serverTimestamp(),
          petpoojaPushClaimedAt: null,
          petpoojaClaimedAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      return true;
    }
    if (ok) {
      await orderDoc.ref.set(
        {
          petpoojaAcceptedNoId: true,
          petpoojaAcceptedNoIdAt: FieldValue.serverTimestamp(),
          ...acceptanceGenerationFields(acceptanceBaseOrder),
          // KOT-IDEMPOTENCY: same merge as the acceptance above.
          ...kotIdempotencyAcceptanceFields(idempotencyKey),
          // Kept verbatim so an operator can see the vendor really did omit
          // the id rather than trusting our summary of it.
          petpoojaAcceptedNoIdAck: JSON.stringify(result).slice(0, 500),
          // Accepted-but-unconfirmed: the POS relay took the payload but issued
          // no id we can reconcile against. Never "synced" (that asserts the
          // KOT is traceable at the outlet) and never pending_retry (a retry
          // could print a DUPLICATE KOT). The pending-alert worker watches this
          // state so an operator verifies the ticket at the POS.
          petpoojaStatus: "accepted_unconfirmed",
          petpoojaSyncStatus: "accepted_unconfirmed",
          petpoojaEnableDelivery: currentEnableDelivery,
          // KOT Truth: An ID-less relay acceptance confirms the POS server accepted
          // the payload, NOT that a physical kitchen ticket was printed.
          // Do NOT manufacture kotPrinted or kotPrintedAt.
          kotPushedAt: FieldValue.serverTimestamp(),
          petpoojaPushClaimedAt: null,
          petpoojaClaimedAt: null,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} accepted by POS but the response carried no order id — marked accepted_unconfirmed, NOT queued for retry (a retry would duplicate the KOT) and alerted for operator verification`
      );
      return true;
    }
    // Astra F1: a 2xx object without a recognised success is only a PROVEN
    // rejection when it carries an explicit in-band refusal (success
    // "0"/0/false). Anything else — {}, {status:"error"}, a bare {message} —
    // does not prove the POS refused, so it is AMBIGUOUS: park for
    // reconciliation instead of re-POSTing the same order.
    const inBandRefusal = kotInBandRefusalMessage(result);
    if (!inBandRefusal) {
      const ambiguousDetail = `The POS answered HTTP ${response.status ?? 200} without a recognised or refused acknowledgement — the KOT may already be at the kitchen`;
      throw markKotAmbiguous(new Error(ambiguousDetail), ambiguousDetail);
    }
    const rejected: any = new Error(
      `Petpooja KOT push HTTP ${response.status ?? 200} — ${inBandRefusal}`.slice(0, 200)
    );
    rejected.petpoojaKotProvenRejection = true;
    throw rejected;
  } catch (err: any) {
    console.warn(`[Petpooja KOT Push Error] Order ${orderId}: ${err.message}`);

    // Guarded re-read (finding: duplicate-KOT race): if a racing caller's
    // push landed while ours failed, the order IS at the kitchen — never
    // regress it to pending_retry (the retry would ring the kitchen twice)
    // and never lose the winner's synced state. The transaction also reads
    // the FRESH retry count so two concurrent failures don't both write +1
    // off the same stale base. Releases our claim either way.
    let pushedByRacer = false;
    let parked = false;
    /**
     * W2-R6-F2: true when no atomic failure write could be committed (the
     * guarded transaction threw, or the datastore has none). The row is then
     * deliberately left untouched for the crash lane / an operator.
     */
    let guardedFailureWriteUnavailable = false;
    // R4b: a structural refusal (unverified POS ids) is NOT retryable — the
    // mapping will not fix itself. Park it for an operator instead of feeding
    // the retry worker a guaranteed failure. PAY-16: an option that is not on
    // the menu is the same class (the kitchen cannot cook an unknown add-on).
    //
    // #2: the same class covers every deterministic PRE-POST refusal, recognised
    // structurally — never by message text: `PetpoojaStructuralError` (incl.
    // `PetpoojaKotBlockedError`), the typed `BlockedConfigurationError` family
    // from financials/taxAmounts, and the pricing engine's deterministic
    // input/config codes thrown while repricing in `ensure…Pricing` (its 503
    // outage codes stay retryable and are deliberately NOT in this set).
    // All of these park `blocked_configuration` below with the retry count
    // untouched (`classifyKotFailure` also classes them `never_sent`).
    const structural =
      err instanceof PetpoojaStructuralError || isBlockedConfigurationError(err)
        ? err
        : ["ITEM_OPTION_UNVERIFIED", "ITEM_OPTION_REQUIRED", "ITEM_OPTION_LIMIT", "ITEM_OPTION_UNAVAILABLE"].includes(
              String(err?.code || "")
            )
          ? new PetpoojaStructuralError([
              {
                field: "OrderItem.details[].options",
                reason: String(err?.message || "order option could not be verified"),
              },
            ])
          : [
              "ITEM_PRICE_UNVERIFIED",
              "ITEM_UNAVAILABLE",
              "ORDER_TYPE_UNSUPPORTED",
              "BRANCH_CONFIG_REQUIRED",
              "BRANCH_CONFIG_INVALID",
              "PACKAGING_FEE_INVALID",
              "DELIVERY_FEE_REQUIRED",
              "UNPRICEABLE",
            ].includes(String(err?.code || ""))
            ? new PetpoojaStructuralError([
                {
                  field: "OrderItem.details[].price",
                  reason: String(err?.message || "order could not be priced from the catalog"),
                },
              ])
            : null;
    const kotFailureClass = classifyKotFailure(err);
    const rejectionHttpStatus = Number((err as any)?.petpoojaHttpStatus);
    // A 4xx in-band refusal (other than the genuinely retryable 408/425/429) is
    // PERMANENT: re-POSTing the identical payload can never succeed, so burning
    // the full budget (5 attempts over ~75 min) only delays the fix the operator
    // must make (token/mapping) and ends in the same manual KOT. Dead-letter it
    // immediately instead of retrying a refusal that will never change.
    const permanentRejection =
      structural !== true &&
      kotFailureClass !== "ambiguous" &&
      Number.isFinite(rejectionHttpStatus) &&
      rejectionHttpStatus >= 400 &&
      rejectionHttpStatus < 500 &&
      ![408, 425, 429].includes(rejectionHttpStatus);
    const definitiveFailure = structural || permanentRejection;
    const parkedStatus = definitiveFailure
      ? structural
        ? "blocked_configuration"
        : "failed"
      : "pending_retry";
    // Attempt number for the snapshot only. The retry count itself is written
    // ONLY inside the guarded transaction, from its fresh read (W2-R6-F2: there
    // is no unguarded fallback write any more).
    let retryForSnapshot = definitiveFailure
      ? Number(order.petpoojaRetryCount) || 0
      : (Number(order.petpoojaRetryCount) || 0) + 1;

    // TRANSPORT-AMBIGUITY (stress sweep 2026-10-24, K1; widened 2026-11-02,
    // P1-K): if the request MAY have been written, ANY uncertain outcome is
    // ambiguous — a socket reset after the bytes left, a hung/half-read body, a
    // truncated JSON, an unparseable 200. Parking it `pending_retry` re-POSTs
    // the same paid order, and the 5-min worker then prints a DUPLICATE kitchen
    // ticket. Only a proven rejection (the origin answered and refused) or
    // proof the request never left (DNS / refused / connect timeout / one of our
    // own pre-POST checks) may be retried. The crash lane
    // (petpooja.scheduler) already parks ambiguous shapes
    // `reconciliation_required` with NO new POST; the in-process path agrees.
    const kotTransportAmbiguous = !structural && kotFailureClass === "ambiguous";

    // F3: the ack landed but we could not persist it. This write is the
    // reconciliation park; it is intentionally NOT a retry and does NOT touch
    // petpoojaRetryCount. It also records the acceptance marker (POS id, or the
    // accepted-no-id flag) so every later dedupe short-circuits before the POS
    // is ever contacted again. `petpoojaAcceptedUnrecorded` distinguishes this
    // from the transport-ambiguous case for the operator.
    const parkAcceptedUnrecorded = () => ({
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      kotSyncFailed: true,
      // Reuses the existing "do not blind-push" guards (orderPush pre-read +
      // claim transaction) until an operator has verified the physical ticket.
      petpoojaAmbiguousProcessing: true,
      petpoojaAcceptedUnrecorded: true,
      ...(sentEnableDelivery !== null ? { petpoojaEnableDelivery: sentEnableDelivery } : {}),
      // F3 also recorded a POS acceptance, so it is a new acceptance generation
      // like any other AND it was produced by the push this call just made — a
      // decision waiting for its push therefore covers it.
      ...acceptanceGenerationFields(acceptanceBaseOrder),
      ...(posAcceptedOrderId
        ? { petpoojaOrderId: posAcceptedOrderId }
        : {
            petpoojaAcceptedNoId: true,
            petpoojaAcceptedNoIdAt: FieldValue.serverTimestamp(),
            petpoojaAcceptedNoIdSource: "order_push_ack_unpersisted",
          }),
      ...(posAcceptedAckBody ? { petpoojaAcceptedAck: posAcceptedAckBody } : {}),
      lastPetpoojaError: `POS acknowledged the KOT but persisting the acceptance failed: ${err.message}`,
      petpoojaPushClaimedAt: null,
      petpoojaClaimedAt: null,
      updatedAt: FieldValue.serverTimestamp(),
    });

    /** K1: the POS may already hold this KOT — never re-POST it blindly. */
    const parkTransportAmbiguous = () => ({
      petpoojaStatus: "reconciliation_required",
      petpoojaSyncStatus: "reconciliation_required",
      kotSyncFailed: true,
      petpoojaAmbiguousProcessing: true,
      lastPetpoojaError: err.message,
      petpoojaPushClaimedAt: null,
      petpoojaClaimedAt: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (db && typeof (db as any).runTransaction === "function") {
      try {
        const outcome = await (db as any).runTransaction(async (tx: any) => {
          const fresh = await tx.get(orderDoc.ref);
          const data = (fresh.exists ? fresh.data() : undefined) as any;
          if (data) acceptanceBaseOrder = data;
          if (data?.petpoojaOrderId || data?.petpoojaAcceptedNoId) {
            tx.set(
              orderDoc.ref,
              {
                petpoojaClaimedAt: null,
                petpoojaPushClaimedAt: null,
              },
              { merge: true }
            );
            return "won";
          }
          // F3: never re-POST an accepted KOT. Checked before the structural
          // and transport-ambiguity branches because acceptance is PROVEN.
          if (posAccepted) {
            tx.set(orderDoc.ref, parkAcceptedUnrecorded(), { merge: true });
            return "parked_accepted_unsaved";
          }
          // K1: transport-ambiguous POST (timeout/abort after the request was
          // written) — the POS may already hold this KOT. Park for manual
          // reconciliation: NO retry, NO retry-count burn.
          if (!structural && kotTransportAmbiguous) {
            tx.set(orderDoc.ref, parkTransportAmbiguous(), { merge: true });
            return "parked_ambiguous";
          }
          const freshRetry = definitiveFailure
            ? Number(data?.petpoojaRetryCount) || 0
            : (Number(data?.petpoojaRetryCount) || 0) + 1;
          retryForSnapshot = freshRetry;
          tx.set(
            orderDoc.ref,
            {
              petpoojaStatus: parkedStatus,
              petpoojaSyncStatus: parkedStatus,
              petpoojaRetryCount: freshRetry,
              // Backoff: the retry worker must not re-POST on the next 5-min
              // tick. Written in the SAME merge as the retry status so the two
              // can never disagree. A structural refusal
              // (blocked_configuration) is not retried at all, so it carries no
              // schedule.
              petpoojaNextRetryAtMs: definitiveFailure
                ? null
                : petpoojaRetryScheduledAtMs(freshRetry),
              lastPetpoojaError: err.message,
              ...(definitiveFailure ? { kotSyncFailed: true } : {}),
              petpoojaPushClaimedAt: null,
              petpoojaClaimedAt: null,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          return "parked";
        });
        if (outcome === "won") pushedByRacer = true;
        // Every other outcome committed a park: leaving `parked === false` let
        // the plain fallback write below clobber a concurrent racer's
        // successful push that landed after the transaction.
        if (
          outcome === "parked" ||
          outcome === "parked_ambiguous" ||
          outcome === "parked_accepted_unsaved"
        ) {
          parked = true;
        }
      } catch (txErr: any) {
        // W2-R6-F2 — FAIL CLOSED. The guarded transaction did not commit, so
        // this caller knows NOTHING about the row's current state: the
        // transaction itself is what makes the failure write conditional on a
        // fresh read. The old plain `set` fallback could therefore regress a
        // concurrent `synced` acceptance back to `pending_retry` /
        // `reconciliation_required` (a merge keeps the acceptance id but
        // replaces the acceptance STATE), which is exactly the "non-atomic
        // fallback" the fail-closed rule forbids. No order write happens here:
        // the row keeps its claims and the scheduler's crash lane (or an
        // operator) owns it — an expired send claim parks it for reconciliation
        // without a second POST.
        guardedFailureWriteUnavailable = true;
        console.warn(
          `[Petpooja KOT Push] guarded failure write failed for order ${orderId} — writing NOTHING (fail closed); the crash lane / an operator owns the row:`,
          txErr?.message || txErr
        );
      }
    }
    if (pushedByRacer) {
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} was pushed by a concurrent caller — keeping synced state, no pending_retry`
      );
      return true;
    }

    if (!parked) {
      // W2-R6-F2 — no guarded write committed above, so NO order write may
      // happen here (neither after a failed transaction nor on a datastore
      // without `runTransaction`). A read-then-write fallback cannot be made
      // conditional on the state it read, and the row's claims are deliberately
      // left intact for the crash lane's transactional recheck.
      guardedFailureWriteUnavailable = true;
      console.warn(
        `[Petpooja KOT Push] Order ${orderId} failure write skipped (no atomic recheck available) — leaving the row to the crash lane / an operator; no pending_retry or park was written`
      );
    }

    await captureErrorSnapshot({
      source: "petpooja",
      // A structural refusal is an operator action, not a transient failure; a
      // KOT the POS accepted but we could not record is a lost-ticket hazard
      // (the kitchen may be cooking an order no system tracks) — page, do not
      // bury it at medium.
      severity: posAccepted || structural ? "high" : "medium",
      message: posAccepted
        ? `Petpooja POS ACKNOWLEDGED the KOT for order ${orderId} but the acceptance could not be persisted — ${
            guardedFailureWriteUnavailable
              ? "no atomic park could be written, so the row keeps its claims for the crash lane (no re-POST by this caller)"
              : "parked reconciliation_required with NO retry (an automatic re-POST would duplicate the ticket)"
          }: ${err.message}`
        : structural
          ? `Petpooja KOT blocked for order ${orderId} (${parkedStatus}) — ${err.message}`
          : `Petpooja KOT Push failed for order ${orderId} (Attempt ${retryForSnapshot})${
              guardedFailureWriteUnavailable
                ? " — NO failure state was written (no atomic recheck); the crash lane / an operator owns the row"
                : ""
            }: ${err.message}`,
      orderId,
      branchId,
    });

    return false;
  }
}
