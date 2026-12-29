import { db } from "../../core/firebase";
import { config, assertLivePetpoojaContext } from "../../config/env";
import { captureErrorSnapshot } from "../../core/errors";
import { getPetpoojaConfig, assertPetpoojaEnabled } from "./client";
import { interpretPackaging, itemPackingCharge, selectRestaurantDetails } from "./packaging";
import {
  addonGroupIndex,
  buildItemCustomizationsDetailed,
  effectiveItemPrice,
  hasPricedVariation,
  usableAddonOptions,
  variationAddonContract,
} from "./menuMapper";
import { FieldValue } from "firebase-admin/firestore";
import { assertBranchAccess, type StaffCaller } from "../../core/middleware";
import { loadBranchSecrets } from "../branches/branchSecrets";
import { loadPendingPosSyncDivergenceWantMap } from "./posSyncDivergence";
import {
  acquireMenuSyncLease,
  releaseMenuSyncLease,
  isMenuSyncBusyError,
  isMenuSyncLeaseUnavailableError,
} from "./menuSyncLease";
import { degradedReasonsForSyncLog, type PetpoojaSyncState } from "./status";
import { extractPetpoojaRestIdDetailed } from "./webhookAudit";
import {
  stockTripletPatch,
  stockVersionBumpPatch,
} from "../products/stockVersionTrigger";
import {
  effectiveStockValue,
  hasStockTripletChanged,
  stockVersionOf,
} from "../products/stockFields";

export interface PetpoojaMenuItem {
  itemid: string;
  itemname: string;
  // Both spellings are kept: the legacy `item_description` the mapper used to
  // read, and `itemdescription` — the name the real push actually sends
  // (non-empty on 110/166 captured items). Same alias-tolerance as orderPush.
  item_description?: string;
  itemdescription?: string;
  price: string | number;
  itemcategoryname: string;
  itemcategoryid: string;
  // The real push keys the item's category as `item_categoryid` and joins it to
  // the top-level `categories[].categoryid` for the NAME; `itemcategoryid` is
  // the legacy spelling that was all the mapper read. The vendor sends a string
  // today, but a number is tolerated and normalised with `String(...)` on write.
  item_categoryid?: string | number;
  in_stock: string | number | boolean;
  item_attributeid?: string | number; // 1 = Veg, 2 = NonVeg, 3 = Egg (vendor spellings)
  // Capture-only (#23): raw scalar order-type codes (e.g. "1,2,3"). Vendor
  // code meanings are UNCONFIRMED, so this is stored as metadata + censused,
  // never used to gate delivery availability.
  item_ordertype?: string | number;
  itemimageurl?: string;
  item_image_url?: string;
  image_url?: string;
  image?: string;
  addon_groups?: any[];
  itemallowvariation?: string | number | boolean;
  variation?: unknown[];
  // TAX METADATA (capture-only, 2026-10-26): the save_order side needs each
  // item's tax rows + inclusivity, and the reference records that the mapper
  // dropped all of it (§17.8: "Tax does not reach the product document").
  // spellings: `item_tax` is a CSV of tax ids ("3928,3929"), resolved through
  // the top-level `taxes[]; `tax_inclusive` arrives as boolean/string.
  item_tax?: string | number;
  tax_inclusive?: string | number | boolean;
  gst_type?: string;
}

export type DocIdAnomalyReason =
  | "empty_or_missing_id"
  | "contains_slash"
  | "reserved_name"
  | "exceeds_1500_bytes"
  | "invalid_composed_id";

/**
 * Validates a document ID according to Firestore constraints:
 * - non-empty
 * - no forward slash ('/')
 * - not reserved ('.' or '..' or matching /^__.*__$/)
 * - UTF-8 byte length <= 1500
 */
export function classifyDocIdAnomaly(id: unknown): DocIdAnomalyReason | null {
  if (id === undefined || id === null) {
    return "empty_or_missing_id";
  }
  if (typeof id !== "string" && typeof id !== "number") {
    return "empty_or_missing_id";
  }
  const str = String(id);
  // Emptiness detection: use trim only to detect empty or whitespace-only IDs
  if (str.trim().length === 0) {
    return "empty_or_missing_id";
  }
  if (str.includes("/")) {
    return "contains_slash";
  }
  if (str === "." || str === ".." || /^__.*__$/.test(str)) {
    return "reserved_name";
  }
  if (Buffer.byteLength(str, "utf8") > 1500) {
    return "exceeds_1500_bytes";
  }
  return null;
}

export function isValidFirestoreDocId(id: unknown): id is string {
  return typeof id === "string" && classifyDocIdAnomaly(id) === null;
}

// ---------------------------------------------------------------------------
// TAX METADATA CAPTURE (2026-10-26)
//
// The menu push carries the outlet's tax catalogue (`taxes[]`), each item's
// tax-group membership (`item_tax: "3928,3929"`) and its inclusivity
// (`tax_inclusive`). None of it reached a document before — the reference
// records §17.8 "Tax does not reach the product document", so the order push
// could not read provenance-backed tax semantics and silently kept sending
// unrelated default row ids. The capture below is RECORD-ONLY + PROVENANCE:
// it never rewrites the pricing engine, never flips GST liability, and never
// invents a rate the feed did not send. Unsupported shapes are counted and
// surfaced honestly (vendor decision needed) instead of silently flattened.
// ---------------------------------------------------------------------------

export interface CapturedPetpoojaTaxRow {
  /** Vendor tax row id, e.g. "3928". */
  id: string;
  /** Row title exactly as the feed names it, "" when absent (never invented). */
  name: string;
  /** Numeric rate (e.g. 2.5). Only rows with a parseable rate > 0 are captured. */
  rate: number;
}

export interface TaxCatalogueCapture {
  rows: CapturedPetpoojaTaxRow[];
  /** Rows in the feed that could not be captured (supports the census). */
  unsupported: number;
  unsupportedReasons: string[];
  /** True when the payload carried a `taxes` member at all. */
  payloadHadTaxes: boolean;
}

/** Accepts number | "2.5" — everything else is not a rate. */
function parseTaxRate(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function captureTaxCatalogue(rawTaxes: unknown): TaxCatalogueCapture {
  const capture: TaxCatalogueCapture = {
    rows: [],
    unsupported: 0,
    unsupportedReasons: [],
    payloadHadTaxes: Array.isArray(rawTaxes) || (typeof rawTaxes === "object" && rawTaxes !== null),
  };
  if (!Array.isArray(rawTaxes)) {
    if (capture.payloadHadTaxes) {
      capture.unsupportedReasons.push(`taxes member is not an array (${typeof rawTaxes})`);
      capture.unsupported = 1;
    }
    return capture;
  }
  for (const row of rawTaxes) {
    if (!row || typeof row !== "object") {
      capture.unsupported++;
      capture.unsupportedReasons.push("tax row is not an object");
      continue;
    }
    const r = row as Record<string, unknown>;
    const idRaw = r.id ?? r.tax_id ?? r.taxid;
    const id = idRaw === undefined || idRaw === null ? "" : String(idRaw).trim();
    if (!id) {
      capture.unsupported++;
      capture.unsupportedReasons.push("tax row carries no id");
      continue;
    }
    const rate =
      parseTaxRate(r.rate) ??
      parseTaxRate(r.tax_rate) ??
      parseTaxRate(r.tax_percentage) ??
      parseTaxRate(r.percentage) ??
      parseTaxRate(r.percent) ??
      parseTaxRate(r.tax);
    if (rate === null || rate <= 0) {
      capture.unsupported++;
      capture.unsupportedReasons.push(
        `tax row ${id} carries no parseable positive rate (fields seen: ${Object.keys(r)
          .filter((k) => /rate|percent|pct/i.test(k))
          .join(", ") || "none"})`
      );
      continue;
    }
    const nameRaw = r.title ?? r.name ?? r.tax_name ?? r.taxname;
    capture.rows.push({
      id,
      name: nameRaw === undefined || nameRaw === null ? "" : String(nameRaw),
      rate,
    });
  }
  return capture;
}

/** `item_tax` is a CSV of tax ids; "" / undefined mean "nothing captured". */
export function parseItemTaxCsv(raw: unknown): string[] {
  if (raw === undefined || raw === null || String(raw).trim() === "") return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * `tax_inclusive` decodes STRICTLY: true ← true/"1"/1; false ← false/"0"/0;
 * any OTHER shape returns null (recorded as-is — never coerced, never guessed).
 */
export function parseTaxInclusiveFlag(raw: unknown): boolean | null {
  if (raw === true) return true;
  if (raw === false) return false;
  if (raw === 1 || raw === "1") return true;
  if (raw === 0 || raw === "0") return false;
  return null;
}

/**
 * Veg decode (#23), matching the customer app's unknown-preserving
 * semantics (`mapProductDoc`: only a boolean is a diet claim; anything else
 * renders no mark): "1"/1 is veg; the evidenced non-veg codes "0"/0 and
 * "2"/2 (references/petpooja_save_order_api.md §17.5: the payload's own
 * attributes decode 2 = non-veg) are non-veg. EVERYTHING else — absent,
 * null, present empty/whitespace string, unrecognised codes, booleans,
 * arrays/objects — is UNKNOWN (`null`), never a guessed veg claim. The old
 * default wrote `true` for an absent flag, turning unknown and non-veg
 * items into veg ones.
 */
export function resolvePetpoojaIsVeg(raw: unknown): boolean | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "1") return true;
    if (trimmed === "0" || trimmed === "2") return false;
    return null;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw === 1) return true;
    if (raw === 0 || raw === 2) return false;
    return null;
  }
  return null;
}

/**
 * `item_ordertype` capture (#23): the raw scalar (trimmed string, or a
 * finite number stringified), capped; anything else records null. Stored
 * as `petpoojaItemOrderType` metadata + censused only — the vendor codes
 * are unconfirmed, so delivery availability is NEVER gated on this.
 */
export function captureItemOrderType(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" ? null : trimmed.slice(0, 128);
  }
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw).slice(0, 128);
  return null;
}

/**
 * Builds `categoryid -> categoryname` from the payload's top-level `categories`
 * array — the join the push's item-level `item_categoryid` needs to resolve a
 * human name. The vendor sends the id on the ITEM (`item_categoryid`, e.g.
 * "90750") and the name only in the top-level catalog
 * (`categories[].categoryid` / `categories[].categoryname`), so neither side
 * alone is enough.
 *
 * The whole shape is guarded: `categories` may be absent, not an array, or
 * carry entries that are not objects or miss either key. A malformed catalog
 * degrades to the item's own legacy `itemcategoryname` (then "Other") — it must
 * never throw, and it must never turn an id the payload DID carry into "Other".
 *
 * A repeated `categoryid` is FIRST-wins: the first catalogued name for an id is
 * the one that survives, and later duplicates are ignored (see below).
 */
function buildCategoryNameMap(categories: any): Map<string, string> {
  const names = new Map<string, string>();
  if (!Array.isArray(categories)) return names;
  for (const entry of categories) {
    if (!entry || typeof entry !== "object") continue;
    const id = entry.categoryid;
    const name = entry.categoryname;
    if (id === undefined || id === null || String(id).trim() === "") continue;
    // An entry with no usable name cannot name anything — skip it so the item
    // falls through to the legacy name rather than to an empty string.
    if (typeof name !== "string" || name.trim() === "") continue;
    // FIRST-wins, NOT last-wins: the map is a join against the vendor's own
    // catalog, so the first name catalogued for an id is the one that survives.
    // A payload that repeats a `categoryid` previously let the LAST duplicate
    // overwrite the earlier entries; the earliest entry now wins and later
    // duplicates are ignored. The check is `!names.has(...)` (not `set` alone)
    // so the choice is explicit rather than an overwrite side effect.
    if (!names.has(String(id))) names.set(String(id), name);
  }
  return names;
}

/**
 * The vendor's documented Push Menu `in_stock` encoding
 * (`references/petpooja_save_order_api.md` §22, verified demo resubmission
 * 2026-10-28):
 *
 *   "The native item editor defines stock2 as **Do Not Track**, stock1 as In
 *    Stock, stock0 as Out Of Stock."
 *
 * So the flag is THREE-valued, not a boolean:
 *
 *   1 / "1" / true  -> In Stock      -> available
 *   0 / "0" / false -> Out Of Stock  -> unavailable
 *   2 / "2"         -> Do Not Track  -> the vendor asserts NOTHING. Keep the
 *                                      item's current state: a staff 86
 *                                      survives, and a priced SKU the vendor
 *                                      does not stock-control stays orderable.
 *
 * A value outside that table is NOT read as "out of stock". The old default
 * policy did exactly that, and a real 166-item push carrying `"2"` on every
 * line rendered the whole catalogue Sold Out (audit A5 finding 3). An
 * unknown value keeps the current state too and raises ONE operator alert.
 *
 * An ABSENT field is the vendor saying nothing at all — same handling as
 * "Do Not Track", without an alert.
 */
type PushStockFlag = "available" | "unavailable" | "keep" | "unknown";

const DO_NOT_TRACK_VALUES = new Set<string>(["2"]);

function resolvePushStockFlag(raw: unknown): PushStockFlag {
  if (raw === 1 || raw === "1" || raw === true) return "available";
  if (raw === 0 || raw === "0" || raw === false) return "unavailable";
  // Absent/null: the field was not sent, so no stock assertion was made.
  if (raw === undefined || raw === null) return "keep";
  if (typeof raw === "string" && DO_NOT_TRACK_VALUES.has(raw.trim())) return "keep";
  if (typeof raw === "number" && raw === 2) return "keep";
  return "unknown";
}

/**
 * Resolve a Push Menu item's effective availability from its §22 flag.
 *
 * Two rules, in order:
 *   1. An unpriced item is NEVER sellable — missing/variation-only prices were
 *      the reason 81 SKUs could otherwise become ₹0 orders. This outranks
 *      every flag, including "Do Not Track".
 *   2. Otherwise the flag decides: In Stock / Out Of Stock are explicit, and
 *      Do Not Track (or an unrecognised value) KEEPS the item's current state.
 *      `currentInStock` is the value already on the product document; when the
 *      document is new, there is no state to keep and a PRICED item stays
 *      sellable — a vendor that does not track stock is not asserting "86'd",
 *      and an encoding we cannot read must never take a catalogue dark.
 */
function resolvePushStock(
  flag: PushStockFlag,
  price: unknown,
  currentInStock: unknown
): boolean {
  const priceKnown = Number.isFinite(Number(price)) && Number(price) > 0;
  if (!priceKnown) return false;
  if (flag === "available") return true;
  if (flag === "unavailable") return false;
  // keep / unknown: the document's own state wins; a fresh doc is sellable.
  return typeof currentInStock === "boolean" ? currentInStock : true;
}

/**
 * A usable item name is a non-empty string. Anything else (missing, null,
 * number, object) would write a non-string `name` — real Firestore rejects
 * `undefined` outright and aborts the whole chunk — so such a row is skipped
 * (counted malformed) instead of poisoning its chunk-mates.
 */
function isUsableItemName(raw: unknown): raw is string {
  return typeof raw === "string" && raw.trim().length > 0;
}

/**
 * Coerce an optional vendor string field safely: strings pass through
 * (capped), finite numbers stringify, everything else falls back. Never
 * writes an object/array/undefined into a string-typed product field.
 */
function safeOptionalString(raw: unknown, fallback: string, maxLength: number): string {
  if (typeof raw === "string") return raw.slice(0, maxLength);
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw).slice(0, maxLength);
  return fallback;
}

/**
 * One product document as observed by the pre-run catalogue snapshot: the stock
 * state the §22 keep/unknown flags inherit, and the fields the delist/restore
 * pass decides on. `owned` mirrors `isSyncOwnedProduct` at snapshot time.
 */
interface CatalogueRow {
  ref: any;
  itemId: string;
  inStock: unknown;
  isAvailable: unknown;
  available: unknown;
  /** `stockVersion` at snapshot time — the fence against a newer 86 write. */
  stockVersion: number;
  delisted: boolean;
  owned: boolean;
}

/**
 * Bounded escape from the monotonic delist baseline. Consecutive
 * truncated-feed refusals are counted on the branch; at this threshold a
 * stable-id HIGH snapshot asks an operator to confirm a legitimate shrink by
 * setting `petpoojaDelistBaselineAckCount` (= the refusal count quoted in
 * that snapshot) and `petpoojaDelistBaselineAckAt` on the branch document.
 * The NEXT sync honours a matching ack and resets the baseline for that run
 * only. A single push can never delist past the guard on its own: without
 * both the consecutive refusals and the explicit ack it is still refused.
 */
export const DELIST_BASELINE_RESET_REFUSAL_THRESHOLD = 3;

export function delistBaselineResetSnapshotId(branchId: string): string {
  return `petpooja_delist_baseline_${String(branchId).replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

export function isDelistBaselineAckHonoured(
  refusalCountBefore: number,
  ackCount: unknown,
  ackAt: unknown
): boolean {
  const ackAtPresent =
    ackAt !== undefined &&
    ackAt !== null &&
    ackAt !== false &&
    ackAt !== 0 &&
    !(typeof ackAt === "string" && ackAt.trim() === "");
  const ack = Number(ackCount) || 0;
  return (
    refusalCountBefore >= DELIST_BASELINE_RESET_REFUSAL_THRESHOLD &&
    ack >= refusalCountBefore &&
    ackAtPresent
  );
}

/**
 * The shrink an operator ack actually confirmed. Persisted on the branch
 * when the threshold refusal raises its stable snapshot, so an ack minted
 * for one feed (e.g. a stable 60-of-100 shrink) cannot be replayed against
 * a DIFFERENT shrink (e.g. a later 10-item feed): the next sync honours the
 * ack only when its own feed-present / candidate / baseline counts match
 * this context exactly. No persisted context means no bound ack to honour —
 * the run is a fresh refusal, which re-escalates and persists fresh context.
 */
export interface DelistBaselineAckContext {
  feedPresentCount: number;
  candidateCount: number;
  baselineCount: number;
}

function ackContextCount(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/** Reads the persisted ack context (flat fields, aliases, or the nested object). */
export function parseDelistBaselineAckContext(data: any): DelistBaselineAckContext | null {
  if (!data || typeof data !== "object") return null;
  const nested =
    data.petpoojaDelistBaselineAckContext &&
    typeof data.petpoojaDelistBaselineAckContext === "object"
      ? (data.petpoojaDelistBaselineAckContext as Record<string, unknown>)
      : null;
  const pick = (...values: unknown[]): number | null => {
    for (const value of values) {
      const n = ackContextCount(value);
      if (n !== null) return n;
    }
    return null;
  };
  const feedPresentCount = pick(
    nested?.feedPresentCount,
    data.petpoojaDelistBaselineAckFeedPresentCount,
    data.petpoojaDelistBaselineAckKnownFeedCount,
    data.petpoojaDelistEscalationFeedPresentCount
  );
  const candidateCount = pick(
    nested?.candidateCount,
    nested?.delistCandidateCount,
    data.petpoojaDelistBaselineAckCandidateCount,
    data.petpoojaDelistBaselineAckDelistCandidateCount,
    data.petpoojaDelistEscalationCandidateCount
  );
  const baselineCount = pick(
    nested?.baselineCount,
    nested?.knownItems,
    data.petpoojaDelistBaselineAckBaselineCount,
    data.petpoojaDelistBaselineAckKnownItems,
    data.petpoojaDelistEscalationBaselineCount
  );
  if (feedPresentCount === null || candidateCount === null || baselineCount === null) {
    return null;
  }
  return { feedPresentCount, candidateCount, baselineCount };
}

/** Exact match: a bound ack confirms ONE shrink shape, not a similar one. */
export function delistBaselineAckMatchesContext(
  expected: DelistBaselineAckContext | null | undefined,
  actual: DelistBaselineAckContext
): boolean {
  return Boolean(
    expected &&
      expected.feedPresentCount === actual.feedPresentCount &&
      expected.candidateCount === actual.candidateCount &&
      expected.baselineCount === actual.baselineCount
  );
}

/** Result of one completed menu sync (see syncPetpoojaMenuInternal). */
export interface PetpoojaMenuSyncResult {
  itemCount: number;
  categoriesCount: number;
  /** Additive readiness truth (same fields the sync-log row carries). */
  catalogueReady: boolean;
  availabilityWarning: string | null;
  syncState: PetpoojaSyncState;
  degradedReasons: string[];
  prunedCount: number;
  skippedPruneReason: string | null;
  simulated: boolean;
  error: string | null;
}

/**
 * Public menu-sync entrypoint (#10): EVERY caller — hourly scheduler sweep,
 * staff-triggered `/petpooja/syncMenu`, vendor menu PUSH
 * (`handlePetpoojaMenuWebhook`) — goes through the per-branch owner-fenced
 * lease in `menuSyncLease` before any catalog work starts, and the lease is
 * released in a `finally` when the run finishes (success or throw).
 *
 * Busy/unavailable behaviour per entrypoint (all fail-closed, none queue):
 *   - manual staff route: `MenuSyncBusyError` -> typed 409 (index route);
 *     lease-store fault -> typed 503.
 *   - vendor PUSH: both errors -> 503 via `menuSyncFailureStatus`. Vendor
 *     retry semantics are UNCONFIRMED (the vendor may never redeliver a
 *     503), so this is a deliberate fail-closed choice over concurrent
 *     ingest: a dropped push is recovered by the next hourly pull, while a
 *     raced double-ingest corrupts silently.
 *   - scheduler sweep: the typed rejection is logged here and by the
 *     sweep's allSettled handling; the next hourly tick retries. (The
 *     scheduler module itself is intentionally untouched by this change.)
 *
 * The cheap guards (staff branch access, zero-mock production ban) run
 * BEFORE the lease so a lease-store fault can never mask a 403/mock refusal.
 */
export async function syncPetpoojaMenu(
  branchId: string,
  caller?: StaffCaller,
  incomingMenu?: any
): Promise<PetpoojaMenuSyncResult> {
  if (caller) assertBranchAccess(caller, branchId);
  assertLivePetpoojaContext(`menu sync for branch ${branchId}`);
  let lease;
  try {
    lease = await acquireMenuSyncLease(branchId);
  } catch (err: any) {
    const kind = isMenuSyncBusyError(err)
      ? "busy (another menu sync holds this branch's lease)"
      : isMenuSyncLeaseUnavailableError(err)
        ? "lease store unavailable (failing closed)"
        : "lease acquisition failed";
    console.warn(
      `[Petpooja Menu Sync] branch ${branchId} menu sync SKIPPED — ${kind}: ${err?.message || err}`
    );
    throw err;
  }
  try {
    return await syncPetpoojaMenuInternal(branchId, caller, incomingMenu);
  } finally {
    await releaseMenuSyncLease(lease);
  }
}

/**
 * Synchronizes menu from Petpooja endpoint into the canonical `products`
 * collection — the single menu source both apps read (Partner filters by
 * `branchId`, Delivery by `restId`). `petpoojaItemId` is the join key for
 * 86-ing in both directions. Legacy `petpooja_products` /
 * `petpooja_categories` / `menu/{branch}/…` collections are deprecated.
 *
 * Internal: only `syncPetpoojaMenu` (the lease-holding wrapper above) calls
 * this. The asserts at its head are repeated deliberately so the invariants
 * hold even if a future caller reaches for the internal directly.
 */
async function syncPetpoojaMenuInternal(
  branchId: string,
  caller?: StaffCaller,
  incomingMenu?: any
): Promise<PetpoojaMenuSyncResult> {
  // Staff boundary: branch-A staff cannot sync Branch-B's menu.
  if (caller) assertBranchAccess(caller, branchId);
  // ZERO-MOCK runtime gate: the canned catalog below must never be written
  // into the live `products` collection a real app is ordering from.
  assertLivePetpoojaContext(`menu sync for branch ${branchId}`);
  // DISABLED BRIDGE (OUTBOUND ONLY): PETPOOJA_ENABLED=false refuses the Menu API
  // pull and the canned mock catalog — a disabled integration must never report
  // a synced catalogue. The authenticated INBOUND push (`incomingMenu`, the
  // vendor's own body) is deliberately NOT gated here: it costs no outbound
  // call and is how an operator corrects the catalogue while the bridge is off.
  if (!(incomingMenu && Array.isArray(incomingMenu.items))) {
    assertPetpoojaEnabled(`menu pull for branch ${branchId}`);
  }
  // Wall-clock start of this handler run: bounds the per-SKU write phase to a
  // 40s budget inside the 60s Cloud Function timeout (see flushPendingWrites).
  const menuSyncStartedAtMs = Date.now();
  const MENU_SYNC_WRITE_BUDGET_MS = 40_000;
  // Resolve the Petpooja restID for this branch (ops links outlets via
  // branches/{id}.petpoojaStoreId — Runbook §5). Loop 6: FAIL CLOSED on
  // unlinked branches or failed lookups — the old fallback sent our internal
  // branchId as rest_id and wrote the WRONG outlet's menu into this branch's
  // prod_<branch>_* docs. The scheduler (allSettled) and the route (500)
  // both tolerate the throw; unlinked branches sync nothing until ops links
  // them.
  let restId: string;
  // Previous sync's reported catalogue size (branches/{id}.petpoojaItemCount)
  // and the size observed by this run's tombstone scan. F7 uses both to decide
  // whether a feed is a genuine removal or a TRUNCATED payload.
  let previousItemCount = 0;
  let observedItemCount = 0;
  // The branch's stored packaging contract, frozen at branch load (#24): a
  // tax-only push merges its two tax fields into THIS object instead of
  // clobbering the stored charge with a fresh partial contract.
  let existingBranchPackaging: any = null;
  // Delist-baseline escape state (see isDelistBaselineAckHonoured). The
  // "before" count is frozen at branch load so every decision this run makes
  // is against the state the operator actually acknowledged.
  let delistRefusalCountBefore = 0;
  let delistRefusalCount = 0;
  let delistBaselineAckCount = 0;
  let delistBaselineAckAt: unknown = null;
  // The shrink shape the ack was minted against (persisted at escalation).
  // Frozen at branch load like the refusal count; null = no bound context.
  let delistBaselineAckContext: DelistBaselineAckContext | null = null;
  // SEC-11: the outlet binding (and the vendor credential map) moved to the
  // brand-only `branch_secrets/{branchId}`. The ONLY legacy read is inside
  // `loadBranchSecrets` itself (non-strict mode, alerted); in strict mode a
  // `branches.petpoojaStoreId`-only outlet refuses the live sync below.
  const linkedStoreId = await loadBranchSecrets(branchId).then(
    (s) => s.petpoojaStoreId,
    (err: any) => {
      // Log ONLY the error code: a Firestore message can echo the credential doc.
      const code =
        typeof err?.code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(err.code) ? err.code : "UNKNOWN";
      console.warn(`[Petpooja Menu Sync] branch_secrets read failed for ${branchId} (code=${code})`);
      return "";
    }
  );
  if (config.mock.petpoojaPos) {
    // Mock mode serves canned menu data (no outlet queried) — the strict
    // outlet binding below applies to live mode only.
    try {
      const branchSnap = await db.collection("branches").doc(branchId).get();
      const mockBranch = branchSnap.data() as any;
      // Mock mode queries no outlet: the canonical loader value (which in
      // non-strict mode already includes the alerted legacy read) or the
      // branch id as a label. Never re-read `branches.petpoojaStoreId`
      // directly — that bypassed strict mode.
      restId = normalizeRestIdValue(linkedStoreId) ?? branchId;
      previousItemCount = Math.max(
        Number(mockBranch?.petpoojaItemCount) || 0,
        Number(mockBranch?.petpoojaItemCountHighWater) || 0
      );
      delistRefusalCountBefore = Number(mockBranch?.petpoojaDelistRefusalCount) || 0;
      delistRefusalCount = delistRefusalCountBefore;
      delistBaselineAckCount = Number(mockBranch?.petpoojaDelistBaselineAckCount) || 0;
      delistBaselineAckAt = mockBranch?.petpoojaDelistBaselineAckAt ?? null;
      delistBaselineAckContext = parseDelistBaselineAckContext(mockBranch);
      existingBranchPackaging = mockBranch?.packaging ?? null;
    } catch {
      restId = normalizeRestIdValue(linkedStoreId) ?? branchId;
    }
  } else
  try {
    const branchSnap = await db.collection("branches").doc(branchId).get();
    const b = branchSnap.data() as any;
    const linked = normalizeRestIdValue(linkedStoreId);
    if (!linked) {
      // Marker, not message-matching: the hourly scheduler reports all
      // unlinked outlets as ONE configuration warning per run instead of an
      // error per branch per hour.
      const unlinked: any = new Error(
        `Branch ${branchId} has no linked Petpooja outlet (branch_secrets.petpoojaStoreId) — refusing menu sync (ops must link it per Runbook §5)`
      );
      unlinked.unlinkedOutlet = true;
      throw unlinked;
    }
    restId = linked;
    previousItemCount = Math.max(
      Number(b?.petpoojaItemCount) || 0,
      Number(b?.petpoojaItemCountHighWater) || 0
    );
    delistRefusalCountBefore = Number(b?.petpoojaDelistRefusalCount) || 0;
    delistRefusalCount = delistRefusalCountBefore;
    delistBaselineAckCount = Number(b?.petpoojaDelistBaselineAckCount) || 0;
    delistBaselineAckAt = b?.petpoojaDelistBaselineAckAt ?? null;
    delistBaselineAckContext = parseDelistBaselineAckContext(b);
    existingBranchPackaging = b?.packaging ?? null;
  } catch (err: any) {
    if (err?.unlinkedOutlet === true) throw err;
    throw new Error(
      `Branch lookup failed for menu sync of ${branchId} — refusing to sync with an untrusted rest_id: ${err?.message || err}`
    );
  }

  let menuData: any;

  if (incomingMenu && Array.isArray(incomingMenu.items)) {
    // A Petpooja menu PUSH already carries the catalog — ingest it directly.
    // Re-fetching would hit the Menu API's S3 lookup, which fails with
    // "unable to fetch Object from s3 bucket" whenever the outlet's menu file
    // has not been provisioned yet.
    //
    // A FAILED push arrives in this same shape ({"success":"0","items":[...]}),
    // so `Array.isArray(items)` alone is not enough to accept one — a failed
    // push then synced its items and wrote a green COMPLETED row plus a branch
    // stamp. This branch classifies ITS OWN input (throwIfVendorRefusal), rather
    // than leaning on the caller: syncPetpoojaMenu is exported and takes
    // `incomingMenu` as a parameter, so any other caller could otherwise hand it
    // a body the vendor reported as failed and have it ingested.
    //
    // The `Array.isArray(items)` precondition just above is why that single check
    // is the COMPLETE guard for the shapes that can reach here: a non-object or
    // empty-object body (the "malformed" kind) has no `.items` array and is
    // refused by the precondition itself, so only the vendor kind needs an
    // explicit check.
    //
    // That acceptance is still not a provenance guarantee: classification needs a
    // POSITIVE signal, so a body that omits `success` (rule 4) is accepted here —
    // its unexplained `message`, if any, is recorded in the sync log's `error`
    // field instead (undocumentedVendorMessage), not silently reported as clean.
    // See menuApiFailureReason.
    throwIfVendorRefusal(incomingMenu, restId);
    menuData = incomingMenu;
  } else if (config.mock.petpoojaPos) {
    menuData = {
      status: "success",
      categories: [
        { categoryid: "cat_burgers", categoryname: "Signature Burgers" },
        { categoryid: "cat_sides", categoryname: "Crispy Fries & Sides" },
        { categoryid: "cat_beverages", categoryname: "Beverages & Shakes" },
      ],
      items: [
        {
          itemid: "pp_b1",
          itemname: "Classic Smash Cheese Burger",
          item_description: "Crispy smashed veg patty, double cheddar, secret house sauce",
          price: 199,
          itemcategoryname: "Signature Burgers",
          itemcategoryid: "cat_burgers",
          in_stock: 1,
          item_attributeid: "1",
        },
        {
          itemid: "pp_b2",
          itemname: "Fiery Peri Peri Crunch Burger",
          item_description: "Spicy crisp patty dusted in peri peri spice with jalapeno mayo",
          price: 229,
          itemcategoryname: "Signature Burgers",
          itemcategoryid: "cat_burgers",
          in_stock: 1,
          item_attributeid: "1",
        },
        {
          itemid: "pp_s1",
          itemname: "Cajun Seasoned Fries",
          item_description: "Golden crispy fries tossed in zesty cajun herb blend",
          price: 99,
          itemcategoryname: "Crispy Fries & Sides",
          itemcategoryid: "cat_sides",
          in_stock: 1,
          item_attributeid: "1",
        },
        {
          itemid: "pp_d1",
          itemname: "Belgian Chocolate Milkshake",
          item_description: "Thick hand-spun shake made with rich Belgian dark cocoa",
          price: 149,
          itemcategoryname: "Beverages & Shakes",
          itemcategoryid: "cat_beverages",
          in_stock: 1,
          item_attributeid: "1",
        },
      ],
    };
  } else {
    try {
      const petpoojaConfig = getPetpoojaConfig("menu");
      const response = await fetch(petpoojaConfig.menuUrl, {
              method: "POST",
              // #23: never follow a redirect with credential headers attached
              // (app-secret/access-token would ride to the redirect target).
              redirect: "error",
              // Loop: hung gateway held the function until platform timeout.
              signal: AbortSignal.timeout(15_000),
        headers: {
          "Content-Type": "application/json",
          // Documented Menu-API auth (app-key/app-secret/access-token) PLUS
          // the legacy Content_key/Bearer pair this integration shipped with.
          // Dual-send until the sandbox probe pins one shape — a wrong guess
          // here silently stops ALL catalog ingestion from the source of truth.
          "Content_key": petpoojaConfig.appKey,
          "app-key": petpoojaConfig.appKey,
          "app-secret": petpoojaConfig.appSecret,
          "access-token": petpoojaConfig.accessToken,
          Authorization: `Bearer ${petpoojaConfig.accessToken}`,
        },
        // Published contract names the outlet key `restID` (required); our
        // legacy call used `rest_id`. Same verified value under both spellings.
        body: JSON.stringify({ rest_id: restId, restID: restId }),
      });

      if (!response.ok) {
        throw new Error(`Petpooja Menu API responded with HTTP ${response.status}`);
      }

      const parsed: any = await response.json();

      // A 200 whose body reports the vendor's OWN failure is still a failure.
      // See menuApiFailureReason/classifyMenuBody: unchecked, a failed lookup
      // synced zero items and then logged COMPLETED/error:null — an outage that
      // looked healthy.
      // This call is also the shape guard: rules 1-2 refuse a null / array /
      // empty-object body BEFORE anything reads `.items`, which used to throw an
      // unclassified TypeError outside any named failure. A malformed body is
      // marked `malformedMenuBody` (severity stays high); a vendor refusal is
      // marked `vendorRefusal` (severity medium). Both happen inside this try, so
      // they route through the captureErrorSnapshot below.
      throwIfUnusableMenuBody(parsed, restId);
      // Pull identity check (#31): the vendor does not validate restID on the
      // pull path and may echo a bogus/swapped outlet. When the response names
      // an outlet, it MUST be the outlet we asked for — never ingest another
      // branch's catalogue into this branch.
      const returnedOutletId = normalizeRestIdValue(extractMenuRestId(parsed));
      const requestedOutletId = normalizeRestIdValue(restId);
      if (
        returnedOutletId &&
        requestedOutletId &&
        returnedOutletId !== requestedOutletId
      ) {
        const mismatch: any = new Error(
          `Petpooja Menu API returned outlet ${returnedOutletId} for requested outlet ${requestedOutletId} — refusing to ingest another outlet's catalogue`
        );
        mismatch.vendorRefusal = true;
        throw mismatch;
      }
      menuData = parsed;
    } catch (err: any) {
      await captureErrorSnapshot({
        source: "petpooja",
        // The vendor's own refusal (e.g. an outlet whose menu file is not
        // provisioned yet) is expected and usually self-healing. The menu
        // scheduler ticks HOURLY, so a 'high' severity paged on-call every hour
        // for one un-provisioned outlet. Genuinely unexpected failures (network
        // error, timeout, non-2xx HTTP, unparseable JSON, a malformed body)
        // stay 'high'. The marker property, not the message text, is what
        // distinguishes them — message string-matching would break on any vendor
        // copy change.
        severity: err?.vendorRefusal === true ? "medium" : "high",
        message: `Failed to fetch Petpooja menu for branch ${branchId}: ${err.message}`,
        errorStack: err.stack,
        branchId,
      });

      // A refused pull used to leave NO row in `petpooja_sync_logs`, so anything
      // reading that collection - a dashboard, a health check, a human on the
      // bus - saw "nothing" instead of "failing". The deployed runtime showed
      // exactly how misleading that is: the hourly job failed every hour from at
      // least 13:30Z to 20:30Z and the sync-log collection stayed empty, which
      // reads as "no problem" rather than "broken". The green COMPLETED row is
      // still never written for a failed pull; this is an explicit FAILED row so
      // that absence of data stops being ambiguous. Non-blocking on purpose: a
      // logging problem must never mask the original error.
      try {
        await db.collection("petpooja_sync_logs").doc().set({
          storeId: branchId,
          storeName: branchId,
          scope: "FULL",
          status: "FAILED",
          version: "live",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          createdAt: FieldValue.serverTimestamp(),
          duration: "live",
          created: 0,
          updated: 0,
          deleted: 0,
          conflicts: 0,
          inStockValues: {},
          catalogueReady: false,
          availabilityWarning: null,
          error: err?.message || String(err),
          simulated: config.mock.petpoojaPos,
          source: "menuSyncWebhook",
        });
      } catch (logErr: any) {
        console.warn(
          "[Petpooja] failed-sync log persist failed (non-blocking):",
          logErr?.message || logErr
        );
      }
      throw err;
    }
  }

  // Every path that reaches here hands us a plain object: the live branch
  // refuses a non-object body via throwIfUnusableMenuBody (inside its snapshot
  // try), the push branch classifies its own input via throwIfVendorRefusal and
  // its `Array.isArray(items)` precondition refuses the malformed shapes, and the
  // canned mock body is a literal. So this read can no longer throw an
  // unclassified TypeError for a null/array response.
  const items = (menuData.items || []) as PetpoojaMenuItem[];
  const categories = menuData.categories || [];

  // P1/#24: the outlet-level packaging contract rides the MATCHED
  // `restaurants[].details` entry for THIS outlet — not blindly `[0]`, which
  // on a multi-outlet payload stored another outlet's contract here. Absent
  // keys mean "the vendor sent nothing this time": leave whatever is stored
  // and warn — never clear it, and never guess a value.
  const outletDetails = selectRestaurantDetails(menuData.restaurants, restId);
  const packagingInfo = interpretPackaging(outletDetails);
  // D8/P1: a push without packaging keys leaves the stored value alone and
  // raises a warning IN THE SYNC LOG (not a console warn on every hourly push,
  // which the sync-log wording of D8 asks for and which keeps the "all quiet"
  // guarantees of the menu suites meaningful).
  const packagingWarning = packagingInfo.present ? null : "NO_PACKAGING_KEYS";

  // P4 census of the menu's add-on / variation shape (record-only).
  const addonGroupCount = Array.isArray(menuData.addongroups)
    ? menuData.addongroups.length
    : 0;
  let itemsAllowingAddons = 0;
  let itemsAllowingVariations = 0;
  let itemsWithVariationsDefined = 0;
  // Keep all scoped add-ons visible; only uniform active-variation contracts
  // can be lifted. Nonuniform contracts fail closed and have a separate census.
  let itemsWithVariationScopedAddons = 0;
  let itemsWithUnsupportedVariationScopedAddons = 0;

  // TAX CATALOGUE (record-only + provenance). Written onto the branch so the
  // order push reads outlet-proven ids instead of assuming unrelated defaults;
  // unsupported rows are counted honestly and NEVER silently dropped.
  const taxCatalogue = captureTaxCatalogue(menuData.taxes);
  // ONE lookup for the whole push: the per-item loop asks twice per item whether
  // a tax id names a captured row, and re-scanning `rows` for each of those
  // asks made that quadratic in the catalogue.
  const taxCatalogueRowIds = new Set(taxCatalogue.rows.map((row) => row.id));
  let itemsTaxInclusiveTrueCount = 0;
  let itemsTaxInclusiveFalseCount = 0;
  let itemsTaxInclusiveUnknownCount = 0;
  let itemsTaxUnsupportedCount = 0;
  let itemsTaxUnsupportedWithMetadataCount = 0;
  let itemTaxIdsUnresolvableCount = 0;
  // #23 mapper-hazard census (record-only, except the unsellable verdict the
  // per-item loop derives from the same counters).
  let variationDeclaredButUnusableCount = 0;
  let variationDuplicateOptionIdsDropped = 0;
  let variationOptionsDroppedInvalid = 0;
  let addonDuplicateOptionIdsDropped = 0;
  let addonOptionsDroppedInvalid = 0;
  let addonGroupsDroppedInvalidLimits = 0;
  let requiredAddonUnsatisfiableGroupCount = 0;
  let itemsForcedUnsellableByCustomizationHazards = 0;
  let itemsVegUnknownCount = 0;
  let itemsWithPetpoojaItemOrderType = 0;
  const petpoojaItemOrderTypeValues: Record<string, number> = {};
  const seenTaxGroupIds = new Set<string>();
  let mixedTaxGroupCatalogue = false;

  // Resolve the item -> category NAME join ONCE, before the loop: the real push
  // carries the id on each item and the name only in the top-level catalog.
  const categoryNames = buildCategoryNameMap(menuData.categories);

  // M2: top-level add-on groups, indexed once for the per-item join.
  const addonGroupsById = addonGroupIndex(menuData);

  // Firestore batches cap at 500 writes — a >500-SKU catalog in one batch
  // silently drops the tail (H10/M30). Commit in ≤500-item chunks.
  const MENU_SYNC_BATCH_LIMIT = 500;

  /**
   * Docs written by the staging DEMO menu loader deliberately borrow unused
   * sandbox item ids, so they carry a `petpoojaItemId` and would otherwise be
   * delisted on every sandbox push. This tag is their definitive protection.
   */
  const DELIST_EXCLUDED_TAG = "qa_20261102_demo_menu";

  /**
   * True when this document is one this sync owns for this branch. Declared
   * here because the pre-run catalogue snapshot decides ownership for the
   * delist pass from the same rows it hands the stock resolver.
   */
  const isSyncOwnedProduct = (dd: any): boolean => {
    if (!dd || typeof dd !== "object") return false;
    if (dd.isCombo === true) return false;
    if (dd.branchId !== branchId) return false;
    if (dd.demoMenuLoad === DELIST_EXCLUDED_TAG) return false;
    const pid = dd.petpoojaItemId ? String(dd.petpoojaItemId) : "";
    return pid !== "";
  };

  // OBSERVABILITY ONLY — nothing below influences a single product document.
  // A real push carried `"in_stock": "2"` on all 166 items; the old whitelist
  // mapped that to `inStock: false`, so the whole catalogue rendered Sold Out
  // while the run still wrote a green COMPLETED sync-log row and stamped the
  // branch. The raw values are still censused on the sync-log row, an ALL-DARK
  // run still warns once, and — for a value OUTSIDE the §22 table — ONE alert
  // is raised for the whole sync.
  const rawInStockValues: Record<string, number> = {};
  const anomalyCensus: Record<string, number> = {};
  let malformedItemCount = 0;
  let validItemsCount = 0;
  const validItemIds: string[] = [];
  /** Distinct ingested itemids (first-wins): a repeated feed row never re-writes. */
  const seenValidItemIds = new Set<string>();
  /**
   * Feed-present itemids skipped only for an unusable name. They are NOT
   * ingested (no valid count, no write — the previous doc is preserved) but
   * the vendor DID list them, so the delist pass must not treat them absent.
   */
  const feedPresentSkippedIds = new Set<string>();
  /** Truthful sync-log counters (distinct feed ids vs the pre-run snapshot). */
  let createdCount = 0;
  let updatedCount = 0;
  // Readiness counts TRUSTED verdicts only: a keep/unknown item whose previous
  // state could not be read resolves "sellable" by default, and counting that
  // guess let `catalogueReady` report green for a dark catalogue.
  let trustedInStockTrueCount = 0;
  let unpricedSkuCount = 0;
  let unpricedInStockCount = 0;
  let unpricedVariationFlaggedCount = 0;
  let unpricedInStockVariationMissingCount = 0;
  // #24 census: items carrying a usable ITEM-level vendor packing charge.
  // The outlet-level contract is "ORDER"-only in the vendor doc; item-level
  // charges being present at all is a fact operators must SEE (counted on
  // the sync log), not silently flatten into the outlet charge.
  let itemsWithItemPackingCharge = 0;
  // §22 "Do Not Track" / unrecognised values KEEP the item's current state, so
  // the sync needs the state already on this branch's product docs. Read once
  // per run (only when a flag actually asks for it) instead of one get per SKU.
  const currentStockByItemId: Map<string, unknown> = new Map();
  /** Full availability triplet per snapshot item — keep-state and the flush
   * fence must both see a staff 86 recorded only in a sibling flag. */
  const currentStockTripletByItemId: Map<
    string,
    { inStock: unknown; isAvailable: unknown; available: unknown }
  > = new Map();
  /** `stockVersion` per snapshot-known item — see the guarded write below. */
  const currentStockVersionByItemId: Map<string, number> = new Map();
  let currentStockReadFailed = false;
  const unknownInStockValues: Record<string, number> = {};
  let unknownInStockCount = 0;
  // F4: keep/unknown items written WITHOUT a stock verdict because the
  // pre-run state read failed. Counted so the sync log can say so.
  let stockStateUnverifiedCount = 0;
  // POS-stock divergences still PENDING for this branch (loaded once per
  // sync below), as itemId -> wanted local state (#16). The vendor feed
  // predates the POS push that created a divergence, so a feed verdict in
  // the OPPOSITE direction of the want is NOT written (either way: `1`
  // resurrecting a staff 86, or `0` undoing a staff re-list) — local stock
  // is preserved until the divergence clears. When outbound stock push is
  // vendor-managed (`stockPushEnabled` off) the POS owns availability, the
  // ledger cannot be pending against it, and the load+fence are skipped
  // entirely.
  let pendingDivergenceWantByItemId = new Map<string, boolean>();
  let pendingDivergenceLoadFailed = false;
  let pendingDivergencePreservedCount = 0;

  /**
   * Pre-run catalogue snapshot — ONE paginated read of this branch's products,
   * answering BOTH questions the sync has about existing docs:
   *   - `currentStockByItemId`: each POS item's `inStock` (§22 keep/unknown), and
   *   - `catalogueRows`: which owned docs are absent from the feed (delist),
   *     back in it (restore), or already delisted and dark (leave alone).
   *
   * They used to be two separate walks of the same collection on the normal
   * path, so every push read the whole catalogue twice.
   */
  const catalogueRows: CatalogueRow[] = [];
  let catalogueLoaded = false;
  let catalogueReadFailed = false;
  let catalogueReadError: any = null;

  // Runs BEFORE any write, so the "current state" is always the state before
  // this push, never this run's own half-committed batches on a >500-SKU
  // catalogue.
  const loadCatalogueSnapshot = async (): Promise<void> => {
    if (catalogueLoaded) return;
    catalogueLoaded = true;
    try {
      const PAGE = 500;
      let lastDoc: any = null;
      for (;;) {
        let pageQuery: any = db
          .collection("products")
          .where("branchId", "==", branchId)
          .orderBy("__name__")
          .limit(PAGE);
        if (lastDoc && typeof pageQuery.startAfter === "function") {
          pageQuery = pageQuery.startAfter(lastDoc);
        }
        const snap = await pageQuery.get();
        const docs = snap?.docs || [];
        for (const d of docs) {
          const dd = (d.data() as any) || {};
          const pid = dd.petpoojaItemId ? String(dd.petpoojaItemId) : "";
          if (!pid) continue;
          currentStockByItemId.set(pid, dd.inStock);
          currentStockTripletByItemId.set(pid, {
            inStock: dd.inStock,
            isAvailable: dd.isAvailable,
            available: dd.available,
          });
          currentStockVersionByItemId.set(pid, stockVersionOf(dd));
          catalogueRows.push({
            ref: d.ref,
            itemId: pid,
            inStock: dd.inStock,
            isAvailable: dd.isAvailable,
            available: dd.available,
            stockVersion: stockVersionOf(dd),
            delisted: dd.delistedFromPos === true || dd.ghostRetired === true,
            owned: isSyncOwnedProduct(dd),
          });
        }
        if (docs.length < PAGE) break;
        lastDoc = docs[docs.length - 1];
        if (!lastDoc || typeof pageQuery.startAfter !== "function") break;
      }
    } catch (err: any) {
      // The state never loaded, so every keep/unknown item is treated as a
      // FRESH doc — i.e. it stays sellable. That is the correct failure
      // direction here: "the vendor did not assert a stock state" must never
      // become "the catalogue is Sold Out". Reported, never swallowed. The
      // delist pass fails closed on the same flag, exactly as it did when its
      // own read failed.
      catalogueReadFailed = true;
      currentStockReadFailed = true;
      catalogueReadError = err;
      console.warn(
        `[Petpooja Menu Sync] could not read existing stock state for branch ${branchId}:`,
        err?.message || err
      );
    }
  };

  // Read the pre-run catalogue ONCE, before anything is written, when any line
  // in this feed does not assert a stock state (§22 "Do Not Track" or an unknown
  // value) OR when the live delist/restore pass will need the owned rows. An
  // empty feed is excluded: it prunes nothing and needs no stock state, so it
  // must cost no catalogue read at all.
  const feedNeedsCurrentStock = Array.isArray(items)
    ? items.some((item: any) => {
        const flag = resolvePushStockFlag(item?.in_stock);
        return flag === "keep" || flag === "unknown";
      })
    : false;
  const needsCatalogueSnapshot =
    feedNeedsCurrentStock || (!config.mock.petpoojaPos && items.length > 0);
  if (needsCatalogueSnapshot) await loadCatalogueSnapshot();

  // Load this branch's PENDING POS-stock divergences ONCE per sync, before
  // any write — ONLY when outbound stock push is enabled (#16). In
  // vendor-managed mode there is no outbound push to diverge from, so the
  // ledger is neither loaded nor fenced (a stale row left by an earlier
  // enabled period must not freeze this branch's feed verdicts).
  //
  // A failed load fails CLOSED both ways: with no want map, no explicit
  // vendor verdict (1 or 0) is trusted this run, so uncertainty can neither
  // resurrect a staff 86 nor undo a staff re-list.
  if (items.length > 0 && config.petpooja.stockPushEnabled) {
    try {
      pendingDivergenceWantByItemId = await loadPendingPosSyncDivergenceWantMap(branchId);
    } catch (err: any) {
      pendingDivergenceLoadFailed = true;
      console.warn(
        `[Petpooja Menu Sync] could not read pending POS divergences for branch ${branchId} — preserving local stock for every item this run:`,
        err?.message || err
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Guarded chunked writes. The loop below only BUFFERS payloads; the flush
  // writes them in ≤500 chunks. For an item the snapshot saw, the write goes
  // through a transaction that re-reads the CURRENT `inStock`/`stockVersion`:
  // an inbound 86 webhook landing after the snapshot bumps `stockVersion`
  // (item86ingSync), and such a newer write must win — the merge then writes
  // every OTHER field but omits `inStock`, so the fresher stock state (and
  // its version) survives untouched instead of the pre-run snapshot being
  // written back over it. A datastore without a working transaction (some
  // test doubles stub `runTransaction` as a no-op that never invokes the
  // callback) is detected once and falls back to the plain batch path.
  // ---------------------------------------------------------------------------
  interface PendingMenuWrite {
    ref: any;
    payload: Record<string, any>;
    hasSnapshot: boolean;
    snapshotVersion: number;
    /** Pre-run `inStock`, to detect an UNBUMPED (client) 86 landing mid-sync. */
    snapshotInStock?: unknown;
    /** Pre-run sibling flags — the fence compares the whole triplet. */
    snapshotIsAvailable?: unknown;
    snapshotAvailable?: unknown;
    /** True only when this write was counted in `trustedInStockTrueCount`. */
    countedInStock: boolean;
    /** False for keep/unknown writes after a failed pre-run read: never counted. */
    stockVerdictTrusted: boolean;
    /** Created/updated split against the pre-run owned snapshot (partial rows). */
    commitKind: "created" | "updated";
    /** Set once this write's commit has been counted (guarded tx or batch). */
    countedAsCommitted?: boolean;
  }
  const pendingWrites: PendingMenuWrite[] = [];
  let txMode: "unknown" | "usable" | "unusable" = "unknown";
  let committedChunks = 0;
  let committedItemWrites = 0;
  // Partial-failure counters: a guarded per-item transaction commits on its
  // own, BEFORE the chunk batch commits, so its write must be counted the
  // moment its transaction resolves — otherwise a chunk failure after some
  // guarded writes under-reports them (and used to label every committed
  // write "created", even updates to pre-existing docs).
  let partialCreatedCount = 0;
  let partialUpdatedCount = 0;
  let newerStockWritesPreserved = 0;
  let preRunOwnedIdsForPendingWrites: Set<string> | null = null;
  const noteCommittedWrite = (pending: PendingMenuWrite): void => {
    if (pending.countedAsCommitted) return;
    pending.countedAsCommitted = true;
    committedItemWrites++;
    if (pending.commitKind === "updated") partialUpdatedCount++;
    else partialCreatedCount++;
  };

  const flushPendingWrites = async (): Promise<void> => {
    if (pendingWrites.length === 0) return;
    const chunk = pendingWrites.splice(0, pendingWrites.length);
    const chunkBatch = db.batch();
    for (const pending of chunk) {
      // Bounded deadline: stop STARTING new per-SKU writes once the 40s budget
      // from handler start is spent. Throw a retryable push error (`vendorRefusal`
      // -> menuSyncFailureStatus 503) so the route answers a normal HTTP 503 —
      // which RELEASES the replay-guard claim on `finish` — instead of dying at
      // the 60s function timeout with the claim held for 30 min. The catch below
      // skips the delist pass on a partial catalogue; an idempotent redelivery
      // resumes and completes. Never commit `chunkBatch` after stopping.
      if (Date.now() - menuSyncStartedAtMs >= MENU_SYNC_WRITE_BUDGET_MS) {
        const deadlineErr: Error & {
          vendorRefusal?: boolean;
          code?: string;
          statusCode?: number;
        } = new Error(
          `Petpooja menu sync write budget (${MENU_SYNC_WRITE_BUDGET_MS}ms) exceeded for branch ${branchId} after ${committedItemWrites} committed item writes — stopped before timeout, retryable`
        );
        deadlineErr.vendorRefusal = true;
        deadlineErr.code = "MENU_SYNC_WRITE_DEADLINE";
        deadlineErr.statusCode = 503;
        throw deadlineErr;
      }
      const guarded =
        pending.hasSnapshot &&
        txMode !== "unusable" &&
        typeof (db as any).runTransaction === "function";
      if (!guarded) {
        chunkBatch.set(pending.ref, pending.payload, { merge: true });
        continue;
      }
      let callbackRan = false;
      const outcome: any = await (db as any).runTransaction(async (tx: any) => {
        callbackRan = true;
        const snap = await tx.get(pending.ref);
        const fresh =
          snap?.exists === false
            ? undefined
            : typeof snap?.data === "function"
              ? snap.data()
              : undefined;
        // A staff 86 is a plain client write and cannot bump `stockVersion`, so
        // a version-only fence loses a 86 that landed between the snapshot and
        // this transaction (the async version trigger commits later). Compare
        // the AVAILABILITY TRIPLET too: a sibling-only 86 (`isAvailable:false`
        // with `inStock` untouched) is still somebody else owning the stock
        // state now — preserve the whole triplet, write every other field.
        const stockMovedWithoutVersion =
          !!fresh &&
          hasStockTripletChanged(
            {
              inStock: pending.snapshotInStock,
              isAvailable: pending.snapshotIsAvailable,
              available: pending.snapshotAvailable,
            },
            fresh
          );
        const stockVersionMoved =
          !!fresh && stockVersionOf(fresh) !== pending.snapshotVersion;
        if (fresh && (stockVersionMoved || stockMovedWithoutVersion)) {
          const payload = { ...pending.payload };
          delete payload.inStock;
          delete payload.isAvailable;
          delete payload.available;
          // F1 (W16-R6): the add-on 86 lane flips
          // `customizations[].options[].isAvailable` and bumps `stockVersion`
          // precisely to fence this merge
          // (item86ingSync.flipAddonAvailability). Writing the feed's
          // customizations here would put the pre-flip option availability
          // back, undoing the flip the version bump just proved newer. So a
          // MOVED VERSION preserves the whole stock-owned surface, not just
          // the triplet; the next feed sync (no concurrent flip) rewrites the
          // menu structure. A sibling-only client 86 never touches
          // customizations, so that (version-less) case still merges them.
          if (stockVersionMoved) delete payload.customizations;
          tx.set(pending.ref, payload, { merge: true });
          return { preserved: true, freshInStock: effectiveStockValue(fresh) };
        }
        tx.set(pending.ref, pending.payload, { merge: true });
        return { preserved: false, freshInStock: undefined };
      });
      if (!callbackRan) {
        txMode = "unusable";
        chunkBatch.set(pending.ref, pending.payload, { merge: true });
        continue;
      }
      txMode = "usable";
      // This transaction has committed. Count it NOW, before the chunk batch
      // below: a later guarded-tx or batch failure must still report the
      // writes that already landed (created/updated split included).
      noteCommittedWrite(pending);
      if (outcome?.preserved) {
        newerStockWritesPreserved++;
        // Only a trusted verdict may move the trusted readiness count; an
        // unverified keep/unknown write stays out of it either way.
        if (pending.stockVerdictTrusted) {
          const freshInStock = outcome.freshInStock === true;
          if (pending.countedInStock && !freshInStock) trustedInStockTrueCount--;
          else if (!pending.countedInStock && freshInStock) trustedInStockTrueCount++;
        }
      }
    }
    await chunkBatch.commit();
    committedChunks++;
    // Batch-committed writes (unguarded + tx-unusable fallbacks) count here;
    // guarded writes were already counted as their transactions resolved.
    for (const pending of chunk) noteCommittedWrite(pending);
  };

  try {
  for (const item of items) {
    // Census bucket. Normalised ONLY for grouping (`String(value)`), so "2"
    // stays "2" and the numeric 1 / "1" / true collapse to one key. An absent or
    // null flag is its own bucket ("(absent)") rather than being folded into the
    // string "undefined". Optional chaining keeps a non-object entry (a bare
    // string / number in `items`) from throwing here — this read must never be
    // the thing that fails a sync.
    const rawInStock = (item as any)?.in_stock;
    const rawInStockKey =
      rawInStock === undefined || rawInStock === null ? "(absent)" : String(rawInStock);
    rawInStockValues[rawInStockKey] = (rawInStockValues[rawInStockKey] || 0) + 1;

    // A malformed entry (or an id that cannot be a Firestore doc id) is counted
    // and skipped: one bad SKU must never abort the sync or write a bad path.
    if (!item || typeof item !== "object") {
      malformedItemCount++;
      anomalyCensus["empty_or_missing_id"] = (anomalyCensus["empty_or_missing_id"] || 0) + 1;
      continue;
    }

    // An addon row (`type: "addon"`) is not a product: add-ons are carried
    // inside a product's customizations. Writing one as `products/*` would
    // mint a phantom sellable SKU under the addon id. Counted, never written,
    // and excluded from the valid-feed ids the delist pass compares against.
    const feedItemType = String(
      (item as any).type ?? (item as any).item_type ?? "",
    )
      .trim()
      .toLowerCase();
    if (feedItemType === "addon") {
      anomalyCensus["addon_skipped"] = (anomalyCensus["addon_skipped"] || 0) + 1;
      continue;
    }

    const rawAnomaly = classifyDocIdAnomaly(item.itemid);
    if (rawAnomaly) {
      malformedItemCount++;
      anomalyCensus[rawAnomaly] = (anomalyCensus[rawAnomaly] || 0) + 1;
      continue;
    }

    const rawItemId = String(item.itemid);
    // Doc id is branch-scoped: the same Petpooja itemid exists in every
    // outlet, and a global prod_{itemid} lets the second synced branch
    // overwrite (and steal) the first branch's doc.
    const productId = `prod_${branchId}_${rawItemId}`;

    const composedAnomaly = classifyDocIdAnomaly(productId);
    if (composedAnomaly) {
      malformedItemCount++;
      const reasonKey =
        composedAnomaly === "empty_or_missing_id" ? "invalid_composed_id" : composedAnomaly;
      anomalyCensus[reasonKey] = (anomalyCensus[reasonKey] || 0) + 1;
      continue;
    }

    // Duplicate itemid in ONE feed: first-wins. A later row for an id already
    // ingested this run is censused and skipped — it must not inflate
    // validItemsCount/baseline or write the same doc twice with mixed fields.
    if (seenValidItemIds.has(rawItemId)) {
      anomalyCensus["duplicate_itemid"] = (anomalyCensus["duplicate_itemid"] || 0) + 1;
      continue;
    }

    // Missing/non-string/empty name: skip ONLY this row (counted malformed).
    // Writing `name: undefined` makes real Firestore reject the whole chunk;
    // skipping preserves any previous doc for this SKU and lets every other
    // item commit. The id stays feed-present for the delist pass (above).
    if (!isUsableItemName(item.itemname)) {
      malformedItemCount++;
      anomalyCensus["missing_itemname"] = (anomalyCensus["missing_itemname"] || 0) + 1;
      feedPresentSkippedIds.add(rawItemId);
      continue;
    }
    seenValidItemIds.add(rawItemId);

    validItemsCount++;
    validItemIds.push(rawItemId);
    const productRef = db.collection("products").doc(productId);

    // P4 census (record-only; the flag spellings the vendor uses are "1"/1).
    const allowsAddons =
      (item as any).itemallowaddon === "1" || (item as any).itemallowaddon === 1;
    const allowsVariations =
      (item as any).itemallowvariation === "1" || (item as any).itemallowvariation === 1;
    const variationsDefined =
      Array.isArray((item as any).variation) && (item as any).variation.length > 0;
    if (allowsAddons) itemsAllowingAddons++;
    if (allowsVariations) itemsAllowingVariations++;
    if (variationsDefined) itemsWithVariationsDefined++;
    if (
      variationsDefined &&
      (item as any).variation.some(
        (variation: any) =>
          Array.isArray(variation?.addon) && variation.addon.length > 0
      )
    ) {
      itemsWithVariationScopedAddons++;
    }
    // M2 (corrected): the effective base price is the lowest active variation
    // price when the item HAS variations (never keyed on the flag — the
    // vendor's own sample is flagged "0"), else the item price. It is computed
    // FIRST so the stock resolver sees a real price.
    const effectivePrice = effectiveItemPrice(item);
    const priceKnown = effectivePrice > 0;
    // The flag's documented-as-true spellings, used only for the price-hazard
    // census below. The effective `inStock` is resolved separately because a
    // "Do Not Track" / unrecognised value must never make an unpriced item
    // sellable, and must never take a priced catalogue dark.
    const flagInStock =
      item.in_stock === 1 || item.in_stock === "1" || item.in_stock === true;
    const pushStockFlag = resolvePushStockFlag(rawInStock);
    if (pushStockFlag === "unknown") {
      // ONE alert per sync, not per item: an encoding we cannot read is an
      // OPERATOR fact about the feed, and 166 identical rows would page on-call
      // 166 times for it.
      unknownInStockCount++;
      unknownInStockValues[rawInStockKey] = (unknownInStockValues[rawInStockKey] || 0) + 1;
    }
    // §22 "Do Not Track" and unknown values need the doc's CURRENT state —
    // the EFFECTIVE triplet state, so a staff 86 held only in a sibling flag
    // (`inStock:true, isAvailable:false`) is kept dark instead of being
    // re-listed by a keep verdict resolved from `inStock` alone.
    let currentInStock: unknown;
    if (pushStockFlag === "keep" || pushStockFlag === "unknown") {
      const triplet = currentStockTripletByItemId.get(rawItemId);
      currentInStock = triplet
        ? effectiveStockValue(triplet)
        : currentStockByItemId.get(rawItemId);
    }
    const scopedAddonContract = variationAddonContract(item);
    if (scopedAddonContract.unsupported) itemsWithUnsupportedVariationScopedAddons++;
    // #23 mapper hazards, computed BEFORE the stock verdict so an
    // unsatisfiable declared contract can force this item unsellable: a
    // declared variation row set with no usable option (effective price is
    // already 0 for those), a required addon group nobody can satisfy, or a
    // declared addon group with invalid selection limits. All censused.
    const customizationDetail = buildItemCustomizationsDetailed(item, addonGroupsById);
    const customizationCensus = customizationDetail.census;
    const customizations = customizationDetail.groups;
    if (customizationCensus.variationDeclaredButUnusable) variationDeclaredButUnusableCount++;
    variationDuplicateOptionIdsDropped += customizationCensus.variationDuplicateOptionIdsDropped;
    variationOptionsDroppedInvalid +=
      customizationCensus.variationDroppedInvalidId + customizationCensus.variationDroppedInvalidPrice;
    addonDuplicateOptionIdsDropped += customizationCensus.addonDuplicateOptionIdsDropped;
    addonOptionsDroppedInvalid +=
      customizationCensus.addonOptionsDroppedInvalidId + customizationCensus.addonOptionsDroppedInvalidPrice;
    addonGroupsDroppedInvalidLimits += customizationCensus.addonGroupsDroppedInvalidLimits;
    requiredAddonUnsatisfiableGroupCount += customizationCensus.requiredAddonUnsatisfiableGroups;
    if (customizationCensus.forceItemUnsellable) itemsForcedUnsellableByCustomizationHazards++;
    // Fail-closed local contract verdicts (a customization hazard OR an
    // unsupported variation-scoped add-on contract) force the item unsellable
    // and are written even when the pre-run stock read failed on a keep/unknown
    // flag — see `stockVerdictIsTrusted` below.
    const forceUnsellableByContract =
      scopedAddonContract.unsupported || customizationCensus.forceItemUnsellable;
    const inStock = !forceUnsellableByContract && resolvePushStock(
      pushStockFlag,
      effectivePrice,
      currentInStock
    );
    // F4 (session 20261129): when the current-stock read FAILED there is no
    // state to keep, and `resolvePushStock` answers "sellable" for keep /
    // unknown. Writing that verdict would overwrite a staff 86 with `true`,
    // so those two flags write NO stock verdict at all: `merge: true` keeps
    // whatever the doc already says, and a fresh doc stays sellable (a missing
    // `inStock` is sellable by contract). The vendor's explicit 1 / 0 still
    // write, because they do not depend on the previous state.
    // Pending-divergence fence — BOTH directions against the wanted state
    // (#16): the POS has not accepted our local stock state yet, and this
    // feed was snapshot before that push, so a feed verdict OPPOSITE to the
    // pending want is stale by construction. `want=false` + feed `1` would
    // resurrect a staff 86; `want=true` + feed `0` would undo a staff
    // re-list. Such items write NO stock verdict (`merge` preserves the
    // doc's current `inStock`) and are not counted as a trusted vendor
    // verdict. A verdict AGREEING with the want writes normally (it can
    // only confirm local state). Keep/unknown flags are not fenced — their
    // verdict is derived from the snapshot's local state, which is exactly
    // what the fence protects. A FAILED load (no want map at all) fences
    // both explicit directions. Vendor-managed mode never fences. The
    // `stockVersion`/availability transaction fence at flush time is
    // unchanged and still guards the other fields.
    let fencedByPendingDivergence = false;
    if (config.petpooja.stockPushEnabled) {
      if (pendingDivergenceLoadFailed) {
        fencedByPendingDivergence =
          pushStockFlag === "available" || pushStockFlag === "unavailable";
      } else {
        const pendingWant = pendingDivergenceWantByItemId.get(rawItemId);
        fencedByPendingDivergence =
          pendingWant !== undefined &&
          ((pendingWant === false && pushStockFlag === "available") ||
            (pendingWant === true && pushStockFlag === "unavailable"));
      }
    }
    if (fencedByPendingDivergence) pendingDivergencePreservedCount++;
    // The fence outranks every other trust rule — including the explicit
    // `unavailable` fast path: a fenced vendor `0` (want=true) or `1`
    // (want=false) must write NO stock verdict, exactly like F4's
    // unread-state keep/unknown case.
    // A fail-closed contract verdict (customization hazard or unsupported
    // variation-scoped add-on contract) writes even on keep/unknown flags (it
    // is a local contract verdict, not a vendor stock guess), but never through
    // the pending-divergence fence above.
    const stockVerdictIsTrusted =
      !fencedByPendingDivergence &&
      (forceUnsellableByContract ||
        pushStockFlag === "unavailable" ||
        !currentStockReadFailed ||
        (pushStockFlag !== "keep" && pushStockFlag !== "unknown"));
    if (!stockVerdictIsTrusted) stockStateUnverifiedCount++;
    else if (inStock) trustedInStockTrueCount++;

    // PER-ITEM TAX METADATA (record-only; typed per the capture contract).
    const itemTaxIds = parseItemTaxCsv((item as any).item_tax);
    const taxInclusive = parseTaxInclusiveFlag((item as any).tax_inclusive);
    if (taxInclusive === true) itemsTaxInclusiveTrueCount++;
    if (taxInclusive === false) itemsTaxInclusiveFalseCount++;
    if (taxInclusive === null) itemsTaxInclusiveUnknownCount++;
    let itemTaxIdsUnresolvable = false;
    for (const taxId of itemTaxIds) {
      seenTaxGroupIds.add(taxId);
      if (!taxCatalogueRowIds.has(taxId)) {
        itemTaxIdsUnresolvable = true;
        itemTaxIdsUnresolvableCount++;
      }
    }
    // Owner decision 2026-12-16: menu prices are now EX-GST (`taxModel:
    // exclusive`), so `tax_inclusive === false` is the SUPPORTED shape and
    // must NOT be flagged. The unrepresentable shapes are: tax-inclusive items
    // (`true`), undecodable flags (`null` — we cannot know it is ex-GST), and
    // item-tax ids the captured catalogue cannot name (only when the feed
    // actually captured a tax catalogue, taxCategories > 0). Record-only: no
    // new blocking consumer beyond the existing testRunner reader of this
    // flag.
    const itemTaxUnsupported =
      taxInclusive !== false ||
      (taxCatalogue.rows.length > 0 && itemTaxIds.length > 0 && itemTaxIdsUnresolvable);
    if (itemTaxUnsupported) {
      itemsTaxUnsupportedCount++;
      // Alert scoping: a legacy feed carrying NO tax metadata at all (no
      // `tax_inclusive`, no `item_tax`) flags every item unsupported-by-null
      // but must not raise a fresh operator snapshot on every sync. The
      // per-item flag/census stay truthful; the alert fires when an
      // unsupported item actually carried tax metadata.
      if ((item as any).tax_inclusive !== undefined || itemTaxIds.length > 0) {
        itemsTaxUnsupportedWithMetadataCount++;
      }
    }

    // Record-only: keep the raw-price hazard visible even though
    // `resolvePushStock` now blocks every unpriced item from sale.
    // `unpricedInStockCount` therefore counts items the VENDOR flagged in stock
    // (the old whitelist), not items we would actually sell.
    if (!priceKnown) {
      unpricedSkuCount++;
      if (flagInStock) unpricedInStockCount++;
      const variationFlagged =
        item.itemallowvariation === "1" || item.itemallowvariation === 1 || item.itemallowvariation === true;
      if (variationFlagged) {
        unpricedVariationFlaggedCount++;
        // Item-local `variation` ONLY. The vendor blueprint marks the top-level
        // `variations` object deprecated ("Do not consume this object") and makes
        // the item-local array authoritative, so a non-empty top-level array must
        // never be read as "this item has variations". Counting it here understated
        // the money hazard: an unpriced, in-stock, variation-flagged item whose
        // item-local array is empty is exactly what this counter exists to catch,
        // whatever the deprecated object happens to carry.
        if (flagInStock && !(Array.isArray(item.variation) && item.variation.length > 0)) {
          unpricedInStockVariationMissingCount++;
        }
      }
    }

    // #23: unknown stays unknown (`null`, tri-state) — absent and present
    // empty/whitespace/unrecognised attribute ids are treated identically,
    // never defaulted to veg. See resolvePetpoojaIsVeg.
    const isVeg = resolvePetpoojaIsVeg((item as any).item_attributeid);
    if (isVeg === null) itemsVegUnknownCount++;
    const petpoojaItemOrderType = captureItemOrderType((item as any).item_ordertype);
    if (petpoojaItemOrderType !== null) {
      itemsWithPetpoojaItemOrderType++;
      if (Object.keys(petpoojaItemOrderTypeValues).length < 20 || petpoojaItemOrderTypeValues[petpoojaItemOrderType] !== undefined) {
        petpoojaItemOrderTypeValues[petpoojaItemOrderType] =
          (petpoojaItemOrderTypeValues[petpoojaItemOrderType] || 0) + 1;
      }
    }

    // Read the vendor's OWN spellings first, keep the legacy ones as fallback
    // (alias-tolerant read, matching orderPush.ts). The push sends
    // `item_categoryid` / `itemdescription` / `item_image_url`; the mapper used
    // to read only `itemcategoryid` / `item_description` and so wrote every one
    // of the 166 captured docs as "uncategorized" / "Other" / "".
    // `String(...)` wraps the WHOLE resolution so a numeric `item_categoryid`
    // (the vendor sends strings today, but a number would otherwise be written
    // into the doc as a number) can never land on the document as a number. A
    // string input is unchanged ("90750" stays "90750") and the "uncategorized"
    // fallback stays.
    const categoryId = String(item.item_categoryid || item.itemcategoryid || "uncategorized");
    // The NAME lives only in the top-level catalog, keyed by the id above. If
    // the id is absent from that map, fall back to the item's legacy name, then
    // "Other" — an id the catalog DID carry always resolves to its real name.
    // The lookup normalises with the same String(...) so it stays consistent
    // with the (now always string) id above.
    const categoryName =
      safeOptionalString(
        categoryNames.get(String(categoryId)) || item.itemcategoryname || "Other",
        "Other",
        256
      ) || "Other";

    // M2: add-ons + variations, in the customer/engine shape, with the
    // vendor's ids. NULL means "write nothing" — a plain item must not blank a
    // value a partner set on the doc. Built above (before the stock verdict)
    // via buildItemCustomizationsDetailed; `customizations`/`customizationCensus`
    // are already in scope here.
    // PARTIAL-FEED ADDON FENCE: on a variation item the built array is
    // non-empty even when an attached add-on group could not be resolved
    // (top-level `addongroups` truncated/absent, an id-less attachment, or a
    // group the mapper must skip). Merging that array would wholesale replace
    // `customizations` and silently drop the add-on groups already stored on
    // the doc — a plain (non-variation) item never had this hazard because
    // its built value is null. Same for a non-uniform variation-scoped addon
    // contract, whose built array drops every add-on group. Incomplete
    // contract => write NO `customizations` this run (the complete next feed
    // rewrites it); the item price above still updates.
    const declaredAddonAttachments: any[] = [
      ...(Array.isArray((item as any).addon) ? (item as any).addon : []),
      ...scopedAddonContract.attachments,
    ];
    const hasUnresolvedAddonAttachment = declaredAddonAttachments.some((attachment: any) => {
      const groupId = String(attachment?.addon_group_id ?? "").trim();
      if (!groupId) return true;
      const source = addonGroupsById.get(groupId);
      if (!source) return true;
      if (!Number.isInteger(Number(source.addongroupid ?? groupId))) return true;
      // The group is present but carries no usable option (a truncated or
      // partial feed): the mapper emits no group for it, so merging the built
      // array would replace the stored customizations with a broken (and, if
      // required, unorderable) set. Treat it as unresolved and write nothing.
      return usableAddonOptions(source).length === 0;
    });
    // The mapper's own unresolved/forced verdicts fence the same write: a
    // group dropped for invalid limits, an unsatisfiable required group, or
    // a declared-but-unusable variation set must never wholesale-replace the
    // stored customizations with an incomplete array this run.
    const customizationsToWrite =
      scopedAddonContract.unsupported ||
      hasUnresolvedAddonAttachment ||
      customizationCensus.forceItemUnsellable ||
      customizationCensus.addonAttachmentsUnresolved > 0
        ? null
        : customizations;

    const itemPackingChargeValue = itemPackingCharge((item as any).item_packingcharges);
    if (itemPackingChargeValue !== null) itemsWithItemPackingCharge++;

    const productPayload = {
      id: productId,
      petpoojaItemId: rawItemId,
      name: item.itemname,
      description: safeOptionalString(
        item.itemdescription || item.item_description || "",
        "",
        10000
      ),
      // M2: a variation item is priced by its lowest active variation.
      price: effectivePrice,
      priceAvailable: priceKnown,
      // True when the sellable price came from a variation, for operators.
      priceFromVariation: hasPricedVariation(item),
      ...(customizationsToWrite ? { customizations: customizationsToWrite } : {}),
      categoryId,
      categoryName,
      imageUrl: (() => {
        const rawImage =
          item.itemimageurl || item.item_image_url || item.image_url || item.image || null;
        if (rawImage === null) return null;
        const coerced = safeOptionalString(rawImage, "", 2048);
        return coerced === "" ? null : coerced;
      })(),
      // F4: no verdict when the previous state could not be read (see above).
      // Triplet together: Partner ANDs inStock/isAvailable/available, so a
      // vendor re-list (`in_stock:1`) must clear a staff 86 in the siblings,
      // and a vendor 86 must dark them all.
      ...(stockVerdictIsTrusted ? stockTripletPatch(inStock) : {}),
      // Raw Push Menu value, kept for the operator's next census. The
      // authoritative stock webhook writes `rawInStock` separately.
      pushInStock: rawInStock === undefined ? null : rawInStock,
      isVeg,
      branchId,
      // P1: item-level packaging charge. `""` (the vendor's "none") is null,
      // never 0 silently — the pricing helper treats null as "no charge".
      packingCharge: itemPackingChargeValue,
      // Tax metadata, captured verbatim (2026-10-26): ids/name/rate from the
      // feed; `taxInclusive: null` = undecodable shape (recorded, never
      // coerced); unsupported = unrepresentable in the exclusive-GST model
      // (inclusive true, undecodable null, or unresolved captured-catalogue
      // item-tax ids).
      petpoojaItemTaxIds: itemTaxIds,
      petpoojaTaxInclusive: taxInclusive,
      petpoojaGstType:
        typeof (item as any).gst_type === "string" && (item as any).gst_type.trim() !== ""
          ? (item as any).gst_type
          : null,
      petpoojaTaxUnsupported: itemTaxUnsupported,
      // #23 capture-only metadata (raw scalar; never gates availability).
      petpoojaItemOrderType,
      // Delivery filters products by this restId (stores/{id}.petpoojaRestId
      // must equal the branch's restId once outlets are linked — Runbook §5).
      restId,
      lastPetpoojaSync: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (preRunOwnedIdsForPendingWrites === null) {
      preRunOwnedIdsForPendingWrites =
        catalogueLoaded && !catalogueReadFailed
          ? new Set(catalogueRows.filter((row) => row.owned).map((row) => row.itemId))
          : new Set<string>();
    }
    pendingWrites.push({
      ref: productRef,
      payload: productPayload,
      hasSnapshot: currentStockVersionByItemId.has(rawItemId),
      snapshotVersion: currentStockVersionByItemId.get(rawItemId) ?? 0,
      snapshotInStock: currentStockByItemId.get(rawItemId),
      snapshotIsAvailable: currentStockTripletByItemId.get(rawItemId)?.isAvailable,
      snapshotAvailable: currentStockTripletByItemId.get(rawItemId)?.available,
      countedInStock: stockVerdictIsTrusted && inStock,
      stockVerdictTrusted: stockVerdictIsTrusted,
      commitKind: preRunOwnedIdsForPendingWrites.has(rawItemId) ? "updated" : "created",
    });
    if (pendingWrites.length >= MENU_SYNC_BATCH_LIMIT) {
      await flushPendingWrites();
    }
  }

  await flushPendingWrites();
  } catch (err: any) {
    // A failed chunk must never read as a clean sync: earlier chunks may
    // already be committed (a partial catalogue), the delist pass below must
    // NOT run against it, and the caller gets the original error. Record the
    // partial state on a FAILED row first — best-effort, exactly like the
    // fetch-failure row above, so a logging failure cannot mask the cause.
    try {
      await db.collection("petpooja_sync_logs").doc().set({
        storeId: branchId,
        storeName: branchId,
        scope: "FULL",
        status: "FAILED",
        version: "live",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        createdAt: FieldValue.serverTimestamp(),
        duration: "live",
        // Truthful partial split: guarded transactions counted as each one
        // resolved (before the failed batch), batch writes only on commit.
        created: partialCreatedCount,
        updated: partialUpdatedCount,
        deleted: 0,
        conflicts: 0,
        inStockValues: rawInStockValues,
        catalogueReady: false,
        availabilityWarning: null,
        // PARTIAL WRITE, stated plainly: chunks committed before the failure
        // stay committed; the delist pass was skipped.
        partialWrite: committedItemWrites > 0,
        chunksCommitted: committedChunks,
        itemsCommitted: committedItemWrites,
        validItemsCount,
        malformedItemCount,
        newerStockWritesPreserved,
        error: err?.message || String(err),
        simulated: config.mock.petpoojaPos,
        source: "menuSyncWebhook",
      });
    } catch (logErr: any) {
      console.warn(
        "[Petpooja] chunk-failure sync log persist failed (non-blocking):",
        logErr?.message || logErr
      );
    }
    throw err;
  }

  // TRUTHFUL created/updated: distinct ingested ids split by the PRE-RUN
  // snapshot (owned docs). Without a loaded snapshot (mock explicit-flag
  // feeds) there is no pre-run ownership to split by, so every distinct id
  // reads as created — the same reading the old fabricated counter gave for
  // a genuinely new catalogue.
  {
    const distinctFeedIds = new Set(validItemIds);
    if (catalogueLoaded && !catalogueReadFailed) {
      const preRunOwnedIdsForCounters = new Set(
        catalogueRows.filter((row) => row.owned).map((row) => row.itemId)
      );
      updatedCount = [...distinctFeedIds].filter((id) => preRunOwnedIdsForCounters.has(id)).length;
      createdCount = distinctFeedIds.size - updatedCount;
    } else {
      createdCount = distinctFeedIds.size;
      updatedCount = 0;
    }
  }

  // "The catalogue came out unorderable" gets ONE definition, shared by the
  // operator warning and by the sync-log readiness fields, so the two can never
  // drift apart. An EMPTY feed is deliberately not an all-dark catalogue (an API
  // glitch must not look like a 100% 86-ing), and a partially dark catalogue is
  // normal 86-ing — only "items ingested AND none available" qualifies.
  // Readiness is computed from TRUSTED verdicts only: when the pre-run read
  // failed, keep/unknown items carry no verdict, so with no trusted in-stock
  // item the catalogue is UNVERIFIED (`STOCK_STATE_UNVERIFIED`), never green
  // and never claimed all-dark. A trusted in-stock item still makes it ready.
  const stockStateUnverified = stockStateUnverifiedCount > 0;
  const allDark =
    validItemsCount > 0 && trustedInStockTrueCount === 0 && !stockStateUnverified;
  const catalogueReady = validItemsCount > 0 && trustedInStockTrueCount > 0;
  const availabilityWarning =
    stockStateUnverified && trustedInStockTrueCount === 0
      ? "STOCK_STATE_UNVERIFIED"
      : allDark
        ? "NO_ITEMS_IN_STOCK"
        : null;

  // The alarm that would have caught the 166-item Sold-Out incident. Still a
  // warn only: it never throws and does not change `status`, `error` or the
  // returned counts.
  if (allDark) {
    const census = Object.entries(rawInStockValues)
      .map(([value, count]) => `${value} x${count}`)
      .join(", ");
    console.warn(
      `[Petpooja Menu Sync] menu sync for outlet ${restId} ingested ${items.length} items and NONE are in stock (raw in_stock: ${census}) — the whole catalogue will render as Sold Out; verify the vendor's in_stock encoding`
    );
  }

  // An in_stock value OUTSIDE the §22 table: ONE alert for the whole sync.
  // Nothing was mass-marked unavailable (every such item kept its current
  // state), so this is not an outage — it is a vendor-encoding question that
  // must reach a human before the next push. Recorded on the sync-log row too,
  // so the next real push answers it without a code change.
  if (unknownInStockCount > 0) {
    const census = Object.entries(unknownInStockValues)
      .map(([value, count]) => `${value} x${count}`)
      .join(", ");
    console.warn(
      `[Petpooja Menu Sync] outlet ${restId} sent in_stock value(s) outside the documented encoding (${census}) on ${unknownInStockCount} item(s) — those items kept their current availability; nothing was marked sold out. Confirm the encoding with Petpooja.`
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Menu push for branch ${branchId} carried in_stock value(s) outside the documented §22 encoding (${census}) on ${unknownInStockCount} of ${items.length} item(s). Every affected item KEPT its current availability — nothing was marked sold out. Confirm the vendor's in_stock encoding before trusting stock state from this feed.`,
      branchId,
      context: {
        rawInStockValues: { ...unknownInStockValues },
        unknownInStockCount,
        itemsInFeed: items.length,
        // A state read that failed degrades to "treat as fresh/sellable"; the
        // alert says so rather than implying the keeps were authoritative.
        existingStockReadFailed: currentStockReadFailed,
      },
    }).catch((err: any) => {
      console.warn("[Petpooja Menu Sync] unknown in_stock alert failed:", err?.message || err);
    });
  }

  // PRICE OBSERVABILITY: fire when the vendor flags an unpriced item in stock.
  // resolvePushStock now blocks every unpriced item from sale, so this is no
  // longer a live ₹0-order hazard — but the operator still needs to know the
  // menu contains SKUs that cannot be ordered until their prices are fixed.
  if (unpricedInStockCount > 0) {
    console.warn(
      `[Petpooja Menu Sync] outlet ${restId} ingested ${items.length} items: ${unpricedSkuCount} unpriced, ${unpricedInStockCount} vendor-flagged in stock but blocked from sale because price is missing; ${unpricedInStockVariationMissingCount} of those are variation-flagged without definitions`
    );
  }

  // Loop 6 / POS DELISTING — a SKU deleted or retired on the POS must stop being
  // orderable. The merge above only touches items PRESENT in the push, so
  // without this pass a removed SKU stays live forever (ghost catalog → the
  // kitchen has to reject it → refunds).
  //
  // OWNERSHIP (the thing the first version of this pass got wrong): only
  // products THIS sync writes for THIS branch are candidates. That means, on the
  // document:
  //   - `branchId` equal to this branch (never another outlet),
  //   - a `petpoojaItemId` (a locally authored product has none — leave it),
  //   - not a combo (`isCombo`, local-only),
  //   - not tagged `demoMenuLoad: "qa_20261102_demo_menu"` — the 56 staging DEMO
  //     docs (tools/menu-load-demo.cjs) deliberately borrow unused sandbox item
  //     ids, so they carry a `petpoojaItemId` and would otherwise be delisted on
  //     every sandbox push. This tag is the DEFINITIVE protection for them.
  //
  // The doc-id shape is deliberately NOT required. `prod_<branchId>_<itemid>` is
  // what this sync writes today, but requiring the suffix to equal the
  // `petpoojaItemId` would skip docs whose id was minted under an earlier id (a
  // renumbered POS item) — i.e. it would silently re-open the very defect this
  // pass exists to close. A branch-scoped doc carrying a `petpoojaItemId` was
  // written by this sync (the 86-ing webhook only ever updates existing docs),
  // and delisting is reversible, so ownership rests on those fields.
  //
  // SAFETY: a partial or empty push must never take a menu dark. Two guards:
  //   (a) an empty feed prunes NOTHING;
  //   (b) the feed must cover DELIST_MIN_FEED_SHARE of the branch's known
  //       catalogue.
  // 80% (i.e. at most a 20% single-run drop) because a coarse 50% bar let one
  // push delist 49% of a menu. The 20% ceiling alone is NOT enough though: a
  // 19% shrink passes both guards, and if that run then stamped the smaller
  // feed as the new baseline, repeated 19% shrinks would ratchet the catalogue
  // down (100 → 81 → 66 → …) with no single step looking wrong. So the
  // baseline is a stable HIGH-WATER mark: a successful prune may raise it
  // (growth) but never lowers it — the stamp below is monotonic. The current
  // run's guards are unchanged; comparisons keep using the high-water
  // baseline, so a second shrink is still measured against the original
  // catalogue size and refused once the cumulative drop exceeds 20%. A real
  // menu does not lose a fifth of its SKUs between two pushes; when it appears
  // to, the correct failure direction is that items stay ORDERABLE and a human
  // is told. A genuine large menu change therefore needs a person,
  // deliberately — but the baseline is no longer a one-way trap: after
  // DELIST_BASELINE_RESET_REFUSAL_THRESHOLD consecutive truncated-feed
  // refusals, a stable-id HIGH snapshot asks an operator to confirm the
  // shrink via branches/{id}.petpoojaDelistBaselineAckCount/At, and the next
  // sync honours that ack for that run only (see isDelistBaselineAckHonoured).
  // No single push can take the catalogue dark: the escape needs repeated
  // refusals AND an explicit ack naming the count. A first-ever sync has no
  // known catalogue (0), so the guard is inactive and there is nothing to
  // prune anyway.
  //
  // ACTION: never DELETE a product — history, favourites and old orders refer to
  // it. Flip `inStock:false` + `delistedFromPos:true` + `delistedAt`, merging so
  // every other field survives. A SKU that reappears in a later push has the
  // marker CLEARED (and its stock comes from the push as normal).
  /** Feed must carry ≥80% of the baseline, so one run delists at most 20%. */
  const DELIST_MIN_FEED_SHARE = 0.8;
  /** Hard ceiling on one run's prune: 20% of the baseline. A bigger drop needs a human. */
  const DELIST_MAX_PRUNE_SHARE = 0.2;

  let prunedCount = 0;
  let restoredCount = 0;
  /** Rows skipped because their doc moved after the pre-run snapshot. */
  let delistSkippedMovedCount = 0;
  let restoreSkippedMovedCount = 0;
  /** Benign skips: the doc was deleted after the snapshot — nothing to patch. */
  let delistSkippedDeletedCount = 0;
  let restoreSkippedDeletedCount = 0;
  /** True when a prune/restore pass failed AFTER some chunks committed. */
  let partialPrune = false;
  let skippedPruneReason: string | null = null;
  let pruneRefused = false;
  /** Set only after a prune pass commits cleanly (or an acked reset lands). */
  let delistPassSucceeded = false;
  /** Non-null only when an operator ack resets the baseline this run. */
  let delistBaselineResetValue: number | null = null;
  let honouredDelistBaselineAckCount = 0;
  /** Active denominator computed this run (stamp for refused/moved/failed runs). */
  let delistKnownItemsForStamp: number | null = null;
  /** Escalation context to persist when this run raises the stable snapshot. */
  let delistAckEscalationContext: DelistBaselineAckContext | null = null;
  /** Committed-chunk accumulators, read by the catch to preserve partials. */
  const restorePatchAcc: PatchAccumulator = {
    written: 0,
    skipped: 0,
    movedSkipped: 0,
    deletedSkipped: 0,
  };
  const delistPatchAcc: PatchAccumulator = {
    written: 0,
    skipped: 0,
    movedSkipped: 0,
    deletedSkipped: 0,
  };

  /**
   * One delist/restore patch plus the pre-run snapshot it was decided from.
   * The transaction re-reads the doc and writes only when the snapshot is
   * still current, so a concurrent staff re-list / POS 86 is never overwritten.
   */
  interface DelistPatchPlan {
    row: CatalogueRow;
    data: Record<string, any>;
    /** "delist" also fences stock; "restore" only the delist marker. */
    kind: "delist" | "restore";
  }

  /** Rows per transaction: Firestore caps one at 500 reads + writes. */
  const DELIST_TX_CHUNK = 100;

  /**
   * Merge-write delist/restore patches, per row, in a transaction that
   * rechecks the snapshot:
   *   - delist: `stockVersion`, the availability triplet and the delist marker
   *     must all still match (it writes the triplet, so any stock move wins);
   *   - restore: only the delist marker must still match (it clears the
   *     marker without touching stock).
   * A row that moved is SKIPPED and counted, never clobbered. Without a
   * transaction the snapshot cannot be rechecked, so the pass fails closed.
   */
  interface PatchAccumulator {
    written: number;
    skipped: number;
    movedSkipped: number;
    deletedSkipped: number;
  }
  const newPatchAccumulator = (): PatchAccumulator => ({
    written: 0,
    skipped: 0,
    movedSkipped: 0,
    deletedSkipped: 0,
  });
  /**
   * Chunk outcomes accumulate into `acc` AFTER each committed chunk, so a
   * later-chunk failure preserves the counts already committed (the caller
   * reads them in its catch instead of zeroing a partial prune).
   */
  const commitPatches = async (
    plans: DelistPatchPlan[],
    acc: PatchAccumulator = newPatchAccumulator()
  ): Promise<PatchAccumulator> => {
    if (plans.length === 0) return acc;
    if (typeof (db as any).runTransaction !== "function") {
      throw new Error("datastore does not support transactions for the delist pass");
    }
    for (let i = 0; i < plans.length; i += DELIST_TX_CHUNK) {
      const chunk = plans.slice(i, i + DELIST_TX_CHUNK);
      let callbackRan = false;
      const decisions: Array<{ write: boolean; skipReason?: "moved" | "deleted" }> =
        await (db as any).runTransaction(async (tx: any) => {
          callbackRan = true;
          const decided: Array<{
            plan: DelistPatchPlan;
            write: boolean;
            skipReason?: "moved" | "deleted";
            fresh?: any;
          }> = [];
          for (const plan of chunk) {
            const snap = await tx.get(plan.row.ref);
            if (!snap || snap.exists === false) {
              decided.push({ plan, write: false, skipReason: "deleted" });
              continue;
            }
            const fresh =
              (typeof snap.data === "function" ? snap.data() : undefined) || {};
            const freshDelisted =
              fresh.delistedFromPos === true || fresh.ghostRetired === true;
            const markerMoved = freshDelisted !== plan.row.delisted;
            const stockMoved =
              stockVersionOf(fresh) !== plan.row.stockVersion ||
              hasStockTripletChanged(plan.row, fresh);
            const moved = markerMoved || (plan.kind === "delist" && stockMoved);
            decided.push({
              plan,
              write: !moved,
              skipReason: moved ? "moved" : undefined,
              fresh,
            });
          }
          for (const decision of decided) {
            if (!decision.write) continue;
            const patch =
              decision.plan.kind === "delist"
                ? {
                    ...decision.plan.data,
                    ...stockVersionBumpPatch(stockVersionOf(decision.fresh)),
                  }
                : decision.plan.data;
            tx.set(decision.plan.row.ref, patch, { merge: true });
          }
          return decided.map((decision) => ({
            write: decision.write,
            skipReason: decision.skipReason,
          }));
        });
      if (!callbackRan) {
        // A shim that resolves without running the callback cannot recheck the
        // snapshot; writing nothing and claiming success would silently stop
        // delisting, so fail the pass (reported, exit stays orderable).
        throw new Error("datastore transaction did not run the delist callback");
      }
      (decisions || []).forEach((d) => {
        if (d.write) acc.written++;
        else {
          acc.skipped++;
          if (d.skipReason === "deleted") acc.deletedSkipped++;
          else acc.movedSkipped++;
        }
      });
    }
    return acc;
  };

  if (config.mock.petpoojaPos) {
    // Mock feeds are canned subsets; pruning around them would wipe test
    // catalogs. Reported so the sync log never implies a prune ran.
    skippedPruneReason = "mock_mode";
  } else if (validItemIds.length === 0) {
    // An empty feed leaves the guard's memory untouched (see pruneRefused at
    // the branch stamp): zero is not the catalogue size this branch has.
    pruneRefused = true;
    skippedPruneReason = "empty_feed";
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Menu sync for branch ${branchId} received an EMPTY feed — no SKU was delisted (an empty push is far more likely a vendor/API fault than a genuinely bare menu). Verify the outlet's menu in Petpooja.`,
      branchId,
    });
  } else {
    try {
      // The snapshot is the pre-run state and MUST have been read before the
      // merge: reading it afterwards would report this run's own writes as
      // "current". Unreachable by construction (a non-mock run with a non-empty
      // feed always takes the snapshot), and it fails closed into the
      // prune-failure path below rather than trusting a half-known catalogue.
      if (!catalogueLoaded) {
        throw new Error("catalogue snapshot was not read before the merge");
      }
      if (catalogueReadFailed) {
        throw catalogueReadError || new Error("catalogue snapshot read failed");
      }

      const feedIds = new Set(validItemIds);
      // Feed-present for delist purposes includes name-malformed rows: the
      // vendor listed that SKU, so its previous doc is preserved untouched.
      const presentIds = new Set<string>([...feedIds, ...feedPresentSkippedIds]);
      // Two-phase on purpose: classify first, so a refused pass writes no delists.
      const delistCandidates: CatalogueRow[] = [];
      const restoreCandidates: CatalogueRow[] = [];
      /** Feed ids whose existing doc this sync does NOT own (combo / demo). */
      const feedIdsNotOwned = new Set<string>();
      const ownedFeedIds = new Set<string>();
      /** Owned ids present only as name-malformed rows (still active pre-run). */
      const malformedOwnedFeedIds = new Set<string>();

      for (const row of catalogueRows) {
        if (presentIds.has(row.itemId)) {
          if (feedPresentSkippedIds.has(row.itemId) && !feedIds.has(row.itemId)) {
            // Name-malformed feed row: preserve the previous doc entirely —
            // no restore, no delist, no ingest write for this SKU. An owned
            // doc still counts toward the ACTIVE pre-run denominator.
            if (row.owned) malformedOwnedFeedIds.add(row.itemId);
            continue;
          }
          if (!row.owned) {
            // A doc this sync does not own (a combo, a demo-tagged doc). It is
            // never delisted, restored or counted — same exclusion as before.
            feedIdsNotOwned.add(row.itemId);
            continue;
          }
          // Back in the feed → clear the delist marker. The ingest loop has
          // already taken this SKU's stock from the push.
          if (row.delisted) restoreCandidates.push(row);
          ownedFeedIds.add(row.itemId);
          continue;
        }

        if (!row.owned) continue;

        // Already delisted, still absent, AND still out of stock: nothing to
        // write, and counting it would inflate the denominator until the guard
        // refused every pass. EFFECTIVE stock decides (the AND of the
        // triplet, tolerating legacy docs missing sibling flags): if staff
        // re-listed this SKU while the POS still omits it, skipping
        // unconditionally would leave it orderable forever.
        if (row.delisted && effectiveStockValue(row) === false) continue;

        delistCandidates.push(row);
      }

      // Same-run NEW feed SKUs (no pre-existing owned doc) must NOT inflate
      // the guard denominator: a 100-owned catalogue fed 10 existing + 490
      // invented SKUs would otherwise measure 90 delists against 590 and
      // sail through both guards. The denominator is therefore the ACTIVE
      // pre-run owned catalogue: distinct owned ids that are present in the
      // feed (valid or name-malformed) plus the delist candidates. Absent
      // delisted-dark GHOST docs are excluded — counting them made a stable
      // feed look truncated forever after an acked shrink (100 stamped to
      // 60, then 60 present measured against 60 active + 40 ghosts = 100).
      // knownActiveItems (with new SKUs) is retained only for the stamp on
      // a successful pass and for the genuine first-sync fallback below.
      let newFeedSkus = 0;
      for (const itemId of feedIds) {
        if (!ownedFeedIds.has(itemId) && !feedIdsNotOwned.has(itemId)) newFeedSkus++;
      }
      const knownActiveItems =
        ownedFeedIds.size + newFeedSkus + delistCandidates.length;
      const preRunActiveOwnedIds = new Set<string>([
        ...ownedFeedIds,
        ...malformedOwnedFeedIds,
        ...delistCandidates.map((row) => row.itemId),
      ]);
      const preRunActiveOwned = preRunActiveOwnedIds.size;

      // The guard's memory of the catalogue size, observed by this run.
      observedItemCount = knownActiveItems;

      // A branch baseline OR any active pre-run owned docs pin the guard:
      // the denominator is max(previous, active pre-run) and never includes
      // same-run padding SKUs. Only with neither (a genuine first sync with
      // nothing active pre-run) does the post-ingest fallback size apply.
      const knownItems =
        previousItemCount > 0 || preRunActiveOwned > 0
          ? Math.max(previousItemCount, preRunActiveOwned)
          : knownActiveItems;
      delistKnownItemsForStamp = knownItems;
      const truncatedFeed =
        knownItems > 0 && presentIds.size < knownItems * DELIST_MIN_FEED_SHARE;
      const massDelisting =
        delistCandidates.length > 0 &&
        knownItems > 0 &&
        delistCandidates.length > knownItems * DELIST_MAX_PRUNE_SHARE;

      const feedPresentCount = presentIds.size - feedIdsNotOwned.size;
      const currentAckContext: DelistBaselineAckContext = {
        feedPresentCount,
        candidateCount: delistCandidates.length,
        baselineCount: knownItems,
      };
      // Bound ack: threshold/count/timestamp AND an exact context match
      // against the shrink persisted at escalation. A mismatched (or
      // context-less) ack is not honoured — the run below is a fresh
      // refusal, which increments the count and re-persists fresh context.
      // Empty/failed/moved runs never reach honouring here, and a moved
      // candidate later in this pass un-honours (and un-consumes) it.
      const ackHonoured =
        (truncatedFeed || massDelisting) &&
        isDelistBaselineAckHonoured(
          delistRefusalCountBefore,
          delistBaselineAckCount,
          delistBaselineAckAt
        ) &&
        delistBaselineAckMatchesContext(delistBaselineAckContext, currentAckContext);

      // Restores run INDEPENDENTLY of a delist refusal: they only clear the
      // marker on feed-present owned docs, so a returning SKU must not stay
      // `delistedFromPos:true` (with inStock:true from the ingest) merely
      // because this run's delists were refused.
      if (restoreCandidates.length > 0) {
        const restored = await commitPatches(
          restoreCandidates.map((row) => ({
            row,
            kind: "restore" as const,
            data: {
              delistedFromPos: false,
              delistedAt: null,
              ghostRetired: false,
              ghostRetiredAt: null,
              updatedAt: FieldValue.serverTimestamp(),
            },
          })),
          restorePatchAcc
        );
        restoredCount = restored.written;
        restoreSkippedMovedCount = restored.movedSkipped;
        restoreSkippedDeletedCount = restored.deletedSkipped;
        console.log(
          `[Petpooja Menu Sync] restored ${restoredCount} returned SKU(s) for branch ${branchId} (cleared delistedFromPos)` +
            (restoreSkippedMovedCount > 0
              ? `; ${restoreSkippedMovedCount} skipped (moved since the snapshot)`
              : "")
        );
      }

      if ((truncatedFeed || massDelisting) && !ackHonoured) {
        pruneRefused = true;
        skippedPruneReason = "feed_below_threshold";
        delistRefusalCount = delistRefusalCountBefore + 1;
        console.warn(
          `[Petpooja Menu Sync] REFUSING the POS delisting pass for branch ${branchId}: ${
            truncatedFeed
              ? `feed carries ${feedIds.size} SKU(s) against ${knownItems} known item(s)`
              : `this run would delist ${delistCandidates.length} of ${knownItems} known item(s)`
          } — a partial feed must not take the catalogue dark`
        );
        await captureErrorSnapshot({
          source: "petpooja",
          severity: "high",
          message: `Menu sync REFUSED to delist POS SKUs for branch ${branchId}: ${
            truncatedFeed
              ? `feed has ${feedIds.size} SKU(s) vs ${knownItems} known item(s) (suspected partial/truncated feed)`
              : `would delist ${delistCandidates.length} of ${knownItems} known item(s) in one run`
          }. No product was delisted; re-run once the feed is complete.`,
          branchId,
        });
        // Bounded escape escalation: after enough CONSECUTIVE refusals the
        // shrink is either a persistent vendor truncation or a legitimate
        // menu cut the monotonic baseline can never accept. Ask an operator
        // to confirm — once, with a stable snapshot id so repeated ticks
        // update one auditable alert instead of paging anew each hour.
        if (delistRefusalCount >= DELIST_BASELINE_RESET_REFUSAL_THRESHOLD) {
          // Persist the exact shrink shape being escalated (stamped onto the
          // branch below with this run's other stamp fields); the ack is
          // honoured only by a later run matching it exactly.
          delistAckEscalationContext = { ...currentAckContext };
          await captureErrorSnapshot(
            {
              source: "petpooja",
              severity: "high",
              message: `Menu sync for branch ${branchId} has refused the POS delisting pass ${delistRefusalCount} time(s) in a row (feed ${feedIds.size} SKU(s) vs baseline ${knownItems}, ${delistCandidates.length} candidate(s) would be delisted). If this shrink is legitimate, confirm it by setting branches/${branchId}.petpoojaDelistBaselineAckCount=${delistRefusalCount} and petpoojaDelistBaselineAckAt=<now>; the next sync will honour that ack, reset the delist baseline to the feed size, and delist the absent SKUs. No SKU was delisted by this push.`,
              branchId,
              context: {
                delistRefusalCount,
                knownItems,
                feedItemCount: feedIds.size,
                delistCandidateCount: delistCandidates.length,
                feedPresentCount: currentAckContext.feedPresentCount,
                candidateCount: currentAckContext.candidateCount,
                baselineCount: currentAckContext.baselineCount,
              },
            },
            { snapshotId: delistBaselineResetSnapshotId(branchId) }
          );
        }
      } else {
        if (ackHonoured) {
          // Operator-confirmed legitimate shrink: reset the baseline to the
          // feed-present catalogue for THIS run and let the pass below delist
          // the absent SKUs. Consumed on success (see the branch stamp), so
          // the same ack can never be replayed for a second shrink.
          delistBaselineResetValue = feedPresentCount;
          honouredDelistBaselineAckCount = delistBaselineAckCount;
          observedItemCount = feedPresentCount;
        }
        delistRefusalCount = 0;

        if (delistCandidates.length > 0) {
          const pruned = await commitPatches(
            delistCandidates.map((row) => ({
              row,
              kind: "delist" as const,
              data: {
                // Triplet together — a delisted SKU must be dark in every
                // flag Partner ANDs, not only in `inStock`.
                ...stockTripletPatch(false),
                // The POS no longer lists this SKU: it is not merely "out of
                // stock today", it is gone from the source of truth. The marker
                // says so, and is cleared if it ever comes back.
                delistedFromPos: true,
                delistedAt: FieldValue.serverTimestamp(),
                // Legacy mirror for any operator query written against the
                // previous tombstone flag; both are cleared on re-appearance.
                ghostRetired: true,
                ghostRetiredAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              },
            })),
            delistPatchAcc
          );
          prunedCount = pruned.written;
          delistSkippedMovedCount = pruned.movedSkipped;
          delistSkippedDeletedCount = pruned.deletedSkipped;
          if (delistSkippedMovedCount > 0) {
            console.warn(
              `[Petpooja Menu Sync] skipped ${delistSkippedMovedCount} delist row(s) for branch ${branchId}: the document moved (stock/version/marker) after the pre-run snapshot`
            );
          }
          if (prunedCount > 0) {
            await captureErrorSnapshot({
              source: "petpooja",
              // HIGH, and once per sync (not per item): a slow ratchet — a few
              // SKUs delisted on each of several pushes — must never be silent.
              // Only the branch id and a count: no customer data.
              severity: "high",
              message: `Menu sync delisted ${prunedCount} POS SKU(s) for branch ${branchId} (absent from the POS feed, flipped out-of-stock — not deleted). Verify the outlet's menu if this was not expected; items can be re-listed from the partner app.`,
              branchId,
            });
          }
        }
        if (delistSkippedMovedCount > 0) {
          // A moved-skip means a candidate was NOT delisted this run (a
          // concurrent stock write won). The pass did not complete: do not
          // consume an ack, do not reset the baseline, and preserve the
          // refusal count so the next sync re-evaluates honestly. Benign
          // deleted-doc skips (above) do NOT block success.
          delistPassSucceeded = false;
          delistBaselineResetValue = null;
          honouredDelistBaselineAckCount = 0;
          delistRefusalCount = delistRefusalCountBefore;
          observedItemCount = knownItems;
          pruneRefused = true;
          skippedPruneReason = "delist_skipped_moved";
          console.warn(
            `[Petpooja Menu Sync] delist pass for branch ${branchId} did not fully succeed: ${delistSkippedMovedCount} candidate(s) moved after the snapshot — ack/baseline left untouched for the next sync`
          );
        } else {
          delistPassSucceeded = true;
        }
      }
    } catch (err: any) {
      // A prune failure must NEVER lose the sync result: the merge already
      // committed and the caller still gets its counts. The failure is reported
      // honestly in the sync log and to the operator instead of looking clean.
      // Counts from chunks that DID commit are preserved (accumulators were
      // updated per chunk) — a partial prune must not read as zero.
      prunedCount = delistPatchAcc.written;
      restoredCount = restorePatchAcc.written;
      delistSkippedMovedCount = delistPatchAcc.movedSkipped;
      restoreSkippedMovedCount = restorePatchAcc.movedSkipped;
      delistSkippedDeletedCount = delistPatchAcc.deletedSkipped;
      restoreSkippedDeletedCount = restorePatchAcc.deletedSkipped;
      partialPrune = prunedCount > 0 || restoredCount > 0;
      // No reset, refusal-count advance, or ack consumption on a failed pass:
      // the ack (if any) stays pending so the next healthy sync can honour it.
      delistBaselineResetValue = null;
      honouredDelistBaselineAckCount = 0;
      delistRefusalCount = delistRefusalCountBefore;
      delistPassSucceeded = false;
      // The pass did not complete, so the catalogue memory must be preserved too.
      pruneRefused = true;
      skippedPruneReason = "prune_failed";
      console.warn(
        `[Petpooja Menu Sync] POS delisting pass failed for ${branchId}:`,
        err?.message || err
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Menu sync for branch ${branchId} ingested the feed but FAILED to run the POS delisting pass: ${err?.message || err}. Absent POS SKUs may still be orderable; the sync itself completed.`,
        branchId,
      });
    }
  }

  // Honest handling of tax shapes the uniform payload CANNOT represent:
  // recorded loudly (catalogue decision needed from the vendor), never
  // silently flattened into an unrelated default.
  if (itemsTaxUnsupportedWithMetadataCount > 0) {
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      // Owner decision 2026-12-16 (exclusive-GST model): ex-GST items
      // (tax_inclusive=false) are the SUPPORTED shape and are NOT reported
      // here. Tax-inclusive items, undecodable inclusivity, and unresolvable
      // item-tax rows (when a tax catalogue was captured) are the
      // unrepresentable cases flagged per-item above.
      message: `Menu sync for branch ${branchId} captured tax metadata it cannot order-push representably: ${itemsTaxInclusiveTrueCount} tax-inclusive (tax_inclusive=true) item(s), ${itemsTaxInclusiveUnknownCount} undecodable tax_inclusive item(s), ${itemTaxIdsUnresolvableCount} item-tax row(s) not named by the captured catalogue. Recorded on the product docs (petpoojaTaxInclusive/petpoojaItemTaxIds/petpoojaTaxUnsupported); new exclusive-GST orders send ex-GST lines with GST added, so inclusive/undecodable items need vendor/operator correction.`,
      branchId,
    });
  }
  if (taxCatalogue.payloadHadTaxes && taxCatalogue.rows.length === 0) {
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message: `Menu sync for branch ${branchId} received a taxes[] catalogue whose rows capture nothing — NOT writing petpoojaTaxes (a guessed id would push tax rows that name no outlet row). Reasons: ${taxCatalogue.unsupportedReasons.slice(0, 3).join("; ") || "all rows unsupported"}. Vendor decision needed.`,
      branchId,
    });
  }

  const stampedBaseline =
    delistBaselineResetValue !== null
      ? delistBaselineResetValue
      : pruneRefused
        ? // A refused/failed/moved/empty pass keeps the prior baseline exactly
          // when one exists: a refused run's (possibly inflated) feed must not
          // raise the mark. With NO prior baseline, stamp the ACTIVE pre-run
          // denominator computed this run — never the inflated observed/valid
          // counts (a padded feed's invented SKUs are not catalogue memory).
          // Empty/failed-before-denominator runs keep 0 (stamp-less), so the
          // next run re-derives the active denominator from live docs.
          previousItemCount > 0
          ? previousItemCount
          : delistKnownItemsForStamp !== null
            ? delistKnownItemsForStamp
            : previousItemCount
        : Math.max(previousItemCount, observedItemCount, validItemsCount);

  // #24/#4 packaging stamp decision (computed once, before the branch
  // write): charge key present -> full replace; charge key ABSENT but other
  // keys present -> merge ONLY the present fields into the stored contract
  // (never clobber the stored charge with nulls); no keys (or a partial push
  // with no stored contract to merge into) -> write nothing. Present fields
  // are still censused on the sync log either way.
  // #4 merge rules: a FULL replace happens only when the charge key itself
  // is present. Every other present key merges individually into the stored
  // contract — `pc_taxes_id` alone never nulls `taxOnPacking` (and vice
  // versa), and a partial money push (e.g. only `packaging_applicable_on`)
  // never clobbers the stored charge with `charge: null` / `understood:
  // false`. With no stored contract to merge into, a partial push writes
  // nothing (censused on the sync log either way).
  const hasStoredPackaging =
    existingBranchPackaging &&
    typeof existingBranchPackaging === "object";
  const packagingPartialMerged = Boolean(
    packagingInfo.present &&
      !packagingInfo.chargePresent &&
      hasStoredPackaging
  );
  const packagingTaxOnlyMerged = Boolean(
    packagingPartialMerged && !packagingInfo.moneyPresent && packagingInfo.taxPresent
  );
  let packagingStamp: Record<string, any> | null = null;
  if (packagingInfo.chargePresent && packagingInfo.packaging) {
    packagingStamp = {
      ...packagingInfo.packaging,
      syncedAt: FieldValue.serverTimestamp(),
    };
  } else if (packagingPartialMerged && packagingInfo.packaging) {
    const merged: Record<string, any> = { ...existingBranchPackaging };
    if (packagingInfo.applicableOnPresent) merged.applicableOn = packagingInfo.packaging.applicableOn;
    if (packagingInfo.chargeTypePresent) merged.chargeType = packagingInfo.packaging.chargeType;
    if (packagingInfo.taxOnPackingPresent) merged.taxOnPacking = packagingInfo.packaging.taxOnPacking;
    if (packagingInfo.pcTaxIdsPresent) merged.pcTaxIds = packagingInfo.packaging.pcTaxIds;
    merged.syncedAt = FieldValue.serverTimestamp();
    packagingStamp = merged;
  }

  try {
  await db.collection("branches").doc(branchId).set(
    {
      lastPetpoojaSync: FieldValue.serverTimestamp(),
      // HIGH-WATER BASELINE: `petpoojaItemCount` is the guard's stable memory
      // and is MONOTONIC — a run may raise it (a larger feed) but never lower
      // it. Lowering it after a successful sub-20% prune is exactly the
      // ratchet this prevents: 100 → 81 (passes) → 66 (passes vs 81) → … would
      // walk the catalogue down 19% at a time. It also covers refused,
      // skipped (mock) and failed prunes, which likewise keep the prior size.
      // The only callers that could legitimately shrink the catalogue below
      // 80% of this mark are refused above and escalated to a human.
      petpoojaItemCount: stampedBaseline,
      petpoojaItemCountHighWater: stampedBaseline,
      // Consecutive truncated-feed refusals, so the escalation (and the
      // operator ack that answers it) survives across ticks. Reset by any
      // successful prune pass; preserved by refusals, empty feeds and
      // prune failures.
      petpoojaDelistRefusalCount: delistRefusalCount,
      // Escalation context: when this run raised the stable snapshot at the
      // refusal threshold, persist the exact shrink shape the coming ack
      // will be bound to (feed-present / candidates / baseline).
      ...(delistAckEscalationContext
        ? {
            petpoojaDelistBaselineAckFeedPresentCount:
              delistAckEscalationContext.feedPresentCount,
            petpoojaDelistBaselineAckCandidateCount:
              delistAckEscalationContext.candidateCount,
            petpoojaDelistBaselineAckBaselineCount:
              delistAckEscalationContext.baselineCount,
            petpoojaDelistBaselineAckContext: { ...delistAckEscalationContext },
          }
        : {}),
      // A successful pass consumes any pending ack: an acked reset is spent
      // (and a stale ack on a now-healthy feed can never be replayed later).
      // The consumed values are kept as LastAck* for audit.
      ...(delistPassSucceeded
        ? {
            petpoojaDelistBaselineAckCount: 0,
            petpoojaDelistBaselineAckAt: null,
            petpoojaDelistBaselineAckFeedPresentCount: null,
            petpoojaDelistBaselineAckCandidateCount: null,
            petpoojaDelistBaselineAckBaselineCount: null,
            petpoojaDelistBaselineAckContext: null,
            ...(delistBaselineAckCount > 0
              ? {
                  petpoojaDelistBaselineLastAckCount: delistBaselineAckCount,
                  petpoojaDelistBaselineLastAckAt: delistBaselineAckAt ?? null,
                }
              : {}),
            ...(delistBaselineResetValue !== null
              ? {
                  petpoojaDelistBaselineResetAt: FieldValue.serverTimestamp(),
                  petpoojaDelistBaselineResetFeedSize: delistBaselineResetValue,
                }
              : {}),
          }
        : {}),
      // P1/#24: written only per the stamp decision above — a money-asserting
      // push replaces the contract, a tax-only push merges tax fields into
      // the stored one, and anything else cannot clear a stored contract.
      ...(packagingStamp ? { packaging: packagingStamp } : {}),
      // PROVENANCE-BACKED tax catalogue: only outlet-pushed rows ever land
      // here (orderPush reads these ids first); absent rows change nothing, so
      // a broken capture can never plant a guess.
      ...(taxCatalogue.rows.length > 0
        ? {
            petpoojaTaxes: taxCatalogue.rows,
            petpoojaTaxesSource: "menu_push",
            petpoojaTaxesUnsupportedRowCount: taxCatalogue.unsupported || 0,
            petpoojaTaxesUpdatedAt: FieldValue.serverTimestamp(),
          }
        : {}),
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  } catch (stampErr: any) {
    // The ingest (and any prune) already committed, but the branch stamp
    // failed. Leaving the previous green COMPLETED row as the latest word
    // would hide that — write an explicit FAILED/partial row (best-effort),
    // then surface the original stamp error to the caller.
    //
    // Ack-honoured delist exception: the delist already committed, so the
    // ack must be consumed NOW with a dedicated write. Otherwise the ack
    // (and its context) survives on the branch and could be replayed by a
    // later run for a different shrink. Best-effort only: a second failure
    // is warned, and the original stamp error still surfaces below.
    if (delistPassSucceeded && delistBaselineResetValue !== null && honouredDelistBaselineAckCount > 0) {
      try {
        await db.collection("branches").doc(branchId).set(
          {
            petpoojaItemCount: stampedBaseline,
            petpoojaItemCountHighWater: stampedBaseline,
            petpoojaDelistRefusalCount: 0,
            petpoojaDelistBaselineAckCount: 0,
            petpoojaDelistBaselineAckAt: null,
            petpoojaDelistBaselineAckFeedPresentCount: null,
            petpoojaDelistBaselineAckCandidateCount: null,
            petpoojaDelistBaselineAckBaselineCount: null,
            petpoojaDelistBaselineAckContext: null,
            petpoojaDelistBaselineLastAckCount: honouredDelistBaselineAckCount,
            petpoojaDelistBaselineLastAckAt: delistBaselineAckAt ?? null,
            petpoojaDelistBaselineResetAt: FieldValue.serverTimestamp(),
            petpoojaDelistBaselineResetFeedSize: delistBaselineResetValue,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      } catch (consumeErr: any) {
        console.warn(
          "[Petpooja] ack-consume write after stamp failure also failed (ack may survive; context binding still gates replay):",
          consumeErr?.message || consumeErr
        );
      }
    }
    try {
      await db.collection("petpooja_sync_logs").doc().set({
        storeId: branchId,
        storeName: branchId,
        scope: "FULL",
        status: "FAILED",
        version: "live",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        createdAt: FieldValue.serverTimestamp(),
        duration: "live",
        created: createdCount,
        updated: updatedCount,
        deleted: prunedCount,
        conflicts: 0,
        inStockValues: rawInStockValues,
        catalogueReady: false,
        availabilityWarning: null,
        partialWrite: committedItemWrites > 0 || prunedCount > 0 || restoredCount > 0,
        partialPrune,
        chunksCommitted: committedChunks,
        itemsCommitted: committedItemWrites,
        validItemsCount,
        malformedItemCount,
        prunedCount,
        restoredCount,
        skippedPruneReason,
        error: stampErr?.message || String(stampErr),
        simulated: config.mock.petpoojaPos,
        source: "menuSyncWebhook",
      });
    } catch (logErr: any) {
      console.warn(
        "[Petpooja] branch-stamp-failure sync log persist failed (non-blocking):",
        logErr?.message || logErr
      );
    }
    throw stampErr;
  }

  // Server-side sync audit trail (clients cannot write here by rules).
  // doc().set (not .add) for wider datastore-shim compatibility.
  //
  // FINDING 4c: an accepted body that carries a prose `message` and NO truthy
  // `success` is a vendor failure in a shape we have not captured — it must not
  // be recorded as a clean `error: null`. Refusing it outright was rejected: an
  // undocumented SUCCESS body nesting its catalogue under `restaurants` would
  // then be discarded (a self-inflicted outage). It stays ingesting, and the
  // vendor's own words land in the existing `error` field instead.
  const unexplainedVendorMessage = undocumentedVendorMessage(menuData);
  if (unexplainedVendorMessage) {
    console.warn(
      `[Petpooja Menu Sync] outlet ${restId} (branch ${branchId}) returned a catalogue body with no success flag but the message: ${unexplainedVendorMessage}`
    );
  }
  try {
    await db.collection("petpooja_sync_logs").doc().set({
      storeId: branchId,
      storeName: branchId,
      scope: "FULL",
      status: "COMPLETED",
      version: "live",
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      createdAt: FieldValue.serverTimestamp(),
      duration: "live",
      // TRUTHFUL counters: created = distinct feed ids not owned pre-run,
      // updated = existing owned ids, deleted = actual pruned count.
      created: createdCount,
      updated: updatedCount,
      // TRUTHFUL READINESS: `status` reports that the INGEST completed, which
      // stayed true for a 100%-dark catalogue — exactly how a fully Sold-Out
      // outlet produced a green row with `error: null`. These two fields carry
      // what an operator or health check actually needs: whether anything in the
      // catalogue is orderable, and why not. Additive; `status` and `error` keep
      // their existing meanings, so no existing consumer changes behaviour.
      catalogueReady,
      availabilityWarning,
      deleted: prunedCount,
      conflicts: 0,
      // ADDITIVE observability: the RAW `in_stock` values seen this run, grouped
      // by String(value) — e.g. { "2": 166 }. Record-only; it never influences
      // what the products are, it reports what the vendor actually sent.
      inStockValues: rawInStockValues,
      // Values outside the documented §22 table. Non-zero means ONE alert was
      // raised and those items KEPT their current state.
      inStockUnknownValues: unknownInStockValues,
      inStockUnknownCount: unknownInStockCount,
      // F4: TRUE when the pre-run stock read failed. Keep/unknown items then got
      // NO stock verdict (`stockStateUnverifiedCount` of them), so their previous
      // availability - including a staff 86 - is preserved instead of being
      // overwritten with "sellable". Those items are also excluded from
      // `catalogueReady`/`allDark`: with no trusted in-stock item the row reads
      // `STOCK_STATE_UNVERIFIED`, never green. The next healthy run resolves it.
      existingStockReadFailed: currentStockReadFailed,
      stockStateUnverifiedCount,
      // Items whose snapshot stock was NOT written back because a newer 86
      // write (higher `stockVersion`) landed after the snapshot.
      newerStockWritesPreserved,
      // Pending POS divergences loaded once for this branch: explicit
      // vendor `in_stock=1` verdicts NOT written (local stock preserved
      // until the divergence is cleared; explicit `0` always writes), and
      // whether that load failed closed instead of reading the ledger.
      pendingPosDivergenceCount: pendingDivergenceWantByItemId.size,
      pendingPosDivergenceStockPushEnabled: config.petpooja.stockPushEnabled,
      pendingPosDivergencePreservedCount: pendingDivergencePreservedCount,
      pendingPosDivergenceLoadFailed: pendingDivergenceLoadFailed,
      unpricedSkuCount,
      unpricedInStockCount,
      unpricedVariationFlaggedCount,
      unpricedInStockVariationMissingCount,
      // P4: packaging + menu-shape census. Raw vendor values only, no
      // customer data, and nothing here influences a product document.
      packagingRaw: packagingInfo.raw,
      packagingUnderstood: packagingInfo.packaging
        ? packagingInfo.packaging.understood
        : null,
      // P1/D8: the absent-keys warning lives here, on the sync log.
      packagingWarning,
      // #24 honesty census: which half of the contract this push actually
      // asserted, whether a tax-only merge landed, whether an out-of-bound
      // charge was sanitised away, tax-on-packing asked-but-unhonoured, and
      // the item-level packing-charge census. Record-only.
      packagingMoneyPresent: packagingInfo.moneyPresent,
      packagingTaxPresent: packagingInfo.taxPresent,
      packagingChargePresent: packagingInfo.chargePresent,
      packagingPartialMerged,
      packagingTaxOnlyMerged,
      packagingChargeCapped: packagingInfo.chargeCapped,
      packagingTaxOnPackingUnsupported: packagingInfo.taxOnPackingUnsupported,
      itemsWithItemPackingCharge,
      addonGroupCount,
      itemsAllowingAddons,
      itemsAllowingVariations,
      itemsWithVariationsDefined,
      itemsWithVariationScopedAddons,
      itemsWithUnsupportedVariationScopedAddons,
      malformedItemCount,
      anomalyCensus,
      // POS DELISTING (the sync's other half): how many POS SKUs this run
      // flipped out-of-stock because the feed no longer lists them, and — when
      // it pruned nothing — exactly why. `null` means "the pass ran clean".
      prunedCount,
      restoredCount,
      // Rows the delist/restore transaction skipped because a concurrent write
      // (staff re-list, POS 86, another menu merge) moved the document after
      // the pre-run snapshot. The next sync re-evaluates them.
      delistSkippedMovedCount,
      restoreSkippedMovedCount,
      delistSkippedDeletedCount,
      restoreSkippedDeletedCount,
      partialPrune,
      skippedPruneReason,
      // Delist-baseline escape audit trail (record-only).
      delistRefusalCount,
      delistBaselineReset: delistPassSucceeded && delistBaselineResetValue !== null,
      delistBaselineAckCount: honouredDelistBaselineAckCount,
      delistKnownItems: delistKnownItemsForStamp,
      delistAckContextBound: delistBaselineAckContext,
      delistAckEscalationContext,
      // ADDITIVE tax-metadata census (2026-10-26): the captured rows + every
      // straight count the branch decision depends on. Record-only.
      taxCatalogCaptured: taxCatalogue.rows.length,
      taxCatalogUnsupported: taxCatalogue.unsupported,
      taxCatalogUnsupportedReasons: taxCatalogue.unsupportedReasons.slice(0, 5),
      petpoojaTaxesWritten: taxCatalogue.rows.length > 0,
      itemsTaxInclusiveTrueCount,
      itemsTaxInclusiveFalseCount,
      itemsTaxInclusiveUnknownCount,
      itemsTaxUnsupportedCount,
      itemsTaxUnsupportedWithMetadataCount,
      itemTaxIdsUnresolvableCount,
      // #23 mapper-hazard + capture census (record-only).
      variationDeclaredButUnusableCount,
      variationDuplicateOptionIdsDropped,
      variationOptionsDroppedInvalid,
      addonDuplicateOptionIdsDropped,
      addonOptionsDroppedInvalid,
      addonGroupsDroppedInvalidLimits,
      requiredAddonUnsatisfiableGroupCount,
      itemsForcedUnsellableByCustomizationHazards,
      itemsVegUnknownCount,
      itemsWithPetpoojaItemOrderType,
      petpoojaItemOrderTypeValues,
      error: unexplainedVendorMessage,
      simulated: config.mock.petpoojaPos,
      source: "menuSyncWebhook",
    });
  } catch (err) {
    console.warn("[Petpooja] sync log persist failed (non-blocking):", (err as any)?.message || err);
  }

  // Additive readiness return: the ingest counts above keep their exact
  // meaning, but a caller (manual sync route → header badge) must not read
  // "items written" as "catalogue orderable". `syncState`/`degradedReasons`
  // reuse the status service's derivation so the response and the logged
  // row can never disagree.
  const degradedReasons = degradedReasonsForSyncLog({
    catalogueReady,
    availabilityWarning,
    skippedPruneReason,
    error: unexplainedVendorMessage,
    malformedItemCount,
  });

  return {
    itemCount: validItemsCount,
    categoriesCount: categories.length,
    catalogueReady,
    availabilityWarning,
    syncState: degradedReasons.length > 0 ? "degraded" : "ok",
    degradedReasons,
    prunedCount,
    skippedPruneReason,
    simulated: config.mock.petpoojaPos,
    error: unexplainedVendorMessage,
  };
}

/**
 * Canonical single-value rest-id normalisation — the ONE rule the auth gate
 * uses (`extractPetpoojaRestIdDetailed`): a finite number stringifies, a
 * string trims, anything else (whitespace-only, boolean, object) is not an
 * outlet id. Every rest-id this module consumes — stored outlet bindings as
 * well as payload candidates — goes through it, so a padded/whitespace or
 * non-string value can never shadow a usable id via a bare `||` chain.
 */
function normalizeRestIdValue(value: unknown): string | null {
  return extractPetpoojaRestIdDetailed({ rest_id: value }).restId;
}

/**
 * Canonical rest-id aliases on ONE object, minus `restaurantid` (kept as the
 * deferred last resort by `extractMenuRestId`). Conflict-aware: two different
 * canonical aliases on the same object trust neither. Reading a single alias
 * directly (e.g. only `restID`) let that alias shadow the canonical
 * precedence (`rest_id` first) and bypass conflict detection entirely.
 */
function extractCanonicalRestIdAliases(source: unknown): {
  restId: string | null;
  conflict: boolean;
} {
  if (!source || typeof source !== "object") return { restId: null, conflict: false };
  const s = source as Record<string, unknown>;
  return extractPetpoojaRestIdDetailed({
    rest_id: s.rest_id,
    restId: s.restId,
    restID: s.restID,
    res_id: s.res_id,
    restaurantId: s.restaurantId,
    restaurant_id: s.restaurant_id,
  });
}

/**
 * Extracts the Petpooja restID (menu sharing code) from a menu payload.
 *
 * The Menu API's fetch response puts the code in `restaurants[].details`.
 * A **menu PUSH webhook** uses exactly the same shape — the code lives in
 * `restaurants[0].details.menusharingcode`, NOT in a top-level `rest_id`.
 * Reading only `rest_id` made every push throw "Missing rest_id" and answer
 * HTTP 400 (observed live: dashboard reported
 * `{"error":"","http_code":400}` for a perfectly valid push).
 *
 * Order matters: an explicit top-level `rest_id` still wins when a payload
 * carries one (legacy callers / Update Order Status), then the push's
 * `menusharingcode`, then the numeric `restaurantid`.
 */
export function extractMenuRestId(payload: any): string | null {
  const p = payload || {};
  // ONE canonical precedence shared with the auth gate. If a payload carries
  // two DIFFERENT top-level outlet ids, trust neither: the auth gate refuses
  // the request, and returning null here keeps a direct handler call from
  // resolving a different outlet than the one that was authorised.
  const topLevel = extractPetpoojaRestIdDetailed(p);
  if (topLevel.conflict) return null;
  if (topLevel.restId) return topLevel.restId;

  // SECURITY: the auth gate (`extractPetpoojaWebhookRestId`) validates the
  // per-outlet bearer token against the TOP-LEVEL restaurant id. Reading the
  // nested `menusharingcode` first let a body carry outlet A's top-level id
  // (A's token passes) and outlet B's nested code (B's catalogue is written).
  // Keep the same precedence as auth: the top-level outlet id wins.
  //
  // The top-level aliases (`restaurantid`/`restaurantId`/`restaurant_id`)
  // are already covered above by `extractPetpoojaRestIdDetailed` — the ONE
  // canonical, conflict-aware extraction the auth gate uses first. They must
  // NOT be re-read here with a bare truthiness check: that read accepted a
  // whitespace-only string or a boolean/object and returned `" "` / `"true"`
  // ahead of a valid nested sharing code, so a real push was dropped as an
  // unlinked outlet (and, for a padded code, branch resolution missed on the
  // untrimmed value). Every candidate below therefore goes through the SAME
  // canonical normaliser (`normalizeRestIdValue` /
  // `extractCanonicalRestIdAliases`): a finite number, or a string trimmed
  // non-empty; anything else is not an outlet id and the search continues.
  // Rest-id aliases are read from the containing OBJECT via the canonical
  // extractor — never field-by-field — so an alias such as `restID` cannot
  // shadow the canonical `rest_id` precedence or hide a conflict between
  // two different canonical ids on the same object.
  const restaurants = Array.isArray(p.restaurants) ? p.restaurants : [];
  for (const r of restaurants) {
    const details = r?.details || {};
    // Sharing-code spellings first (push-code precedence, unchanged).
    const sharing =
      normalizeRestIdValue(details.menusharingcode) ??
      normalizeRestIdValue(details.menu_sharing_code);
    if (sharing !== null) return sharing;
    const detailsRest = extractCanonicalRestIdAliases(details);
    if (detailsRest.conflict) return null;
    if (detailsRest.restId) return detailsRest.restId;
    const flat = normalizeRestIdValue(r?.menusharingcode);
    if (flat !== null) return flat;
    const entryRest = extractCanonicalRestIdAliases(r);
    if (entryRest.conflict) return null;
    if (entryRest.restId) return entryRest.restId;
  }
  // Last resort: the numeric Petpooja restaurant id (e.g. "5439"). It is a
  // weaker join key than the sharing code — and as wired it CANNOT resolve to a
  // branch: resolveBranchIdForRestId (item86ingSync.ts) matches
  // where("petpoojaStoreId", "==", restId) EXACTLY, and ops links outlets with
  // the alphanumeric sharing code (e.g. "31z58ciw0h"), so a numeric
  // restaurantid never matches. Kept (rather than dropped) so the caller can log
  // the unlinked outlet loudly and stage it, instead of the push vanishing.
  // Deferred to here across ALL entries, so it never shadows a later entry's
  // sharing code.
  for (const r of restaurants) {
    const usable =
      normalizeRestIdValue(r?.details?.restaurantid) ??
      normalizeRestIdValue(r?.restaurantid);
    if (usable !== null) return usable;
  }
  return null;
}

/**
 * Why a Menu API body cannot be used for a sync — and which KIND of failure it
 * is. The kind matters: the two are not interchangeable downstream.
 *
 *   - "vendor"    the vendor itself reporting its own failure (a falsy
 *                 `success` / `status`). Expected and usually self-healing, so
 *                 it is recorded at severity `medium` and the webhook route
 *                 answers 503 ("retry").
 *   - "malformed" the body is not a menu object at all (not a plain object, or
 *                 a plain object with zero own keys). Genuinely unexpected — a
 *                 bug or a broken caller — so severity stays `high` and the
 *                 route answers 400 ("your request was malformed").
 *
 * Classifying these together as one "refusal" was a real bug: a push body of
 * `{}` / `null` / `[]` answered 503 ("retry") where it had always answered 400.
 */
interface MenuBodyClassification {
  kind: "vendor" | "malformed";
  /**
   * Human-readable detail WITHOUT the "for outlet X" prefix, which the callers
   * below add because it differs per kind.
   */
  reason: string;
}

/**
 * Classifies a Menu API body that cannot be used, else null (accept).
 *
 * A failure must carry a POSITIVE signal — it is never inferred from the ABSENCE
 * of a key. (An earlier revision also refused any body with no `success` key, no
 * top-level `items` array, and a non-empty `message`; that discarded legitimate
 * success bodies — an outage of our own making. A shape like that is now merely
 * FLAGGED in the sync log, see undocumentedVendorMessage.) The rules:
 *   1. not a plain object (null / undefined / array / scalar)
 *                                                       -> malformed
 *      ("response was not a menu object")
 *   2. a plain object with ZERO own keys                -> malformed
 *      ("response was an empty object")
 *   3. `success` PRESENT and FALSY (false, 0, null,
 *      undefined, "", or a string that trims and
 *      lowercases to "0" / "false")                     -> vendor
 *   3b. `success` ABSENT and `status` present and falsy -> vendor
 *      (the module's own canned body and the repo's
 *      probe scripts use `status:"success"` as the
 *      success key, so `status` is a real alternate
 *      signal; `success` always wins when both exist)
 *   4. otherwise                                        -> null (accept)
 * Every captured vendor failure body (the S3 failure body, save_order,
 * update_order_status) carries `success:"0"`, so success-based detection covers
 * every observed failure shape.
 */
function classifyMenuBody(menuData: any): MenuBodyClassification | null {
  // Rule 1: only a plain object can be a menu body. A null / array / scalar
  // body previously reached `menuData.items` and threw an unclassified
  // TypeError instead of a named failure.
  if (menuData === null || menuData === undefined || typeof menuData !== "object" || Array.isArray(menuData)) {
    return { kind: "malformed", reason: "response was not a menu object" };
  }
  const body = menuData as Record<string, any>;

  // Rule 2: an object with no own keys carries neither a signal nor a catalog.
  if (Object.keys(body).length === 0) {
    return { kind: "malformed", reason: "response was an empty object" };
  }

  // Rule 3: an explicitly falsy `success` is the vendor reporting its OWN
  // failure. An absent key, or any truthy value (true, 1, "1", "true"), is NOT
  // a failure — see rule 4.
  const hasSuccess = Object.prototype.hasOwnProperty.call(body, "success");
  if (hasSuccess && isFalsySuccessFlag(body.success)) {
    return { kind: "vendor", reason: bodyMessage(body) || `success=${JSON.stringify(body.success)}` };
  }

  // Rule 3b: `status` is an alternate success signal in this integration, so a
  // falsy `status` (and only when `success` is absent — success always wins) is
  // the same failure. A non-falsy `status` (200, "success") never makes a body a
  // failure.
  if (!hasSuccess && Object.prototype.hasOwnProperty.call(body, "status") && isFalsySuccessFlag(body.status)) {
    return { kind: "vendor", reason: bodyMessage(body) || `status=${JSON.stringify(body.status)}` };
  }

  // Rule 4: accept — including a genuinely empty catalog ({"success":"1",
  // "items":[]}) and a body that simply omits `success`. Deliberate: an
  // explicit failure that nevertheless carries a catalogue
  // ({"success":"0","items":[...]}) is refused by rule 3 BEFORE it reaches here
  // — an explicit vendor failure is never acted on, even when it ships items.
  return null;
}

/** Non-empty `message` string from a body, else null (never inferred). */
function bodyMessage(body: Record<string, any>): string | null {
  return typeof body.message === "string" && body.message.length > 0 ? body.message : null;
}

/** Renders a classification as the operator-facing error message. */
function menuBodyFailureMessage(classification: MenuBodyClassification, restId: string): string {
  const prefix =
    classification.kind === "vendor"
      ? `Petpooja Menu API refused the catalog lookup for outlet ${restId}`
      : `Petpooja Menu API answered for outlet ${restId} with no menu object`;
  return `${prefix}: ${classification.reason}`;
}

/**
 * Returns a human-readable reason when a Menu API response body reports the
 * VENDOR'S OWN failure or is malformed, else null.
 *
 * The Menu API reports failures with HTTP 200 — e.g.
 * `{"success":"0","message":"unable to fetch Object from s3 bucket"}`. Because
 * the live fetch only checked `response.ok`, that body fell through to
 * `menuData.items || []`, so a failed lookup synced zero items and then wrote a
 * `petpooja_sync_logs` row reading `COMPLETED / error: null / created: 0`, and
 * stamped `lastPetpoojaSync` + `petpoojaItemCount: 0` on the branch. An outlet in
 * the middle of a vendor outage was therefore indistinguishable from one that
 * honestly has no menu (observed live 2026-10-17T10:30Z for outlet 31z58ciw0h).
 *
 * Scope note, so this is not mistaken for a data-loss guard: the empty-feed
 * tombstone pass is separately guarded by `items.length > 0`, so this case never
 * retired anything. The harm is purely that a failure was reported as a success.
 *
 * Delegates to classifyMenuBody, which draws the vendor/malformed split; this
 * wrapper keeps its original name and signature for existing callers.
 */
export function menuApiFailureReason(menuData: any, restId: string): string | null {
  const classification = classifyMenuBody(menuData);
  return classification ? menuBodyFailureMessage(classification, restId) : null;
}

/**
 * Falsy `success` flag: false, numeric 0, `null`, `undefined` (a JS-object
 * caller can produce it), "", or a string that trims and lowercases to "0" /
 * "false". Anything else (1, "1", "true", or an arbitrary non-empty string such
 * as "00" / "no" / "error") is NOT a failure signal — the normalisation is
 * deliberately narrow. An ABSENT key is not evaluated here at all.
 */
function isFalsySuccessFlag(success: any): boolean {
  if (success === false || success === 0 || success === "" || success === null || success === undefined) {
    return true;
  }
  if (typeof success === "string") {
    const normalized = success.trim().toLowerCase();
    return normalized === "0" || normalized === "false";
  }
  return false;
}

/**
 * HTTP status for a failed `/petpooja/menu-sync` call.
 *
 * A vendor-side lookup refusal (e.g. the outlet's menu file is not provisioned
 * yet) is transient: 400 would tell Petpooja "your request was malformed — do
 * not retry". Answer 503 so it retries. Genuine caller errors (missing rest_id)
 * keep their 400.
 *
 * A MALFORMED body — one that parses but is unusable ({}, null, [], a scalar) —
 * also stays 400, and that is DELIBERATE, not an oversight. It is a protocol
 * fault, not a transient outage, so its severity stays high (see the live
 * fetch's captureErrorSnapshot). The /petpooja/menu-sync route is
 * operator-triggered from Petpooja's own dashboard, so there is no automatic
 * retry for the status code to steer, and 400 reads as "this is broken" from
 * either direction. Only an EXPLICIT vendor refusal (a present-and-falsy
 * `success`/`status`) is marked retryable with 503.
 */
export function menuSyncFailureStatus(err: any): number {
  // #10 lease refusals on the vendor PUSH route are 503 (retryable) in both
  // forms — busy (concurrent sync) and lease-store unavailable (fail-closed).
  // Vendor retry semantics are UNCONFIRMED: Petpooja may or may not redeliver
  // a 503, so failing closed (503 + audit row) is a deliberate choice over
  // racing a concurrent ingest; the next hourly pull recovers a dropped push.
  // The manual staff route maps busy to 409 instead (see index.ts) — that
  // mapping lives at the route, this one serves the webhook only.
  if (isMenuSyncBusyError(err) || isMenuSyncLeaseUnavailableError(err)) return 503;
  return err?.vendorRefusal === true ? 503 : 400;
}

/** Throws a marked error for a classified failure. Never message-matched. */
function throwMarkedMenuBodyFailure(classification: MenuBodyClassification, restId: string): never {
  const err = new Error(menuBodyFailureMessage(classification, restId)) as Error & {
    vendorRefusal?: true;
    malformedMenuBody?: true;
  };
  if (classification.kind === "vendor") err.vendorRefusal = true;
  else err.malformedMenuBody = true;
  throw err;
}

/**
 * Throws a vendor-refusal-MARKED error when a menu body reports the vendor's
 * own failure; returns void otherwise. A MALFORMED body is deliberately NOT
 * thrown here — this call runs before the `rest_id` requirement, and a body
 * that is not a usable object cannot carry a `rest_id` anyway, so it falls
 * through to the existing "Missing rest_id" 400.
 *
 * The marker property (`vendorRefusal`) — not the message text — is what the
 * live fetch's captureErrorSnapshot (down to `medium` so an hourly scheduler
 * does not page on-call) and the `/petpooja/menu-sync` route (503, "retry")
 * branch on. Message string-matching would break on any vendor copy change.
 */
function throwIfVendorRefusal(menuData: any, restId: string): void {
  const classification = classifyMenuBody(menuData);
  if (classification?.kind === "vendor") throwMarkedMenuBodyFailure(classification, restId);
}

/**
 * Throws a marked error when a body is unusable for ANY reason — vendor refusal
 * or malformed. Used where the body must be a usable catalogue (the live fetch),
 * so that a null / array / empty-object body becomes a NAMED failure (severity
 * `high`) instead of an unclassified TypeError outside any named failure.
 */
function throwIfUnusableMenuBody(menuData: any, restId: string): void {
  const classification = classifyMenuBody(menuData);
  if (classification) throwMarkedMenuBodyFailure(classification, restId);
}

/**
 * A non-empty `message` from a body that carries NO truthy `success` — i.e. a
 * vendor failure in a shape we have not captured, such as
 * `{"message":"unable to fetch Object from s3 bucket"}`.
 *
 * FINDING 4c: refusing this shape outright (as an earlier revision did) risks a
 * self-inflicted outage on an undocumented SUCCESS body that nests its catalogue
 * under `restaurants`. So the body is still ingested, but it must not read as a
 * clean success: the sync-log row's `error` field carries this message instead
 * of null. A genuinely empty catalogue ({"success":"1","items":[]}) keeps
 * `error: null`.
 */
function undocumentedVendorMessage(menuData: any): string | null {
  if (!menuData || typeof menuData !== "object" || Array.isArray(menuData)) return null;
  const body = menuData as Record<string, any>;
  // A truthy `success` — or the truthy `status` alternate this module's canned
  // body and the repo's probe scripts use (see classifyMenuBody rule 3b) —
  // vouches for the catalogue. Honouring ONLY `success` here would flag a body
  // the classifier had just accepted, recording a false `error` on a clean sync.
  if (body.success || body.status) return null;
  return bodyMessage(body);
}

/**
 * Webhook handler for external menu pushes from Petpooja desktop POS.
 */
export async function handlePetpoojaMenuWebhook(payload: any): Promise<{
  success: boolean;
  itemCount: number;
}> {
  const p = payload || {};
  const restId = extractMenuRestId(p);

  // A menu PUSH carries the vendor's OWN success flag, and a FAILED push arrives
  // in the SAME shape as a good one — {"success":"0","items":[]}. Accepting on
  // `Array.isArray(incomingMenu.items)` alone therefore reported
  // {"success":true,"itemCount":0} for a push the vendor had already told us
  // failed, and wrote a green COMPLETED / created:0 row plus
  // petpoojaItemCount: 0. Classify BEFORE the rest_id requirement, so a failed
  // push is named as a vendor refusal (and answered 503, "retry") rather than as
  // a malformed request.
  //
  // Only the VENDOR kind is thrown here; a malformed body ({}, null, [], a
  // scalar) deliberately falls through to the rest_id check below, so it keeps
  // its historic 400 ("Missing rest_id") instead of being answered 503 for a
  // body that carries no rest_id and never could.
  throwIfVendorRefusal(p, restId || "(unidentified outlet)");

  if (!restId) {
    throw new Error("Missing rest_id in Petpooja menu webhook payload");
  }

  // rest_id is Petpooja's id, NOT our branchId — passing it through writes
  // products no branch-scoped view can find. Resolve first; skip loudly if
  // the outlet isn't linked yet (Runbook §5). Mock mode has no Petpooja, so
  // rest_id doubles as the test branch id (existing behavior preserved).
  const { config } = await import("../../config/env");
  let branchId: string | null = null;
  if (config.mock.petpoojaPos) {
    branchId = restId;
  } else {
    const { resolveBranchIdForRestId } = await import("./item86ingSync");
    branchId = await resolveBranchIdForRestId(restId);
  }
  if (!branchId) {
    console.warn(`[Petpooja Webhook] rest_id ${restId} has no linked branch — menu push skipped`);
    return { success: false, itemCount: 0 };
  }

  const result = await syncPetpoojaMenu(branchId, undefined, p);
  // A feed that CARRIED items but ingested none (itemCount 0) was skipped
  // wholesale as malformed — acknowledging that with the vendor's success
  // body would report a listing that never happened, so the route answers
  // its diagnostic failure body instead (`success:false`). A genuinely
  // empty feed (no items carried) keeps its existing success reading.
  const feedItemCount = Array.isArray(p.items) ? p.items.length : 0;
  return {
    success: result.itemCount > 0 || feedItemCount === 0,
    itemCount: result.itemCount,
  };
}

/**
 * The documented HTTP 200 body for a menu push reply:
 * `{"success":"1","message":"Menu items are successfully listed."}`
 * (`success` is the vendor's STRING flag, not a boolean).
 *
 * Only the ACK changes; how the menu is processed — classification, branch
 * resolution, ingest and the sync-log row — is untouched. A refused push (an
 * outlet that is not linked) still answers with the handler's diagnostic body,
 * because Petpooja's success body would claim a listing that did not happen.
 */
export const PETPOOJA_MENU_PUSH_ACK = {
  success: "1",
  message: "Menu items are successfully listed.",
} as const;

export function menuPushAck(): typeof PETPOOJA_MENU_PUSH_ACK {
  return { ...PETPOOJA_MENU_PUSH_ACK };
}
