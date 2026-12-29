import { db } from "../../core/firebase";
// Aliased: `computeSnapshotPricing` has a local `const config` for the branch
// pricing snapshot, and a shadowed import would silently read the wrong object.
import { config as runtimeConfig } from "../../config/env";
import {
  computePackagingFee,
  resolveBranchPricingConfig,
  resolvePackagingFeeSnapshot,
  type BranchPricingConfig,
} from "./branchPricing";
import { brandCommissionForPreGstNetFood } from "./brandCommission";
import { FREE_DELIVERY_THRESHOLD_PAISE, GST_RATE } from "./taxRates";
import { GRILL_COIN_VALUE_RUPEES } from "./lifetimes";
// ONE coupon formula. The discount is not computed here any more: it is the
// coupon authority's answer, so a preview and the charge cannot disagree.
import {
  evaluateCoupon,
  normalizeCoupon,
  normalizeCouponCustomer,
  readCouponUsage,
} from "../coupons/couponAuthority";
import { effectiveStockValue } from "../products/stockFields";

export interface PricingLineItem {
  id: string;
  productId?: string;
  name: string;
  price: number;
  quantity: number;
  /** Cooking instruction; the pricing engine does not use free text. */
  notes?: string;
  customizations?: Array<{ id: string; name: string; price: number }>;
  modifiers?: Array<{ id: string; name: string; priceDelta: number }>;
  /**
   * LEGACY line shape: add-ons carried under `selectedAddons` instead of
   * `modifiers`/`customizations` (older carts and docs). Priced from the
   * catalog exactly like a modifier, deduped by option id against the other
   * arrays — see `applyCatalogBasePrice`.
   */
  selectedAddons?: Array<{
    id?: string;
    optionId?: string;
    name?: string;
    price?: number;
    priceDelta?: number;
  }>;
}

/**
 * One priced line, frozen onto the order's `pricing` snapshot so the POS relay
 * and any later audit can see exactly what the customer was charged per line
 * under the exclusive-GST model: the pre-GST catalog base, each priced option's
 * catalog delta, and the resolved all-in (still pre-GST) unit price.
 */
export interface PricingLineSnapshot {
  productId: string;
  /** Catalog base price in rupees, pre-GST (before any option deltas). */
  basePrice: number;
  /** Resolved all-in unit price in rupees, pre-GST (base + priced options). */
  unitPrice: number;
  /** Each priced option id → its catalog `option.price` delta, in rupees. */
  optionPrices: Record<string, number>;
  quantity: number;
}

export interface CalculateOrderPricingInput {
  items: PricingLineItem[];
  branchId: string;
  orderType: "delivery" | "takeaway" | "dinein";
  /**
   * IGNORED. A request body may still carry it (old clients do), but the
   * customer-facing fee is the SERVER-persisted courier quote: see
   * `serverDeliveryFee`. Reading this field is how a client used to set its own
   * delivery price.
   */
  deliveryFee?: number;
  /**
   * SERVER-ONLY. The fee from the persisted `delivery_fee_quotes` document
   * (R5/R6). No HTTP route maps any request field onto this; only
   * `createPaymentOrder` and `repriceOrderForVerification` may supply it.
   */
  serverDeliveryFee?: number;
  /** Client-supplied packaging — IGNORED. The branch config is the source. */
  packagingFee?: number;
  /**
   * SERVER-ONLY. Packaging locked from a server-written pricing snapshot
   * (R7 repricing), so a branch config edit between pricing and verification
   * cannot move a total the customer already agreed to.
   */
  serverPackagingFee?: number;
  couponCode?: string;
  /**
   * The customer the per-customer coupon limit applies to. Optional: a walk-in
   * or guest checkout has none, and a customer-scoped coupon then simply
   * refuses (it was issued to somebody).
   */
  customerId?: string | null;
  loyaltyPointsToRedeem?: number;
  /**
   * SERVER-ONLY. The free-delivery threshold in paise. Defaults to Rs.300.
   * `repriceOrderForVerification` passes the stored threshold (or a value above
   * any total for legacy orders) so an old agreed total is not repriced under a
   * newer rule.
   */
  freeDeliveryThresholdPaise?: number;
}

export interface PricingBreakdown {
  /**
   * Tax model stamp (owner decision 2026-12-16): menu prices EXCLUDE GST and
   * GST is added at checkout. Orders persisted before this stamp are legacy
   * GST-inclusive rows — settlements/reprice detect them by its absence.
   */
  taxModel: "exclusive";
  /** Always `false` under the exclusive model (GST is added, not included). */
  taxInclusive: false;
  /** Pre-GST catalog subtotal in rupees (before discount/loyalty). */
  foodSubtotal: number;
  /** Pre-GST packaging charge in rupees, as resolved (unchanged resolution). */
  packagingFee: number;
  deliveryFee: number;
  /** Total GST added at checkout: `foodGst + packagingGst`, in rupees. */
  gst: number;
  /** 5% GST on the pre-GST net food, in rupees. */
  foodGst: number;
  /** 5% GST on the packaging fee, in rupees. */
  packagingGst: number;
  /** Half of `gst`, rounded in paise; `cgst + sgst === gst` exactly. */
  cgst: number;
  sgst: number;
  /** Per-line pre-GST price evidence, one entry per input item in order. */
  lineSnapshots: PricingLineSnapshot[];
  discount: number;
  loyaltyDiscount: number;
  grandTotal: number;
  /** True when pricing used a default input (no branchId → default packaging).
   *  Catalog read failures refuse with 503; they never degrade to a client price. */
  pricingDegraded: boolean;
  /** True when the customer paid Rs.0 delivery because the pre-discount menu subtotal ≥ the threshold. */
  freeDeliveryApplied: boolean;
  /** The threshold used, in paise (Rs.300 by default). */
  freeDeliveryThresholdPaise: number;
  split: {
    /**
     * F3 (owner decision 2026-11-01): the courier fee the customer paid stays
     * with the brand (one Borzo account pays every courier), so it is NOT
     * branch earnings. 0 when delivery is free or off-delivery.
     */
    courierFeePaise: number;
    /** The actual courier quote, in paise. Brand cost when delivery is free. */
    courierCostPaise: number;
    /** The part of `courierCostPaise` the brand absorbs (free-delivery orders). */
    deliverySubsidyPaise: number;
    /** 5% of the pre-GST net food value. */
    brandCommissionPaise: number;
    /** 18% GST on `brandCommissionPaise`. */
    brandCommissionGstPaise: number;
    /** Branch earnings: total minus courier fee minus brand commission + GST. */
    branchTransferPaise: number;
    /** The charged total in paise (kept so the split always reconciles). */
    totalAmountPaise: number;
  };
}

/**
 * Owner decision 2026-12-16: menu prices EXCLUDE GST. GST at 5% is ADDED at
 * checkout on the net food and on the packaging fee (delivery untaxed). The
 * rate lives in `taxRates.ts` so the brand-commission module uses the same 5%.
 * Legacy inclusive orders (no `taxModel` stamp) are handled only at the
 * settlement/reprice seams — never by re-deriving a new bill inclusively.
 */
export { GST_RATE } from "./taxRates";

/** Round to whole paise (2 decimals). */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}


/**
 * Computes unit price for a single line item including customizations and modifiers.
 */
export function computeItemUnitPrice(item: PricingLineItem): number {
  let unitPrice = Number(item.price) || 0;

  // Selections are a SET: `validateOptionSelections` counts distinct ids, so
  // pricing must charge each option once. The same id repeated (or sent in
  // both customizations and modifiers after a cart restore) was charged per
  // entry here — an overcharge the validation had already waved through.
  const seenOptionIds = new Set<string>();
  const addOnce = (rawId: unknown, delta: number): void => {
    const id = String(rawId ?? "").trim();
    if (id) {
      if (seenOptionIds.has(id)) return;
      seenOptionIds.add(id);
    }
    // Loop 3: addon deltas are never negative — a tampered client item
    // must not discount via negative customizations (use coupons).
    unitPrice += Math.max(0, Number(delta) || 0);
  };

  if (Array.isArray(item.customizations)) {
    for (const c of item.customizations) {
      addOnce(c?.id ?? (c as any)?.optionId, c.price);
    }
  }

  if (Array.isArray(item.modifiers)) {
    for (const m of item.modifiers) {
      addOnce(m?.id ?? (m as any)?.optionId, m.priceDelta);
    }
  }

  // Legacy `selectedAddons` carry their delta under `price` (older carts) or
  // `priceDelta`; deduped by id above so a line carrying the same add-on in
  // both shapes is still charged once.
  if (Array.isArray(item.selectedAddons)) {
    for (const m of item.selectedAddons) {
      addOnce(
        m?.id ?? (m as any)?.optionId,
        (m as any)?.priceDelta ?? (m as any)?.price
      );
    }
  }

  // Paise-exact: 1.10 + 2.20 must be 3.30, not 3.3000000000000003.
  return round2(Math.max(0, unitPrice));
}

/** Branch config (royalty/packaging) lives in the shared helper. */
/** Catalog option identity shared by selection validation and price lookup. */
function catalogOptionId(option: any): string {
  return (
    String(option?.id ?? "").trim() ||
    String(option?.optionId ?? "").trim()
  );
}

/**
 * PAY-16: builds { optionId → catalog price } from a product document's
 * `customizations` groups (the exact data the customer app maps in
 * menuService.mapToCustomizationGroups). Returns null when the product carries
 * no option data AT ALL, which makes any selection on it unpriceable.
 */
export function catalogOptionPrices(
  productCustomizations: any[] | undefined
): Map<string, number> | null {
  if (!Array.isArray(productCustomizations)) return null;
  const prices = new Map<string, number>();
  for (const group of productCustomizations) {
    const options = Array.isArray(group?.options) ? group.options : [];
    for (const option of options) {
      const id = catalogOptionId(option);
      if (!id) continue;
      const raw = option?.price;
      const price = typeof raw === "number" ? raw : Number(raw ?? 0);
      prices.set(id, Number.isFinite(price) ? price : NaN);
    }
  }
  return prices;
}

function itemOptionUnverified(itemName: string, detail: string): Error {
  const err: any = new Error(
    `${itemName} has an option that could not be verified against the menu — please refresh your cart and try again (${detail}).`
  );
  err.statusCode = 422;
  err.code = "ITEM_OPTION_UNVERIFIED";
  return err;
}

function itemOptionError(code: string, itemName: string, detail: string): Error {
  const err: any = new Error(`${itemName}: ${detail}`);
  err.statusCode = 422;
  err.code = code;
  return err;
}

/**
 * M2a: the SERVER enforces the product's own selection rules, so a tampered
 * client cannot skip a required variation and pay the base price, stack more
 * options than a group allows, or pick an unavailable option.
 *
 * The customer app enforces the same limits (ProductCustomizerModal:
 * required groups block Add-to-cart, multi-select is capped at maxSelect, and
 * out-of-stock options are disabled), so an honest order is never refused.
 *
 * No customizations on the product → nothing to enforce.
 */
export function validateOptionSelections(
  item: PricingLineItem,
  productCustomizations?: any[]
): void {
  if (!Array.isArray(productCustomizations)) return;
  const itemName = String((item as any)?.name || "An item");

  const selectedIds = new Set<string>();
  for (const c of item.customizations || []) {
    const id = String(c?.id ?? (c as any)?.optionId ?? "").trim();
    if (id) selectedIds.add(id);
  }
  for (const m of item.modifiers || []) {
    const id = String(m?.id ?? (m as any)?.optionId ?? "").trim();
    if (id) selectedIds.add(id);
  }
  for (const m of (item as any).selectedAddons || []) {
    const id = String(m?.id ?? m?.optionId ?? "").trim();
    if (id) selectedIds.add(id);
  }

  for (const group of productCustomizations) {
    if (!group || typeof group !== "object") continue;
    const options: any[] = Array.isArray(group.options) ? group.options : [];
    const groupId = String(group.id ?? "");
    const selectedInGroup = options.filter((option) =>
      selectedIds.has(catalogOptionId(option))
    );

    // Client min parity (menuService.mapToCustomizationGroups).
    const minSelections =
      Number(group.minSelections ?? group.minSelect ?? 0) || 0;
    const required = minSelections > 0 || group.required === true;
    if (required && selectedInGroup.length === 0) {
      throw itemOptionError(
        "ITEM_OPTION_REQUIRED",
        itemName,
        `a required option group${group.name ? ` "${group.name}"` : ""} has no selection`
      );
    }
    // "Choose any 2 sides" is a minimum, not just a required-any check. The
    // customer UI enforces it, but the server is the authority for a stale or
    // tampered client.
    if (minSelections > 1 && selectedInGroup.length < minSelections) {
      throw itemOptionError(
        "ITEM_OPTION_REQUIRED",
        itemName,
        `option group${group.name ? ` "${group.name}"` : ""} requires at least ${minSelections} selection(s), got ${selectedInGroup.length}`
      );
    }

    // Client effective-max parity (menuService.ts:132-138 + customizerSelection):
    //   min = Number(group.minSelections ?? group.minSelect ?? 0) || 0
    //   rawMax = Number(group.maxSelections ?? group.maxSelect ?? 0) || 0
    //   max = rawMax > 0 ? rawMax : Math.max(min, 1)
    //   selection = max > 1 ? "multi" : "single" (single caps at 1; multi caps
    //   at floor(max), or unlimited when max is Infinity).
    // So absent, zero, negative or NaN maxSelections is NOT unlimited: it
    // resolves to Math.max(min, 1) on the customer menu too.
    const rawMax =
      Number(group.maxSelections ?? group.maxSelect ?? 0) || 0;
    const clientMax = rawMax > 0 ? rawMax : Math.max(minSelections, 1);
    const maxSelections =
      clientMax > 1 ? Math.floor(clientMax) : 1;
    if (
      Number.isFinite(maxSelections) &&
      selectedInGroup.length > maxSelections
    ) {
      throw itemOptionError(
        "ITEM_OPTION_LIMIT",
        itemName,
        `option group${group.name ? ` "${group.name}"` : ""} allows ${maxSelections} selection(s), got ${selectedInGroup.length}`
      );
    }

    // Client `outOfStock` flag parity (menuService.ts:141-166): strict `===
    // false` / `=== true` checks only — an omitted `inStock` or `available` is
    // NOT treated as out of stock on the customer menu either. Group flags
    // mark every option in the group out of stock.
    const groupUnavailable =
      group.isAvailable === false ||
      group.inStock === false ||
      group.available === false ||
      group.disabled === true;
    for (const option of selectedInGroup) {
      if (
        groupUnavailable ||
        option?.isAvailable === false ||
        option?.outOfStock === true ||
        option?.inStock === false ||
        option?.available === false ||
        option?.disabled === true
      ) {
        throw itemOptionError(
          "ITEM_OPTION_UNAVAILABLE",
          itemName,
          `option "${String(option?.name ?? option?.id ?? "")}" is not available`
        );
      }
    }
    void groupId;
  }
}

/**
 * Unit price for a line from its AUTHORITATIVE catalog price plus its own
 * add-on deltas (the engine's own rule). Exported for the POS relay (POS-11),
 * which must price lines from the same source instead of the order document.
 *
 * PAY-16: the add-on deltas come from the CATALOG too. Every selected
 * customization/modifier must exist in the product's own option data and is
 * charged the catalog's price; the cart's `price`/`priceDelta` is never read.
 */
export function applyCatalogBasePrice(
  item: PricingLineItem,
  catalogPrice: number,
  productCustomizations?: any[]
): number {
  return resolveCatalogLinePrice(item, catalogPrice, productCustomizations)
    .unitPrice;
}

/**
 * The catalog-pricing rule with its evidence: the resolved unit price AND the
 * per-option catalog deltas actually charged (deduped by option id), so the
 * snapshot seam can freeze both onto the order (`lineSnapshots`) without a
 * second, possibly divergent, pricing pass. Legacy `selectedAddons` are
 * priced exactly like modifiers (same catalog lookup, same dedupe), so a line
 * that carries them only in that shape is charged — and snapshotted — too.
 */
export function resolveCatalogLinePrice(
  item: PricingLineItem,
  catalogPrice: number,
  productCustomizations?: any[]
): { unitPrice: number; optionPrices: Record<string, number> } {
  let base = catalogPrice;
  const chargedOptionPrices: Record<string, number> = {};
  const selections: Array<{ id: string; kind: string; label: string }> = [];
  if (Array.isArray(item.customizations)) {
    for (const c of item.customizations) {
      selections.push({
        id: String(c?.id ?? (c as any)?.optionId ?? "").trim(),
        kind: "customization",
        label: String((c as any)?.name || c?.id || ""),
      });
    }
  }
  if (Array.isArray(item.modifiers)) {
    for (const m of item.modifiers) {
      selections.push({
        id: String(m?.id ?? (m as any)?.optionId ?? "").trim(),
        kind: "modifier",
        label: String((m as any)?.name || m?.id || ""),
      });
    }
  }
  if (Array.isArray(item.selectedAddons)) {
    for (const m of item.selectedAddons) {
      selections.push({
        id: String(m?.id ?? (m as any)?.optionId ?? "").trim(),
        kind: "modifier",
        label: String((m as any)?.name || m?.id || ""),
      });
    }
  }

  // M2a: enforce required groups, per-group limits and availability whether or
  // NOT the line carries selections — a tampered client could otherwise skip a
  // required variation entirely and pay the base price.
  const itemName = String(item?.name || "An item");
  validateOptionSelections(item, productCustomizations);

  if (selections.length > 0) {
    const optionPrices = catalogOptionPrices(productCustomizations);
    if (!optionPrices) {
      throw itemOptionUnverified(
        itemName,
        `the menu has no option data for this product (selected: ${selections
          .map((s) => s.label || s.id)
          .filter((label) => label !== "")
          .join(", ") || "unnamed option"})`
      );
    }
    // Charge each distinct option once per line (see computeItemUnitPrice):
    // a duplicated selection entry — or the same id in both arrays — must not
    // add its catalog price again.
    const chargedOptionIds = new Set<string>();
    for (const selection of selections) {
      if (!selection.id) {
        throw itemOptionUnverified(
          itemName,
          `a ${selection.kind}${selection.label ? ` "${selection.label}"` : ""} has no id`
        );
      }
      if (chargedOptionIds.has(selection.id)) continue;
      chargedOptionIds.add(selection.id);
      const price = optionPrices.get(selection.id);
      if (price === undefined || !Number.isFinite(price)) {
        throw itemOptionUnverified(
          itemName,
          `${selection.kind} "${selection.label || selection.id}" (${selection.id}) is not on the menu`
        );
      }
      if (price < 0) {
        throw itemOptionUnverified(
          itemName,
          `${selection.kind} "${selection.label || selection.id}" has an invalid catalog price`
        );
      }
      base += price;
      chargedOptionPrices[selection.id] = price;
    }
  }

  // Paise-exact unit price: catalog paise sums carry binary float drift
  // (1.10 + 2.20 = 3.3000000000000003) that must not reach the bill.
  return {
    unitPrice: round2(Math.max(0, base)),
    optionPrices: chargedOptionPrices,
  };
}

/**
 * Availability-only catalogue probe: is every line in this cart sellable RIGHT
 * NOW?
 *
 * `calculateOrderPricing` is the authoritative price+eligibility gate, but it
 * also needs the full pricing inputs (a delivery needs its persisted courier
 * quote). Re-pricing a reusable intent to *check availability* therefore
 * refused every ordinary delivery retry with DELIVERY_FEE_REQUIRED — a
 * customer-facing outage caused by a safety check. This probe re-reads the
 * SAME catalogue documents (`products/{id}`) with the SAME fail-closed rule
 * the engine applies (the canonical stock triplet must AND to true) and
 * raises the SAME typed `ITEM_UNAVAILABLE` refusal, without touching money.
 *
 * A catalogue read FAILURE is an outage, not unavailability: it is refused with
 * a retryable 503 so a Firestore blip can never cancel a customer's checkout.
 */
export async function assertCatalogLinesSellable(items: any[]): Promise<void> {
  const lines = Array.isArray(items) ? items : [];
  const wanted = [
    ...new Set(
      lines
        .map((item) => String((item as any)?.productId ?? (item as any)?.id ?? "").trim())
        .filter((id) => id.length > 0)
    ),
  ];
  if (wanted.length === 0 || !db || typeof db.collection !== "function") return;

  const availability = new Map<string, unknown>();
  try {
    if (typeof (db as any).getAll === "function") {
      try {
        const snaps = await (db as any).getAll(
          ...wanted.map((id) => db.collection("products").doc(id))
        );
        for (const snap of snaps) {
          if (snap?.exists) availability.set(snap.id, effectiveStockValue(snap.data() as any));
        }
      } catch {
        availability.clear();
        for (const id of wanted) {
          const snap = await db.collection("products").doc(id).get();
          if (snap?.exists) availability.set(id, effectiveStockValue(snap.data() as any));
        }
      }
    } else {
      for (const id of wanted) {
        const snap = await db.collection("products").doc(id).get();
        if (snap?.exists) availability.set(id, effectiveStockValue(snap.data() as any));
      }
    }
  } catch (err: any) {
    const { captureErrorSnapshot } = await import("../../core/errors").catch(() => ({
      captureErrorSnapshot: async () => {},
    }));
    await captureErrorSnapshot({
      source: "payments",
      severity: "high",
      message: `Availability recheck failed for a payable intent (${wanted.length} lines) — refused, retryable`,
      errorStack: err?.stack,
    }).catch(() => undefined);
    const outage: any = new Error(
      "Menu availability could not be verified — please retry checkout."
    );
    outage.statusCode = 503;
    outage.code = "MENU_AVAILABILITY_UNAVAILABLE";
    throw outage;
  }

  for (const id of wanted) {
    // A product doc we have no price eligibility proof for is NOT silently
    // sellable: the engine refuses that case too (ITEM_PRICE_UNVERIFIED). Here
    // only a recorded 86 (canonical triplet AND evaluates to false) is proven
    // unavailability; a genuinely missing doc keeps the engine's own typed
    // refusal on the fresh path and is not converted into a false "86'd" here.
    if (availability.get(id) === false) {
      const item = lines.find(
        (line) =>
          String((line as any)?.productId ?? (line as any)?.id ?? "").trim() === id
      );
      const unavailable: any = new Error(
        `${String((item as any)?.name || "An item")} is no longer available — please review your cart.`
      );
      unavailable.statusCode = 409;
      unavailable.code = "ITEM_UNAVAILABLE";
      throw unavailable;
    }
  }
}

/* ------------------------------------------------------------------------- *
 * Snapshot pricing seam (walk-in create transaction, R1 scope)
 * ------------------------------------------------------------------------- */

/**
 * A product document as read INSIDE the caller's Firestore transaction.
 *
 * The caller owns the read so the total it writes is computed from the SAME
 * snapshot it verified — no cache, no second read, no drift between "what we
 * checked" and "what we charged".
 */
export interface SnapshotProduct {
  /** Catalogue price in rupees, pre-GST (exclusive model). Must be finite and >= 0. */
  price: number;
  /** Sellable ONLY when explicitly `true` — the engine's fail-closed rule. */
  inStock: unknown;
  /** POS tombstones (soldOutTimer.scheduler isPosDelisted): any `true` blocks sale. */
  delistedFromPos?: boolean;
  ghostRetired?: boolean;
  deleted?: boolean;
  /** The product's own option groups, when the doc carries them (PAY-16). */
  customizations?: any[];
}

export interface SnapshotPricingInput {
  items: PricingLineItem[];
  orderType: "delivery" | "takeaway" | "dinein";
  /** Products read in the caller's transaction, keyed by product id. */
  products: ReadonlyMap<string, SnapshotProduct>;
  /** Branch pricing config read in the SAME transaction. Required. */
  branchConfig: BranchPricingConfig | null;
  /** Branch id — coupon eligibility only. Membership is the route's check. */
  branchId?: string;
  /** Coupon document read in the same transaction, when the order carries one. */
  coupon?: any | null;
  /**
   * Committed + live-reserved redemptions, read from the coupon authority's
   * counters in the same snapshot as `coupon`. Absent means "unknown", which
   * the authority treats as zero usage — the caller that RESERVES the slot
   * (`reserveCouponInTx`) is the one that enforces the cap atomically.
   */
  couponUsage?: { totalUsed?: number; customerUsed?: number };
  /** Customer whose per-customer limit applies. */
  customerId?: string | null;
  loyaltyPointsToRedeem?: number;
  /** R7: a server-locked packaging fee (repricing an agreed total). */
  packagingFeeOverride?: number;
  /** SERVER-ONLY: the persisted courier quote for a delivery. */
  serverDeliveryFee?: number;
  /** Clock for coupon expiry; no I/O either way. Defaults to Date.now(). */
  nowMs?: number;
  /** Free-delivery threshold in paise; defaults to Rs.300. */
  freeDeliveryThresholdPaise?: number;
}

export interface SnapshotPricingResult extends PricingBreakdown {
  /**
   * True when the branch's Petpooja packaging was not understood and a
   * fallback fee was used. This seam never writes, so a caller that wants the
   * warning records it AFTER its transaction commits.
   */
  packagingUsedFallback: boolean;
}

function pricingInputError(statusCode: number, code: string, message: string): Error {
  const err: any = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Defense in depth behind the zod schema (direct callers bypass routes):
 * reject unpriceable items instead of coercing them (qty 0 → phantom +1,
 * price "abc" → free item — both real over/under-charge vectors).
 * Shared by the live engine and the snapshot seam so both refuse identically.
 */
function assertPriceableItems(items: PricingLineItem[]): void {
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    const err: any = new Error("Order must contain 1–100 items.");
    err.statusCode = 400;
    throw err;
  }
  for (const item of items) {
    const price = Number((item as any)?.price);
    const qty = Number((item as any)?.quantity);
    if (!Number.isFinite(price) || price < 0 || price > 100000 || !Number.isInteger(qty) || qty < 1 || qty > 99) {
      const err: any = new Error(`Invalid item in order (price and quantity 1–99 required): ${(item as any)?.productId || (item as any)?.id || "unknown"}.`);
      err.statusCode = 400;
      throw err;
    }
  }
}

/**
 * Coupon discount from a document the caller already read. Pure: the clock and
 * the usage counters are passed in.
 *
 * This is a thin delegate to the coupon authority (`evaluateCoupon`): the
 * canonical rules (active, validity window, branch scope, customer scope,
 * minimum order, per-customer limit, total cap, max discount, percent clamp,
 * floor 0, ceiling at the food subtotal) live in ONE place. The old local
 * implementation read `expiresAt`/`branchId` only, so a coupon written in the
 * canonical shape was silently ignored — the two-authority bug this replaces.
 */
function computeCouponDiscount(
  couponDoc: any,
  foodSubtotal: number,
  branchId: string,
  nowMs: number,
  usage?: { totalUsed?: number; customerUsed?: number },
  customerId?: string | null
): number {
  const coupon = couponDoc
    ? normalizeCoupon(String(couponDoc.code ?? ""), couponDoc)
    : null;
  const evaluation = evaluateCoupon(coupon, {
    foodSubtotal,
    branchId,
    nowMs,
    customerId: normalizeCouponCustomer(customerId),
    totalUsed: usage?.totalUsed,
    customerUsed: usage?.customerUsed,
  });
  return evaluation.discount;
}

/**
 * PURE pricing from a caller-supplied snapshot. No Firestore, no cache, no
 * logging, no provider call — safe to invoke inside a Firestore transaction
 * after it has read `products`, `branches` and (optionally) `coupons`.
 *
 * `calculateOrderPricing` delegates here after doing the reads, so there is
 * exactly ONE money formula: exclusive GST added at checkout (5% on the net
 * food AND on the packaging fee; delivery untaxed), packaging, coupon and
 * loyalty clamps, paise-exact CGST/SGST split, grand total and the F3
 * branch/courier split. The result is stamped `taxModel: "exclusive"` /
 * `taxInclusive: false` and carries per-line `lineSnapshots`; order creators
 * spread the totals, so the persisted `pricing` object inherits all three.
 *
 * Fail closed on anything unverifiable: a missing or non-finite catalogue
 * price, a line that is not explicitly `inStock: true`, a missing/invalid
 * branch snapshot, or a delivery without its server courier quote.
 *
 * NOTE for callers building lines from a POS/cart: `items` still pass the
 * shared request-shape guard (a finite `price` 0–100000 and an integer
 * quantity 1–99), but the line's `price` VALUE is never charged — the
 * snapshot's catalogue price is authoritative. Set it to the snapshot price
 * (or any valid number) so the shape guard accepts the line.
 */
export function computeSnapshotPricing(
  input: SnapshotPricingInput
): SnapshotPricingResult {
  assertPriceableItems(input.items);

  if (
    input.orderType !== "delivery" &&
    input.orderType !== "takeaway" &&
    input.orderType !== "dinein"
  ) {
    throw pricingInputError(
      422,
      "ORDER_TYPE_UNSUPPORTED",
      "Unknown order type — cannot price this order."
    );
  }

  // 1. Authoritative line prices come ONLY from the supplied snapshot.
  let foodSubtotal = 0;
  const lineSnapshots: PricingLineSnapshot[] = [];
  for (const item of input.items) {
    const itemKey = String(item.productId || item.id || "");
    const itemName = String((item as any)?.name || "An item");
    const product = input.products.get(itemKey);

    // An unverifiable price is a refusal, never the client's number.
    if (!product) {
      throw pricingInputError(
        409,
        "ITEM_PRICE_UNVERIFIED",
        `${itemName} could not be verified against the menu — please refresh your cart and try again.`
      );
    }
    // Money-time ELIGIBILITY: only an explicit boolean true is sellable, so a
    // doc that predates the availability field cannot be sold on an assumption.
    // POS tombstones (delistedFromPos / ghostRetired / deleted) refuse sale even
    // when menuSyncWebhook left a stale `inStock: true` behind.
    if (
      product.inStock !== true ||
      product.delistedFromPos === true ||
      product.ghostRetired === true ||
      product.deleted === true
    ) {
      throw pricingInputError(
        409,
        "ITEM_UNAVAILABLE",
        `${itemName} is no longer available — please review your cart.`
      );
    }
    const catalogPrice = Number(product.price);
    if (!Number.isFinite(catalogPrice) || catalogPrice < 0) {
      throw pricingInputError(
        409,
        "ITEM_PRICE_UNVERIFIED",
        `${itemName} could not be verified against the menu — please refresh your cart and try again.`
      );
    }

    // PAY-16: option deltas come from the product's own catalogue data too.
    const { unitPrice, optionPrices } = resolveCatalogLinePrice(
      item,
      catalogPrice,
      product.customizations
    );
    const qty = Math.max(1, Math.floor(Number(item.quantity) || 1));
    foodSubtotal += unitPrice * qty;
    lineSnapshots.push({
      productId: itemKey,
      basePrice: round2(catalogPrice),
      unitPrice,
      optionPrices,
      quantity: qty,
    });
  }
  // Paise-exact subtotal BEFORE coupon/loyalty/free-delivery read it: unit
  // prices are rounded, but `unit * qty` sums still drift in binary float.
  foodSubtotal = round2(foodSubtotal);

  // 2. Branch config is mandatory: a walk-in total is never priced off defaults.
  const config = input.branchConfig;
  if (!config || typeof config !== "object") {
    throw pricingInputError(
      422,
      "BRANCH_CONFIG_REQUIRED",
      "Walk-in pricing requires a branch pricing snapshot."
    );
  }
  const configPackagingFee = Number((config as any).packagingFee);
  const rawBranchFee = (config as any).branchPackagingFee;
  const branchFeeInvalid =
    rawBranchFee !== undefined &&
    (!Number.isFinite(Number(rawBranchFee)) || Number(rawBranchFee) < 0);
  if (
    !Number.isFinite(configPackagingFee) ||
    configPackagingFee < 0 ||
    branchFeeInvalid
  ) {
    throw pricingInputError(
      422,
      "BRANCH_CONFIG_INVALID",
      "Branch pricing snapshot is invalid — cannot price this order."
    );
  }

  // 3. Packaging: an R7 locked fee wins; otherwise the ONE P2 rule, purely.
  let packagingFee: number;
  let packagingUsedFallback = false;
  if (input.packagingFeeOverride !== undefined) {
    const locked = Number(input.packagingFeeOverride);
    if (!Number.isFinite(locked) || locked < 0) {
      throw pricingInputError(
        422,
        "PACKAGING_FEE_INVALID",
        "Stored packaging fee is invalid — cannot reprice this order."
      );
    }
    packagingFee = round2(locked);
  } else {
    const decision = resolvePackagingFeeSnapshot({
      packaging: config.packaging ?? null,
      branchFee: (config as any).branchPackagingFee,
      orderType: input.orderType,
      branchId: input.branchId,
    });
    // Round once to 2 decimals before paise conversion: fallback branch fees
    // (e.g. 10.006) must not be stored unrounded on receipts while paise uses
    // 1001 — packagingFee, packagingFeePaise and GST must share one number.
    packagingFee = round2(decision.fee);
    packagingUsedFallback = decision.usedFallback;
  }

  // 4. Discount from the supplied coupon document (already read by the caller),
  // decided by the ONE coupon authority.
  const discount = computeCouponDiscount(
    input.coupon ?? null,
    foodSubtotal,
    String(input.branchId ?? ""),
    input.nowMs ?? Date.now(),
    input.couponUsage,
    input.customerId ?? null
  );

  // 6. Loyalty points deduction (1 pt = Rs.1, strictly capped at 20% of the
  // subtotal). The coin switch is checked HERE too (D31-D33): the snapshot seam
  // is reachable without the HTTP checkout gate, so a direct caller must not be
  // able to buy an unfunded discount while redemption is off. Production keeps
  // `GRILL_COINS_REDEMPTION_ENABLED` unset, so this refuses; the route's
  // `resolveRedeemableCoins` refusal still runs first on the public path.
  const foodSubtotalPaise = Math.round(foodSubtotal * 100);
  let loyaltyDiscount = 0;
  if (input.loyaltyPointsToRedeem && input.loyaltyPointsToRedeem > 0) {
    if (runtimeConfig.loyalty?.redemptionEnabled !== true) {
      throw pricingInputError(
        409,
        "COIN_REDEMPTION_DISABLED",
        "Grill-Coins redemption is not available at the moment — please complete checkout without redeeming points."
      );
    }
    // PAISE-exact cap: 20% of the pre-GST subtotal. The old rupee-rounded cap
    // (`Math.round(foodSubtotal * 0.2)`) could grant up to 50 paise more than
    // 20% on a fractional subtotal (e.g. Rs.99 -> Rs.20 instead of Rs.19.80).
    const requestedPaise = Math.max(0, Math.round(Number(input.loyaltyPointsToRedeem) * 100));
    const capPaise = Math.round(foodSubtotalPaise * 0.2);
    const discountPaise = Math.round(discount * 100);
    const availablePaise = Math.max(0, foodSubtotalPaise - discountPaise);
    // WHOLE-COIN rule: coins are integer currency, so a paise-exact cap such as
    // 20% of Rs.99 (Rs.19.80) may only fund 19 whole coins. Granting the full
    // Rs.19.80 left 80 paise unfunded by the ledger (the coin side floors to 19);
    // rounding the discount DOWN to whole coins keeps the 20% cap AND makes
    // every paise of the discount backed by a coin the customer actually holds.
    const coinValuePaise = Math.max(1, Math.round(GRILL_COIN_VALUE_RUPEES * 100));
    const cappedPaise = Math.max(0, Math.min(requestedPaise, capPaise, availablePaise));
    loyaltyDiscount = (Math.floor(cappedPaise / coinValuePaise) * coinValuePaise) / 100;
  }

  // 7. Exclusive GST (owner decision 2026-12-16): catalog prices are pre-GST,
  // so `netFood` below is ALREADY the tax base. 5% GST is added on it at
  // checkout, and 5% is added on the packaging fee too. Delivery stays untaxed.
  const netFood = round2(Math.max(0, foodSubtotal - discount - loyaltyDiscount));
  const netFoodPaise = Math.round(netFood * 100);

  // 8. Delivery fee: the persisted courier quote is the ONLY source. Above the
  //    free-delivery threshold (still measured on the pre-discount menu
  //    subtotal — now pre-GST, same Rs.300 rule) the customer pays 0 and the
  //    brand absorbs the quote; the quote is still required and recorded as
  //    the brand's cost.
  let deliveryFee = 0;
  let courierCostPaise = 0;
  let freeDeliveryApplied = false;
  const freeDeliveryThresholdPaise =
    typeof input.freeDeliveryThresholdPaise === "number" &&
    Number.isFinite(input.freeDeliveryThresholdPaise) &&
    input.freeDeliveryThresholdPaise > 0
      ? Math.round(input.freeDeliveryThresholdPaise)
      : FREE_DELIVERY_THRESHOLD_PAISE;
  if (input.orderType === "delivery") {
    const quoted = Number(input.serverDeliveryFee);
    if (
      input.serverDeliveryFee === undefined ||
      !Number.isFinite(quoted) ||
      quoted < 0
    ) {
      throw pricingInputError(
        422,
        "DELIVERY_FEE_REQUIRED",
        "Delivery pricing requires a server courier quote - re-quote the delivery fee and retry checkout."
      );
    }
    courierCostPaise = Math.round(quoted * 100);
    freeDeliveryApplied = foodSubtotalPaise >= freeDeliveryThresholdPaise;
    deliveryFee = freeDeliveryApplied ? 0 : round2(quoted);
  }
  // 9. GST added at checkout, in paise-exact integers: 5% on the pre-GST net
  // food and 5% on the packaging fee. Each leg rounds once, in paise, so the
  // total is exactly the sum of its legs.
  const packagingFeePaise = Math.round(packagingFee * 100);
  const foodGstPaise = Math.round(netFoodPaise * GST_RATE);
  const packagingGstPaise = Math.round(packagingFeePaise * GST_RATE);
  const gstPaise = foodGstPaise + packagingGstPaise;
  const gst = gstPaise / 100;
  // Split in paise so CGST + SGST always equals GST exactly.
  const cgstPaise = Math.round(gstPaise / 2);
  const sgstPaise = gstPaise - cgstPaise;

  // 10. Grand Total: pre-GST net food + its GST + packaging + its GST +
  // delivery (untaxed), summed in paise — no whole-rupee rounding.
  const deliveryFeePaise = Math.round(deliveryFee * 100);
  const grandPaise =
    netFoodPaise +
    foodGstPaise +
    packagingFeePaise +
    packagingGstPaise +
    deliveryFeePaise;
  const grandTotal = grandPaise / 100;

  // 11. Brand commission (owner decision 2026-11-30, base now direct): 5% of
  // the pre-GST net food (which `netFoodPaise` already is) plus 18% GST on
  // the commission — no /1.05 extraction any more. The branch gets the rest
  // after the customer-paid courier fee and the commission. Free delivery is
  // a brand cost, not a branch cost.
  const commission = brandCommissionForPreGstNetFood(netFoodPaise);
  const courierFeePaise = Math.round(deliveryFee * 100);
  const deliverySubsidyPaise = freeDeliveryApplied ? courierCostPaise : 0;
  const branchTransferPaise = Math.max(
    0,
    grandPaise - courierFeePaise - commission.totalPaise
  );

  return {
    taxModel: "exclusive",
    taxInclusive: false,
    foodSubtotal,
    packagingFee,
    deliveryFee,
    gst,
    foodGst: foodGstPaise / 100,
    packagingGst: packagingGstPaise / 100,
    cgst: cgstPaise / 100,
    sgst: sgstPaise / 100,
    lineSnapshots,
    discount,
    loyaltyDiscount,
    grandTotal,
    pricingDegraded: false,
    freeDeliveryApplied,
    freeDeliveryThresholdPaise,
    split: {
      courierFeePaise,
      courierCostPaise,
      deliverySubsidyPaise,
      brandCommissionPaise: commission.commissionPaise,
      brandCommissionGstPaise: commission.gstPaise,
      branchTransferPaise,
      totalAmountPaise: grandPaise,
    },
    packagingUsedFallback,
  };
}

/**
 * Authoritative Server-Side Pricing Engine (Check 15 & Check 57)
 * Validates product prices against Firestore catalog, adds 5% GST at checkout
 * on net food and packaging (catalog prices are pre-GST; delivery untaxed),
 * packaging, delivery, coupon rules, loyalty caps (max 20%), and the 5% + GST
 * brand commission split.
 *
 * The reads happen here; every rupee of the bill is computed by the pure
 * `computeSnapshotPricing` seam, so the live path and the walk-in transaction
 * share one formula.
 */
export async function calculateOrderPricing(
  input: CalculateOrderPricingInput
): Promise<PricingBreakdown> {
  // Fail fast on malformed input before any catalog read.
  assertPriceableItems(input.items);

  // 1. Authoritative Item Price Resolution — ONE batched catalog read
  // (db.getAll) instead of N sequential gets; degrades to sequential on
  // Firestore shims without getAll. A read failure never degrades to a client
  // price: a per-line read failure refuses the basket with a retryable 503,
  // and a missing (or unpriced) catalog doc is refused 409
  // ITEM_PRICE_UNVERIFIED by the snapshot seam below.
  const catalogPrices = new Map<string, number>();
  // Availability is captured from the SAME snapshot as the price. Until now the
  // cart was the ONLY availability gate and it is client-side: a line added
  // before an 86, or from a stale menu, was still priced and charged. Reading
  // it here costs no extra query and refuses to trust client cart state.
  // Captured under the canonical triplet AND (`effectiveStockValue`), so a
  // staff 86 recorded in `isAvailable`/`available` alone also refuses.
  const catalogAvailability = new Map<string, unknown>();
  // POS tombstones ride alongside availability from the SAME product snapshot,
  // so `calculateOrderPricing` cannot sell a delisted item with stale inStock:true.
  const catalogTombstones = new Map<
    string,
    { delistedFromPos: boolean; ghostRetired: boolean; deleted: boolean }
  >();
  const tombstonesOf = (data: any) => ({
    delistedFromPos: data?.delistedFromPos === true,
    ghostRetired: data?.ghostRetired === true,
    deleted: data?.deleted === true,
  });
  // PAY-16: the product document's OWN option data (the `customizations`
  // groups the customer app reads), so a selection's price comes from the
  // catalog instead of the cart's priceDelta.
  const catalogCustomizations = new Map<string, any[] | undefined>();
  // Per-line read failures (sequential path only). A transient read error is
  // an OUTAGE for that line, not a price: the catalog is the only
  // authoritative source, so the basket is refused with the same retryable
  // 503 a catalog-layer failure returns (below). A doc that genuinely does
  // not exist is a different outcome (409 ITEM_PRICE_UNVERIFIED).
  const catalogReadErrors = new Set<string>();
  // True when a pricing INPUT fell back to a default (no branchId → default
  // packaging). Lines are never priced from client input any more.
  let pricingDegraded = false;
  const wantedIds = [...new Set(input.items.map((i) => i.productId || i.id).filter(Boolean))];
  // True only when reads themselves threw (outage) — distinct from docs that
  // merely lack a price field (data shape: the snapshot seam refuses that line
  // as ITEM_PRICE_UNVERIFIED, never a client price).
  let catalogReadFailed = false;
  if (wantedIds.length > 0 && db && typeof db.collection === "function") {
    try {
      if (typeof (db as any).getAll === "function") {
        try {
          const refs = wantedIds.map((id) => db.collection("products").doc(id as string));
          const snaps = await (db as any).getAll(...refs);
          for (const snap of snaps) {
            const data = snap.data();
            if (snap.exists && typeof data?.price === "number") {
              catalogPrices.set(snap.id, data.price);
              catalogAvailability.set(snap.id, effectiveStockValue(data));
              catalogTombstones.set(snap.id, tombstonesOf(data));
              catalogCustomizations.set(snap.id, data?.customizations);
            }
          }
        } catch {
          // If getAll throws (e.g. single doc error or unsupported batch), degrade to sequential gets
          for (const id of wantedIds) {
            try {
              const snap = await db.collection("products").doc(id as string).get();
              const data = snap.data();
              if (snap.exists && typeof data?.price === "number") {
                catalogPrices.set(id as string, data.price);
                catalogAvailability.set(id as string, effectiveStockValue(data));
                catalogTombstones.set(id as string, tombstonesOf(data));
                catalogCustomizations.set(id as string, data?.customizations);
              }
            } catch {
              catalogReadFailed = true;
              catalogReadErrors.add(id as string);
            }
          }
        }
      } else {
        for (const id of wantedIds) {
          try {
            const snap = await db.collection("products").doc(id as string).get();
            const data = snap.data();
            if (snap.exists && typeof data?.price === "number") {
              catalogPrices.set(id as string, data.price);
              catalogAvailability.set(id as string, effectiveStockValue(data));
              catalogTombstones.set(id as string, tombstonesOf(data));
              catalogCustomizations.set(id as string, data?.customizations);
            }
          } catch {
            catalogReadFailed = true;
            catalogReadErrors.add(id as string);
            // Recorded as an outage for this line; the basket is refused below
            // (retryable 503) — the client's price is never charged.
          }
        }
      }
    } catch (err) {
      catalogReadFailed = true;
      // A failure outside the per-document reads means the catalog layer
      // itself is unavailable. Do NOT mark every wanted id as a transient
      // per-line failure: that would let a genuinely missing product fall back
      // to a client price. Fail closed with a retryable 503 instead.
      const { captureErrorSnapshot } = await import("../../core/errors").catch(() => ({
        captureErrorSnapshot: async () => {},
      }));
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Catalog price resolution failed (${wantedIds.length} items)`,
        branchId: input.branchId,
      }).catch(() => undefined);
      void err;
      const outage: any = new Error("Menu pricing is temporarily unavailable — please retry checkout.");
      outage.statusCode = 503;
      throw outage;
    }
  }

  // Fail CLOSED on total catalog outage: pricing the whole order off
  // untrusted client input turns any Firestore blip into arbitrary charges.
  // Partial read failures are refused per line below.
  if (wantedIds.length > 0 && catalogPrices.size === 0 && catalogReadFailed) {
    const err: any = new Error("Menu pricing is temporarily unavailable — please retry checkout.");
    err.statusCode = 503;
    throw err;
  }

  // A per-line catalog read that THREW is an outage for the basket, not a
  // price: refuse it with the same retryable 503 the catalog layer returns.
  // Charging `item.price` here would let a Firestore blip turn the
  // client-supplied amount into the authoritative charge. A genuinely missing
  // doc is a different outcome — the snapshot seam refuses it 409
  // ITEM_PRICE_UNVERIFIED.
  for (const item of input.items) {
    const itemKey = item.productId || item.id;
    if (catalogReadErrors.has(itemKey)) {
      const { captureErrorSnapshot } = await import("../../core/errors").catch(() => ({
        captureErrorSnapshot: async () => {},
      }));
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Catalog price read failed for ${itemKey} — refused basket (retryable outage)`,
        branchId: input.branchId,
      }).catch(() => undefined);
      const outage: any = new Error(
        "Menu pricing is temporarily unavailable — please retry checkout."
      );
      outage.statusCode = 503;
      throw outage;
    }
  }

  // The exact documents just read, handed to the pure seam. From here every
  // rupee of the bill is computed by `computeSnapshotPricing`, so this path and
  // the walk-in transaction cannot drift apart.
  const snapshotProducts = new Map<string, SnapshotProduct>();
  for (const [id, price] of catalogPrices) {
    snapshotProducts.set(id, {
      price,
      inStock: catalogAvailability.get(id),
      ...catalogTombstones.get(id),
      customizations: catalogCustomizations.get(id),
    });
  }

  // 2+3. Branch config and coupon are INDEPENDENT reads — fire them together
  // instead of two serial round trips on the hot checkout path. Branch config
  // is the SOLE source of packaging/royalty, shared with POST /checkout/fees
  // through resolveBranchPricingConfig; client-supplied fees are untrusted.
  // Coupons collection is the SOLE discount authority (no hardcoded fallback).
  const branchState: { config: BranchPricingConfig | null } = { config: null };
  let couponDoc: any = null;
  // Usage counters (committed + live reservations). Read alongside the coupon so
  // an exhausted cap or a used-up per-customer limit is reported at pricing time
  // instead of only at reservation. A read failure keeps the old fail-closed
  // contract: with a code supplied, we must be able to verify it.
  let couponUsage: { totalUsed?: number; customerUsed?: number } | undefined;

  const couponCode = input.couponCode?.trim().toUpperCase();
  const branchRead: Promise<void> = resolveBranchPricingConfig(input.branchId, {
    // Live read: `POST /checkout/fees` reads the branch document for the quote,
    // so the charge must see the same packaging fee — never a <=60s stale cache.
    fresh: true,
  }).then(
    (cfg) => {
      branchState.config = cfg;
    }
  );
  const couponRead: Promise<void> =
    couponCode && db && typeof db.collection === "function"
      ? (async () => {
          try {
            const couponSnap = await db.collection("coupons").doc(couponCode).get();
            if (couponSnap.exists) couponDoc = couponSnap.data();
            couponUsage = await readCouponUsage(
              couponCode,
              normalizeCouponCustomer(input.customerId)
            );
          } catch (err: any) {
            // Fail-closed: coupon read failure must not silently charge full price.
            // If coupon was provided, we must verify it; failure = 503.
            const { captureErrorSnapshot } = await import("../../core/errors");
            await captureErrorSnapshot({
              source: "payments",
              severity: "high",
              message: `coupon read failed for ${couponCode} — cannot verify discount`,
              errorStack: err?.stack,
            });
            const err2: any = new Error("Coupon verification unavailable — please retry checkout");
            err2.statusCode = 503;
            throw err2;
          }
        })()
      : Promise.resolve();
  await Promise.all([branchRead, couponRead]);

  // No branch to read means the default packaging fee stands. That IS a
  // fallback, so it must be visible rather than silent — the flag loses its
  // old meaning (client-priced lines) now that those are refused outright.
  if (!input.branchId) {
    pricingDegraded = true;
  }

  // The delivery fee is validated inside the seam: a delivery without its
  // persisted courier quote is refused 422 DELIVERY_FEE_REQUIRED (R5/R6), with
  // no ₹35 default, no zero and no client value.

  // R7: a server-written packaging snapshot wins over live branch config, so
  // repricing an agreed total cannot be moved by a later config edit. Outside
  // that, P2's single documented rule (ORDER + blank type) decides, through
  // the SAME helper the fees endpoint uses.
  if (input.serverPackagingFee !== undefined) {
    const locked = Number(input.serverPackagingFee);
    if (!Number.isFinite(locked) || locked < 0) {
      const err: any = new Error("Stored packaging fee is invalid — cannot reprice this order.");
      err.statusCode = 422;
      err.code = "PACKAGING_FEE_INVALID";
      throw err;
    }
  } else if (input.orderType !== "dinein") {
    await computePackagingFee({
      packaging: branchState.config?.packaging ?? null,
      branchFee: branchState.config?.branchPackagingFee,
      orderType: input.orderType,
      branchId: input.branchId,
    });
  }

  // 3–9. Every rupee of the bill is computed by the pure seam from the exact
  // documents read above. Only a genuinely locked fee is passed as an override;
  // the live resolution above preserves warning behaviour for branch fees.
  const snapshot = computeSnapshotPricing({
    items: input.items,
    orderType: input.orderType,
    products: snapshotProducts,
    branchConfig: branchState.config,
    branchId: input.branchId,
    coupon: couponDoc,
    couponUsage,
    customerId: input.customerId ?? null,
    loyaltyPointsToRedeem: input.loyaltyPointsToRedeem,
    packagingFeeOverride: input.serverPackagingFee,
    serverDeliveryFee: input.serverDeliveryFee,
    freeDeliveryThresholdPaise: input.freeDeliveryThresholdPaise,
  });

  // `packagingUsedFallback` is the seam's post-commit signal for callers that
  // cannot write. The live engine already warned above, so it is not exposed on
  // the public `PricingBreakdown`.
  const { packagingUsedFallback: _unusedFallback, ...breakdown } = snapshot;
  void _unusedFallback;

  return { ...breakdown, pricingDegraded };
}

export interface RepriceVerification {
  expectedGrandTotal: number;
  expectedPaise: number;
  storedPaise: number | null;
  matches: boolean;
  pricingDegraded: boolean;
  /**
   * The tax model the STORED order was sold under: `"exclusive"` when its
   * pricing snapshot carries the stamp, `"legacy"` for pre-stamp
   * GST-inclusive orders (recomputed below under the legacy formula).
   */
  taxModel: "exclusive" | "legacy";
}

/**
 * Server-repricing truth for payment verification (B2-S1).
 *
 * Recomputes the order total from the stored cart (items + branch + coupon +
 * loyalty) through the SAME authoritative engine and compares it — in exact
 * paise — against the stored grandTotal. A mismatch means the stored price
 * drifted from catalog truth between pricing and payment (tamper, stale
 * coupon, catalog edit) and must be resolved before money moves.
 *
 * R7 (owner decision 2026-10-31): the courier fee and packaging are NOT
 * re-quoted here. They are reused from the SERVER-WRITTEN `pricing` snapshot
 * stamped at intent time (`orders.pricing` is in the rules' server-owned key
 * set, so no client can write it; the top-level `deliveryFee`/`packagingFee`
 * fields ARE client-writable and are never read). A verified payment therefore
 * cannot be failed by a courier price move, and no provider is called.
 *
 * Fail-closed on unpriceable input: missing/empty items, missing branch, or
 * an unknown orderType throws 422 UNPRICEABLE instead of coercing a price.
 * A missing stored total yields storedPaise=null, matches=false (nothing to
 * compare against — the caller decides; verifyPayment's gateway-amount check
 * is the binding control there).
 *
 * NOTE: intentionally NOT wired into verifyPayment's confirm path — live
 * signature-bound orders without a stored cart (legacy docs) must keep
 * verifying while the gateway-amount check covers them. Adopters (batch 3+
 * reprice-before-pay routes) should treat matches=false as refuse-to-charge.
 *
 * Tax-model detection (2026-12-16): a stored `pricing.taxModel === "exclusive"`
 * order is repriced under the current exclusive formula and compared directly.
 * A stored order WITHOUT the stamp was sold GST-inclusive; its expected total
 * is reconstructed by removing the two GST legs the current engine adds
 * (food + packaging) from the recomputation, which reproduces the legacy
 * `netFood + packaging + delivery` total exactly while the catalog numerics
 * are unchanged. Residual: if the catalog prices themselves were flipped to
 * pre-GST numerics by the menu lane, a legacy order's recomputation moves with
 * the catalog — the same behaviour any catalog edit already had (the mismatch
 * then correctly refuses the stale total). Fresh payment intents always price
 * exclusively via `calculateOrderPricing`; this legacy path only preserves
 * verification of totals already agreed.
 */
export async function repriceOrderForVerification(
  orderData: any
): Promise<RepriceVerification> {
  const unpriceable = (detail: string): Error => {
    const err: any = new Error(`Cannot reprice order for verification: ${detail}`);
    err.statusCode = 422;
    err.code = "UNPRICEABLE";
    return err;
  };

  const items = (orderData as any)?.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw unpriceable("no priceable items on the order.");
  }
  const branchId = (orderData as any)?.branchId;
  if (typeof branchId !== "string" || branchId.length === 0) {
    throw unpriceable("no resolvable branch on the order.");
  }
  const orderType = (orderData as any)?.orderType;
  if (orderType !== "delivery" && orderType !== "takeaway" && orderType !== "dinein") {
    throw unpriceable("unknown order type on the order.");
  }

  const storedPricing = (orderData as any)?.pricing;
  const storedDeliveryFee = Number(storedPricing?.deliveryFee);
  const storedPackagingFee = Number(storedPricing?.packagingFee);
  // Orders priced before the free-delivery rule have no threshold stamp: keep
  // their agreed total by disabling the waiver during verification. New orders
  // stamp the threshold, so a reprice applies the same rule they were sold on.
  const storedThreshold = Number(storedPricing?.freeDeliveryThresholdPaise);

  const recomputed = await calculateOrderPricing({
    items,
    branchId,
    orderType,
    serverDeliveryFee:
      orderType === "delivery" &&
      storedPricing?.deliveryFee !== undefined &&
      Number.isFinite(storedDeliveryFee) &&
      storedDeliveryFee >= 0
        ? storedDeliveryFee
        : undefined,
    serverPackagingFee:
      storedPricing?.packagingFee !== undefined &&
      Number.isFinite(storedPackagingFee) &&
      storedPackagingFee >= 0
        ? storedPackagingFee
        : undefined,
    couponCode: (orderData as any)?.couponCode,
    // The per-customer limit belongs to the same customer who is paying.
    customerId: (orderData as any)?.customerId ?? (orderData as any)?.userId ?? null,
    loyaltyPointsToRedeem: (orderData as any)?.loyaltyPointsToRedeem,
    freeDeliveryThresholdPaise:
      // Only a POSITIVE stamp is a real sold threshold. A legacy 0/null stamp
      // made `>= 0` pass, the engine then applied its ₹300 default and a
      // legitimately paid-delivery order re-priced as free (a false refusal).
      Number.isFinite(storedThreshold) && storedThreshold > 0
        ? storedThreshold
        : Number.MAX_SAFE_INTEGER,
  });


  const storedGrandTotal = Number((orderData as any)?.pricing?.grandTotal);
  const storedPaise =
    Number.isFinite(storedGrandTotal) && storedGrandTotal >= 0
      ? Math.round(storedGrandTotal * 100)
      : null;

  // Legacy GST-inclusive orders carry no taxModel stamp: strip the two GST
  // legs the exclusive engine just added to reproduce their agreed total.
  const storedTaxModel =
    (orderData as any)?.pricing?.taxModel ??
    (orderData as any)?.totals?.taxModel;
  const taxModel: "exclusive" | "legacy" =
    storedTaxModel === "exclusive" ? "exclusive" : "legacy";
  let expectedPaise = Math.round(recomputed.grandTotal * 100);
  if (taxModel === "legacy") {
    const addedGstPaise =
      Math.round((recomputed.foodGst ?? 0) * 100) +
      Math.round((recomputed.packagingGst ?? 0) * 100);
    expectedPaise = Math.max(0, expectedPaise - addedGstPaise);
  }

  return {
    expectedGrandTotal: expectedPaise / 100,
    expectedPaise,
    storedPaise,
    matches: storedPaise !== null && storedPaise === expectedPaise,
    pricingDegraded: recomputed.pricingDegraded,
    taxModel,
  };
}
