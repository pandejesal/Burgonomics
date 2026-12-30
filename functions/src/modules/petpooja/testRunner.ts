import { config, isDeclaredProduction } from "../../config/env";
import { getPetpoojaConfig, assertPetpoojaEnabled } from "./client";
import { db } from "../../core/firebase";
import { assertBranchAccess } from "../../core/middleware";
import { allocatePetpoojaTax, sumPetpoojaItemTax } from "./taxAmounts";
import {
  petpoojaFinancials,
  petpoojaGstLiability,
  restaurantLiableItemTax,
  resolveFoodGstTaxRows,
} from "./financials";
import { GST_RATE } from "../payments/taxRates";
import { loadBranchSecrets, findBranchIdByPetpoojaStoreId } from "../branches/branchSecrets";
import {
  findStoreIdsByPrivateOutletId,
  resolveStoreOutletIds,
} from "../stores/privateOutletIds";

/**
 * Branch-scope the QA relay. The request's `branchId` is the outlet's
 * Petpooja menu-sharing code (resID), not a Firestore branch id, so it must be
 * resolved through the authoritative stores/{id} mapping before access is
 * checked. An unmapped outlet is refused: relaying a synthetic KOT into an
 * outlet the caller does not own is a cross-branch write.
 */
export function assertPetpoojaRelayAccess(
  caller: any,
  mappedPartnerBranchId: string | null | undefined
): void {
  if (!mappedPartnerBranchId) {
    const err: any = new Error(
      "Forbidden: this Petpooja outlet is not linked to a branch — cannot authorize the relay"
    );
    err.statusCode = 403;
    throw err;
  }
  try {
    assertBranchAccess(caller, mappedPartnerBranchId);
  } catch (err: any) {
    err.statusCode = 403;
    throw err;
  }
}

/**
 * MT-01 — Petpooja Sandbox 5-Scenario Relay (POST /petpooja/testRunner).
 *
 * Exercises the five POS integration paths against the Petpooja sandbox
 * (or the local mock sandbox when MOCK_PETPOOJA_POS="true"):
 *
 *   1. dinein-basic-kot        (alias: items_tax)       — two real items, dine-in table T-01
 *   2. takeaway-with-modifiers (alias: addons)          — real item + two addon lines
 *   3. delivery-gst-fee        (alias: variations)      — delivery, 5% GST + delivery fee
 *   4. cancel-refund-sync      (alias: discounts)       — cancelled order, discount before GST
 *   5. bulk-party-order        (alias: addon_variation) — 12 real lines / high quantity (POS load)
 *
 * Every item id, name and price below comes from the outlet's own menu push
 * (`itemid` 30652–30816) and the tax rows come from the outlet's `taxes[]`
 * (3928 CGST + 3929 SGST). Nothing is copied from the API guide's illustrative
 * examples — doing that was the original defect: the runner sent item id "101"
 * and tax ids "11213"/"20375"/"301"/"302", none of which names anything in
 * this outlet.
 *
 * Cases 2, 3 and 5 use the real 2026-11-01 push: group 17259, add-on
 * 93021, and variation rows 10657618 / 10657617 (variationid 14178).
 *
 * Relay policy (fail-closed, mirrors orderPush.ts): a live POS call happens
 * ONLY when mock mode is off AND credentials are configured AND a branchId is
 * supplied (the branchId doubles as the sandbox resID — no fabricated resID
 * fallback chain). When mock mode is off and any of those is missing the relay
 * THROWS. Mock mode NEVER claims the POS returned an id: it returns
 * `petpoojaOrderId: null` / `petpoojaOrderIdReturned: false` /
 * `simulated: true` (the `pp_test_*` value survives only as `clientOrderID`).
 *
 * The `cancel-refund-sync` scenario is REFUSED (409) before any POST in both
 * modes: it carries status "cancelled" but this runner has no cancel relay —
 * sending it via save_order would create a live COD kitchen ticket instead of
 * cancelling/refunding. Operators must use the real cancel path.
 *
 * Live relay metadata is read from the mapped branch's captured catalog.
 * Synthetic scenario records are not authority for current GST ownership.
 */

export interface PetpoojaTestRunnerParams {
  scenarioId: string;
  branchId?: string;
}

export interface PetpoojaTestRunnerResult {
  success: true;
  scenarioId: string;
  /**
   * The POS-issued order id, or `null` when Petpooja accepted the order but
   * omitted the id from its response — which is what it normally does. `null`
   * does NOT mean the relay failed; read `petpoojaOrderIdReturned`.
   */
  petpoojaOrderId: string | null;
  /** Whether the POS response actually carried an order id. */
  petpoojaOrderIdReturned: boolean;
  /**
   * `true` ONLY for the local mock path — no POS was contacted, so
   * `petpoojaOrderId` is null and `petpoojaOrderIdReturned` is false (the
   * `pp_test_*` client reference is ours, not a POS id). `false` on a live
   * relay. Lets callers distinguish a simulated result from a live
   * accepted-without-id result instead of treating a fabricated id as real.
   */
  simulated?: boolean;
  /**
   * OUR client reference (`pp_test_<scenario>_<ts>`), sent as Order.orderID.
   * The vendor's Order List displays it in the Order No. column and no POS id
   * is reachable through the API, so this echo is the only key a support
   * request can be reconciled against (evidence §16.2/§16.8). Carried even
   * when `petpoojaOrderId` is null — it is our say, independent of the id.
   */
  clientOrderID: string | null;
}

export interface ScenarioModifier {
  id: string;
  name: string;
  price: number;
  /** M4 — the REAL numeric Petpooja add-on GROUP id (integer > 0). A ::0
   *  placeholder exists ONLY for a payload print of a scenario the sendability
   *  gate BLOCKED (never relayed); a sendable scenario always carries the true
   *  integer. */
  groupId: number;
  groupName?: string;
}

/** Optional variant (size/style) on an item line. */
export interface ScenarioVariation {
  id: string;
  name: string;
  /** Variation row id, distinct from both the parent itemid and variationid. */
  itemId?: string;
}

export interface ScenarioItem {
  id: string;
  name: string;
  price: number;
  quantity: number;
  isVeg: boolean;
  /** From the captured item menu row, never inferred from a tax percentage. */
  gstType?: string;
  modifiers?: ScenarioModifier[];
  /** Variant (size/style) carried on this line, when the item has one. */
  variation?: ScenarioVariation;
}

export interface ScenarioPricing {
  /** Mirror of the new order pricing stamp (owner decision 2026-12-16). */
  taxModel: "exclusive";
  taxInclusive: false;
  itemTotal: number;
  discount: number;
  /** Total GST added at checkout: `foodGst + packagingGst`. */
  gst: number;
  /** 5% GST on the discounted net food. */
  foodGst: number;
  /** 5% GST on the packaging fee. */
  packagingGst: number;
  deliveryFee: number;
  packagingFee: number;
  grandTotal: number;
}

export type ScenarioOrderType = "dinein" | "takeaway" | "delivery";

export interface PetpoojaTestScenario {
  id: string;
  aliases: string[];
  description: string;
  orderType: ScenarioOrderType;
  tableNumber?: string;
  items: ScenarioItem[];
  /** GST as a fraction of the discounted item total (0.05 = 5%). */
  gstRate: number;
  deliveryFee: number;
  packagingFee: number;
  /** Flat rupee discount applied to items BEFORE GST. */
  discount: number;
  status: "placed" | "cancelled";
}

export interface PetpoojaTestOrder {
  scenarioId: string;
  orderType: ScenarioOrderType;
  tableNumber?: string;
  status: "placed" | "cancelled";
  items: ScenarioItem[];
  pricing: ScenarioPricing;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The 5 MT-01 sandbox scenarios (canonical ids, legacy aliases attached). */
export const PETPOOJA_TEST_SCENARIOS: ReadonlyArray<PetpoojaTestScenario> = [
  {
    id: "dinein-basic-kot",
    aliases: ["items_tax"],
    description: "Two real outlet items, dine-in table T-01",
    orderType: "dinein",
    tableNumber: "T-01",
    items: [
      // Real ids and prices from the outlet's own menu push (itemid 30791 /
      // 30787). The previous scenario shipped `itm_veg_burger`, an identifier
      // that exists only in this file — no POS could ever match it.
      { id: "30791", name: "Tandoori Dahi Kebab", price: 350, quantity: 1, isVeg: true },
      { id: "30787", name: "French Fries", price: 220, quantity: 1, isVeg: true },
    ],
    gstRate: 0.05,
    deliveryFee: 0,
    packagingFee: 0,
    discount: 0,
    status: "placed",
  },
  {
    id: "takeaway-with-modifiers",
    aliases: ["addons"],
    description: "Real item plus its required Soft Drinks add-on, takeaway",
    orderType: "takeaway",
    items: [
      {
        id: "30674",
        name: "Paneer Achari Tikka [8 Pieces]",
        price: 310,
        quantity: 1,
        isVeg: true,
        modifiers: [
          { id: "93021", name: "Coke", price: 10, groupId: 17259, groupName: "Soft Drinks" },
        ],
      },
    ],
    gstRate: 0.05,
    deliveryFee: 0,
    packagingFee: 20,
    discount: 0,
    status: "placed",
  },
  {
    id: "delivery-gst-fee",
    aliases: ["variations"],
    description: "Real Malai Tikka variation, delivery, 5% GST + delivery fee math",
    orderType: "delivery",
    items: [
      { id: "30673", name: "Paneer Malai Tikka [8 Pieces]", price: 290, quantity: 2, isVeg: true, variation: { id: "14178", itemId: "10657618", name: "Full [8 Pieces]" } },
    ],
    gstRate: 0.05,
    deliveryFee: 49,
    packagingFee: 0,
    discount: 0,
    status: "placed",
  },
  {
    id: "cancel-refund-sync",
    aliases: ["discounts"],
    description: "Cancelled order with a flat discount — cancel + refund relay",
    orderType: "delivery",
    items: [
      { id: "30673", name: "Paneer Malai Tikka [8 Pieces]", price: 290, quantity: 1, isVeg: true },
    ],
    gstRate: 0.05,
    deliveryFee: 0,
    packagingFee: 0,
    discount: 50,
    status: "cancelled",
  },
  {
    id: "bulk-party-order",
    aliases: ["addon_variation"],
    description: "Real Tandoori Paneer variation with its required Soft Drinks add-on",
    orderType: "takeaway",
    items: [
      { id: "30672", name: "Tandoori Paneer Tikka [8 Pieces]", price: 270, quantity: 1, isVeg: true,
        variation: { id: "14178", itemId: "10657617", name: "Full [8 Pieces]" },
        modifiers: [{ id: "93021", name: "Coke", price: 10, groupId: 17259, groupName: "Soft Drinks" }] },
    ],
    gstRate: 0.05,
    deliveryFee: 0,
    packagingFee: 40,
    discount: 0,
    status: "placed",
  },
];

/**
 * Case-insensitive, whitespace-tolerant match on canonical id or legacy
 * alias. Returns null for unknown ids — callers decide whether that throws.
 */
export function resolvePetpoojaTestScenario(
  scenarioId: string
): PetpoojaTestScenario | null {
  const key = scenarioId.trim().toLowerCase();
  return (
    PETPOOJA_TEST_SCENARIOS.find(
      (s) => s.id === key || s.aliases.includes(key)
    ) || null
  );
}

function itemLineTotal(item: ScenarioItem): number {
  const modifierTotal = (item.modifiers || []).reduce(
    (sum, mod) => sum + mod.price,
    0
  );
  return (item.price + modifierTotal) * item.quantity;
}

function computePricing(scenario: PetpoojaTestScenario): ScenarioPricing {
  const itemTotal = round2(
    scenario.items.reduce((sum, item) => sum + itemLineTotal(item), 0)
  );
  // Discount applies to items only; GST is charged on the discounted base.
  const discount = round2(Math.min(scenario.discount, itemTotal));
  const netFood = round2(itemTotal - discount);
  // Exclusive model: food GST is added on top; packaging carries 5% GST too
  // (owner decision 2026-12-16, delivery stays untaxed).
  const foodGst = round2(netFood * scenario.gstRate);
  const packagingGst = round2(scenario.packagingFee * GST_RATE);
  const gst = round2(foodGst + packagingGst);
  const grandTotal = round2(
    netFood + foodGst + scenario.packagingFee + packagingGst + scenario.deliveryFee
  );
  return {
    taxModel: "exclusive",
    taxInclusive: false,
    itemTotal,
    discount,
    gst,
    foodGst,
    packagingGst,
    deliveryFee: scenario.deliveryFee,
    packagingFee: scenario.packagingFee,
    grandTotal,
  };
}

/** Food-GST share of a scenario pricing object (legacy hand-built fixtures fall back to `gst`). */
function scenarioFoodGst(pricing: ScenarioPricing): number {
  const raw = (pricing as any)?.foodGst;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : Number(pricing?.gst) || 0;
}

/** Packaging-GST share of a scenario pricing object (absent on old fixtures => 0). */
function scenarioPackagingGst(pricing: ScenarioPricing): number {
  const raw = (pricing as any)?.packagingGst;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

/** Builds the synthetic sandbox order for a scenario (canonical id or alias). */
export function buildPetpoojaTestOrder(scenarioId: string): PetpoojaTestOrder {
  const scenario = resolvePetpoojaTestScenario(scenarioId);
  if (!scenario) {
    throw new Error(
      `Unknown Petpooja test scenario "${scenarioId}". Valid ids: ` +
        PETPOOJA_TEST_SCENARIOS.map((s) => s.id).join(", ")
    );
  }
  return {
    scenarioId: scenario.id,
    orderType: scenario.orderType,
    ...(scenario.tableNumber ? { tableNumber: scenario.tableNumber } : {}),
    status: scenario.status,
    items: scenario.items,
    pricing: computePricing(scenario),
  };
}

/** Petpooja order_type codes (official V2.1.0 save_order contract). */
function petpoojaOrderType(orderType: ScenarioOrderType): string {
  if (orderType === "delivery") return "H"; // Home delivery
  if (orderType === "takeaway") return "P"; // Parcel / takeaway
  return "D"; // Dine-in
}

const money = (n: number): string => n.toFixed(2);

/**
 * "yyyy-mm-dd H:i:s" — the exact `created_on` / preorder format Petpooja wants,
 * rendered in IST.
 *
 * These are Indian wall-clock fields. The runtime's local zone is UTC, so the
 * previous `getHours()` version wrote a UTC time into an IST column and shifted
 * every relayed order by 5h30m — a late-evening order landed on the POS dated
 * the previous day.
 */
function petpoojaTimestamp(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const g = (t: string) => parts.find((x) => x.type === t)?.value ?? "00";
  return (
    `${g("year")}-${g("month")}-${g("day")} ` +
    `${g("hour")}:${g("minute")}:${g("second")}`
  );
}

/**
 * H2 (testRunner form) — the sandbox relay's tax rows come from the
 * MAPPED BRANCH's captured catalogue (`branches.petpoojaTaxes`, provenance-
 * written by menuSyncWebhook), never from a universal default: the hardcoded
 * 3928/3929 pair used before silently invented configuration for an arbitrary
 * outlet. A subset of the captured rows must represent the scenario's GST
 * rate; otherwise the relay blocks (BLOCKED_CONFIGURATION).
 *
 * The subset search itself is SHARED with the production KOT builder
 * (`resolveFoodGstTaxRows` in `financials.ts`) so a mixed-rate outlet catalogue
 * (e.g. CGST 2.5 + SGST 2.5 + an 18% packing row) is read identically on both
 * paths; this wrapper only re-shapes the rows to the string-rate form the
 * vendor payload wants.
 */
export interface OutletTaxRow {
  id: string;
  name: string;
  rate: string;
}

/** Pure subset search: which captured rows sum to the scenario's GST rate. */
export function resolveSandboxTaxRows(
  catalogue: unknown,
  gstRatePct: number
): { rows: OutletTaxRow[]; gap: string | null } {
  const { rows, gap } = resolveFoodGstTaxRows(catalogue, gstRatePct);
  return {
    rows: rows.map((row) => ({
      id: row.id,
      name: row.name,
      rate: String(row.rate),
    })),
    gap,
  };
}

/**
 * Builds the save_order body the vendor's corrected sample expects.
 *
 * LOCKED 2026-10-26 to the sample Petpooja sent after rejecting the first five
 * sandbox relays as structurally wrong:
 *   - Root: `app_key` / `app_secret` / `access_token` (added by the caller).
 *   - One lower-case `orderinfo` envelope containing ONLY:
 *       `OrderInfo` (Restaurant / Customer / Order / OrderItem / Tax, each a
 *       `{ details: ... }` wrapper), `udid`, and `device_type`.
 *   - No legacy duplicate members under `orderinfo`, and no `Discount` object.
 *   - `final_price` is a UNIT figure (`price - item_discount`), not the line
 *     total; `Tax[].price` is a numeric percentage string.
 *
 * Earlier notes claimed `orderinfo.OrderInfo` alone was enough and that
 * "unknown keys are ignored". The vendor has now shown the opposite for the
 * five acceptance cases: extra/misplaced members are what it calls structural
 * issues, so nothing outside the sample is emitted.
 *
 * `restID` is a verified branch mapping code and appears only inside
 * `orderinfo.OrderInfo.Restaurant.details` — never a fallback chain, so no
 * spelling can target another restaurant.
 */
export function formatPetpoojaV21Payload(
  order: PetpoojaTestOrder,
  restId: string,
  clientOrderID: string,
  callbackUrl: string,
  at: Date = new Date(),
  // H2 — the MAPPED branch's captured tax catalogue (validated by
  // resolveSandboxTaxRows); no universal default exists.
  taxCatalogue?: unknown
): Record<string, unknown> {
  const foodGst = scenarioFoodGst(order.pricing);
  const packagingGst = scenarioPackagingGst(order.pricing);
  const itemTotal = order.pricing.itemTotal;
  const discount = order.pricing.discount;
  const stamp = petpoojaTimestamp(at);
  const orderTypeCode = petpoojaOrderType(order.orderType);
  const isDelivery = order.orderType === "delivery";

  // Resolve the tax rows from the CAPTURED catalogue: a subset summing to the
  // scenario's actual effective FOOD-GST rate. Packaging GST is never spread
  // across item_tax rows. Unrepresentable → this builder throws (the relay
  // gates BEFORE calling it; pure-format callers see the honest error).
  const gstBase = itemTotal - discount;
  const effectiveRatePct = gstBase > 0 ? round2((foodGst / gstBase) * 100) : 0;
  const taxResolution = resolveSandboxTaxRows(taxCatalogue, effectiveRatePct);
  if (taxResolution.gap || taxResolution.rows.length === 0) {
    throw new Error(
      `BLOCKED_CONFIGURATION: ${taxResolution.gap || "no representable tax rows"}`
    );
  }
  const taxRows = taxResolution.rows;
  const itemGstAmounts = allocatePetpoojaTax(foodGst, order.items.map(itemLineTotal));

  const orderItems = order.items.map((item, itemIndex) => {
    const liability = petpoojaGstLiability(item.gstType);
    const modifierTotal = (item.modifiers || []).reduce(
      (sum, mod) => sum + mod.price,
      0
    );
    // `price` is the all-in UNIT figure (base + add-ons), which is how
    // Petpooja defines it and how this runner's scenario totals are built.
    const unitPrice = item.price + modifierTotal;
    // Allocate the authoritative GST using integer paise, including the odd
    // residual, instead of independently rounding both halves down/up.
    const itemTaxAmounts = allocatePetpoojaTax(itemGstAmounts[itemIndex], taxRows.map((row) => Number(row.rate)));
    // M4 — the real integer add-on GROUP id is REQUIRED on every modifier
    // line and emitted verbatim. Vendor sample types group_id as an integer.
    // This outlet publishes NO addon configuration (`addongroups: []`,
    // `itemallowaddon: "0"`), so its scenarios carry groupId 0 ONLY as a
    // scoreboard placeholder for the never-relayed print; the sendability
    // gate refuses any non-positive group and the relay REFUSES to POST —
    // a fabricated group id is never shipped.
    const addons = (item.modifiers || []).map((mod) => ({
      id: mod.id,
      name: mod.name,
      group_name: mod.groupName || "Addons",
      price: money(mod.price),
      group_id: mod.groupId,
      quantity: "1",
    }));

    return {
      id: item.variation?.itemId || item.id,
      name: item.variation ? `${item.name} (${item.variation.name})` : item.name,
      // The runner adds GST ON TOP of its item prices, so this must be false.
      tax_inclusive: false,
      gst_liability: liability,
      // The item's tax rows come from the CAPTURED catalogue subset (H2).
      item_tax: taxRows.map((t, taxIndex) => ({
        id: t.id,
        name: t.name,
        tax_percentage: t.rate,
        amount: money(itemTaxAmounts[taxIndex]),
      })),
      item_discount: money(0),
      price: money(unitPrice),
      // Vendor sample: final_price = price - item_discount, a UNIT figure.
      // The old line-total form exceeded `price` for qty > 1 and add-ons.
      final_price: money(unitPrice),
      quantity: String(item.quantity),
      description: "",
      variation_name: item.variation?.name || "",
      variation_id: item.variation?.id || "",
      AddonItem: { details: addons },
    };
  });

  // H2 — same captured rows, summing their exact serialized item amounts.
  const taxLines = taxRows.map((t) => ({
    id: t.id,
    title: t.name,
    type: "P",
    // Numeric percentage string, matching the vendor sample ("2.5", not "2.5%").
    price: t.rate,
    tax: money(sumPetpoojaItemTax(orderItems, t.id)),
    restaurant_liable_amt: money(restaurantLiableItemTax(orderItems, t.id)),
  }));
  const financials = petpoojaFinancials({
    items: orderItems, discount, packagingFee: order.pricing.packagingFee,
    deliveryFee: order.pricing.deliveryFee, customerTotal: order.pricing.grandTotal,
    isDelivery, restaurantDelivery: false, paymentType: "COD",
    // The sandbox builder is EXCLUSIVE (tax_inclusive:false, GST added on top):
    // food GST from line item_tax + 5% packaging GST threaded as chargeTax.
    taxIncluded: false,
    chargeTax: packagingGst,
  });
  const packagingFee = order.pricing.packagingFee;
  const packagingGstPercentage =
    packagingFee > 0 && packagingGst > 0
      ? String(round2((packagingGst / packagingFee) * 100))
      : "0";

  // Clearly-synthetic test contacts (test-only, sandbox dry-run fixture):
  // the relay fabricates an order BY DESIGN and must keep the sample's
  // non-empty contact expectations satisfied with values that no production
  // customer could ever be confused with.
  const SANDBOX_CONTACT = {
    resName: "Burgonomics DEMO",
    address: "Sandbox Outlet, Ahmedabad, Gujarat, India",
    contactInformation: "9000000000", // clearly fictional, test-only
    customerName: "Petpooja Sandbox Tester",
    customerEmail: "sandbox.tester@example.com", // RFC 2606 reserved, test-only
    customerPhone: "9000000000",
    customerAddress: "Sandbox Test Address, Ahmedabad",
    customerLat: "23.022500",
    customerLng: "72.571400",
  };

  return {
    // Structure is LOCKED to the vendor's corrected sample (2026-10-26):
    // app credentials at the root, one `orderinfo` envelope, `OrderInfo` plus
    // `udid`/`device_type` as its only members. No legacy duplicate members
    // and no `Discount` object. The earlier "unknown keys are ignored" reading
    // (~§12 of the reference) is dead: extra/misplaced members are exactly
    // what the vendor called structural issues.
    orderinfo: {
      OrderInfo: {
        Restaurant: {
          details: {
            res_name: SANDBOX_CONTACT.resName,
            address: SANDBOX_CONTACT.address,
            contact_information: SANDBOX_CONTACT.contactInformation,
            restID: restId,
          },
        },
        Customer: {
          details: {
            email: SANDBOX_CONTACT.customerEmail,
            name: SANDBOX_CONTACT.customerName,
            address: isDelivery ? SANDBOX_CONTACT.customerAddress : "",
            phone: SANDBOX_CONTACT.customerPhone,
            latitude: isDelivery ? SANDBOX_CONTACT.customerLat : "",
            longitude: isDelivery ? SANDBOX_CONTACT.customerLng : "",
          },
        },
        Order: {
          details: {
            // `orderID` is the CLIENT reference the POS echoes to our
            // order-status callback (resolves `orders/{orderID}`); on the
            // production path that is the Firestore document id, here the
            // MT-01 client order id.
            orderID: clientOrderID,
            preorder_date: stamp.slice(0, 10),
            preorder_time: stamp.slice(11),
            service_charge: money(0),
            sc_tax_amount: money(0),
            delivery_charges: money(order.pricing.deliveryFee),
            // Exclusive model: delivery stays untaxed; packaging carries 5% GST
            // (owner decision 2026-12-16). Legacy hand-built fixtures without
            // packagingGst default it to 0 (old expectations stay intact).
            dc_tax_percentage: "0",
            dc_tax_amount: money(0),
            dc_gst_details: [
              { gst_liable: "restaurant", amount: money(0) },
            ],
            packing_charges: money(order.pricing.packagingFee),
            pc_tax_amount: money(packagingGst),
            pc_tax_percentage: packagingGstPercentage,
            pc_gst_details: [
              { gst_liable: "restaurant", amount: money(packagingGst) },
            ],
            order_type: orderTypeCode,
            ondc_bap: "",
            advanced_order: "N",
            urgent_order: false,
            urgent_time: 0,
            payment_type: "COD",
            table_no: order.tableNumber || "",
            no_of_persons: "0",
            discount_total: financials.discountTotal,
            // Food GST (sum of item_tax) + packaging GST, via financials.
            tax_total: financials.taxTotal,
            discount_type: "F",
            total: financials.total,
            description: `MT-01 sandbox relay — ${order.scenarioId}`,
            created_on: stamp,
            // These sandbox cases do not assign a merchant rider.
            enable_delivery: financials.enable_delivery,
            min_prep_time: 0,
            callback_url: callbackUrl,
            collect_cash: financials.collect_cash,
            // Empty on purpose: the delivery OTP is the customer/rider
            // verification secret — never printed on a kitchen ticket.
            otp: "",
          },
        },
        OrderItem: { details: orderItems },
        Tax: { details: taxLines },
      },
      // Vendor sample: siblings of OrderInfo inside the `orderinfo` envelope
      // (they used to sit at the root, where the POS ignores them).
      udid: "",
      device_type: "Web",
    },
  };
}

/**
 * Sendability gates for the QA relay (STRUCTURAL TRUTH, mirroring
 * orderPush.ts's fail-closed builder gates). Returns every provable reason a
 * scenario's payload could NOT structurally register at the POS:
 *   - missing / non-numeric item id
 *   - add-on lines with no numeric Petpooja addon id / group id
 *   - variation lines with no numeric Petpooja variation id
 * A NON-EMPTY result is reported as BLOCKED_CONFIGURATION and the relay NEVER
 * fires the POST — vendor-side configuration is the cure, not a fabricated id.
 */
export function evaluatePetpoojaTestOrderSendability(
  order: PetpoojaTestOrder
): Array<{ field: string; reason: string }> {
  const gaps: Array<{ field: string; reason: string }> = [];
  const isPosNumericId = (v: unknown): boolean => /^\d+$/.test(String(v ?? "").trim());
  for (const item of order.items) {
    const id = String(item.id ?? "").trim();
    if (id === "") {
      gaps.push({
        field: "OrderItem.details[].id",
        reason: `item "${item.name || "(unnamed)"}" carries no Petpooja item id`,
      });
    } else if (!isPosNumericId(id)) {
      gaps.push({
        field: "OrderItem.details[].id",
        reason: `item "${item.name}" id "${id}" is not a verified numeric Petpooja item id`,
      });
    }
    for (const mod of item.modifiers || []) {
      if (!isPosNumericId(mod.id)) {
        gaps.push({
          field: "OrderItem.details[].AddonItem",
          reason: `add-on "${mod.name}" id "${mod.id}" is not a verified numeric Petpooja addon id (the outlet publishes no addon configuration)`,
        });
      }
      // M4 — the add-on GROUP id is mandatory vendor configuration, not an
      // optional nicety: a numeric addon id with no (positive) group blocks.
      if (
        !Number.isInteger(mod.groupId) ||
        (mod.groupId as number) <= 0
      ) {
        gaps.push({
          field: "OrderItem.details[].AddonItem",
          reason: `add-on "${mod.name}" carries no positive Petpooja add-on GROUP id (groupId=${String(
            mod.groupId
          )}) — the outlet publishes no addon group; configuring one at the POS is the cure`,
        });
      }
    }
    if (item.variation && !isPosNumericId(item.variation.id)) {
      gaps.push({
        field: "OrderItem.details[].variation_id",
        reason: `variation "${item.variation.name}" id "${item.variation.id}" is not a verified numeric Petpooja variation id (this outlet defines no variations)`,
      });
    }
  }
  return gaps;
}

interface RelayOutcome {
  ok: boolean;
  petpoojaOrderId?: string;
  /** Raw POS response body (or the transport error) — surfaced, never swallowed. */
  detail?: unknown;
  reason?: string;
}

const MAX_CATALOGUE_CANDIDATES = 30;

interface CatalogueProductCandidate {
  docId: string;
  petpoojaItemId: string;
  data: Record<string, any>;
}

interface AddonChoice {
  candidate: CatalogueProductCandidate;
  basePrice: number;
  modifier: ScenarioModifier;
}

interface VariationChoice {
  candidate: CatalogueProductCandidate;
  unitPrice: number;
  variation: ScenarioVariation;
}

function catalogueNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isPosNumericIdValue(value: unknown): boolean {
  return /^\d+$/.test(String(value ?? "").trim());
}

function candidateItemId(
  docId: string,
  data: Record<string, any>,
  branchId: string
): string {
  const declared = data.petpoojaItemId ?? data.itemId;
  if (declared !== undefined && declared !== null && String(declared).trim() !== "") {
    return String(declared).trim();
  }
  const prefix = `prod_${branchId}_`;
  if (docId.startsWith(prefix)) return docId.slice(prefix.length).trim();
  return "";
}

function cleanCandidateName(
  candidate: CatalogueProductCandidate,
  fallback = ""
): string {
  for (const key of ["name", "title", "itemName", "itemname"]) {
    const value = candidate.data[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return fallback;
}

/** Branch-owned, live on the menu, not 86'd, not retired/delisted/deleted. */
function isSellableBranchCandidate(
  candidate: CatalogueProductCandidate,
  branchId: string
): boolean {
  const data = candidate.data;
  if (typeof data.branchId === "string" && data.branchId !== branchId) return false;
  if (data.delistedFromPos || data.ghostRetired || data.deleted || data.inStock === false) {
    return false;
  }
  return isPosNumericIdValue(candidate.petpoojaItemId);
}

/**
 * Loads a BOUNDED branch catalogue from `products`: direct reads of the preset's
 * preferred doc ids first (so a caller's preferred item is checked on its own
 * exact doc), then a bounded `branchId` equality query for fallback candidates.
 * Throws on read failure (callers convert that to BLOCKED_CONFIGURATION).
 */
async function loadBranchCatalogueCandidates(
  branchId: string,
  preferredIds: string[]
): Promise<CatalogueProductCandidate[]> {
  const productsCol: any = (db as any).collection("products");
  const byDocId = new Map<string, CatalogueProductCandidate>();
  const addDoc = (docId: string, data: any): void => {
    if (!data || typeof data !== "object") return;
    if (typeof data.branchId === "string" && data.branchId !== branchId) return;
    byDocId.set(docId, {
      docId,
      petpoojaItemId: candidateItemId(docId, data, branchId),
      data,
    });
  };

  const directIds = Array.from(
    new Set(preferredIds.map((id) => String(id || "").trim()).filter(Boolean))
  ).slice(0, MAX_CATALOGUE_CANDIDATES);
  if (productsCol && typeof productsCol.doc === "function") {
    for (const itemId of directIds) {
      const docId = `prod_${branchId}_${itemId}`;
      const snap = await productsCol.doc(docId).get();
      if (snap?.exists) {
        addDoc(
          String(snap.id || docId),
          typeof snap.data === "function" ? snap.data() : undefined
        );
      }
    }
  }

  if (
    byDocId.size < MAX_CATALOGUE_CANDIDATES &&
    productsCol &&
    typeof productsCol.where === "function"
  ) {
    let query: any = productsCol.where("branchId", "==", branchId);
    if (query && typeof query.limit === "function") {
      query = query.limit(MAX_CATALOGUE_CANDIDATES);
    }
    if (query && typeof query.get === "function") {
      const snap = await query.get();
      for (const doc of snap?.docs || []) {
        if (byDocId.size >= MAX_CATALOGUE_CANDIDATES) break;
        const docId = String(doc?.id || "");
        if (!docId || byDocId.has(docId)) continue;
        addDoc(
          docId,
          typeof doc.data === "function" ? doc.data() : undefined
        );
      }
    }
  }

  return Array.from(byDocId.values()).slice(0, MAX_CATALOGUE_CANDIDATES);
}

function addonOptionScore(
  group: any,
  option: any,
  preferred: ScenarioModifier[]
): number {
  let score = 1;
  for (const pref of preferred) {
    if (String(option.id).trim() === String(pref.id).trim()) score += 50;
    if (Number(group.posGroupId) === Number(pref.groupId)) score += 20;
    if (
      pref.name &&
      typeof option.name === "string" &&
      option.name.trim().toLowerCase() === pref.name.trim().toLowerCase()
    ) {
      score += 10;
    }
    if (
      pref.groupName &&
      typeof group.name === "string" &&
      group.name.trim().toLowerCase() === pref.groupName.trim().toLowerCase()
    ) {
      score += 5;
    }
  }
  return score;
}

function addonChoiceForCandidate(
  candidate: CatalogueProductCandidate,
  branchId: string,
  preferred: ScenarioModifier[]
): AddonChoice | null {
  if (!isSellableBranchCandidate(candidate, branchId)) return null;
  const basePrice = catalogueNumber(candidate.data.price);
  if (basePrice === null || basePrice <= 0) return null;

  let best: { modifier: ScenarioModifier; score: number } | null = null;
  const groups = Array.isArray(candidate.data.customizations)
    ? candidate.data.customizations
    : [];
  for (const group of groups) {
    if (!group || group.kind !== "addon") continue;
    const groupId = catalogueNumber(group.posGroupId);
    if (groupId === null || !Number.isInteger(groupId) || groupId <= 0) continue;
    if (!Array.isArray(group.options)) continue;
    for (const option of group.options) {
      if (!option || option.isAvailable === false) continue;
      if (!isPosNumericIdValue(option.id)) continue;
      const price = catalogueNumber(option.price);
      if (price === null || price < 0) continue;
      const modifier: ScenarioModifier = {
        id: String(option.id).trim(),
        name: String(option.name || "Add-on"),
        price,
        groupId,
        groupName: String(group.name || "Addons"),
      };
      const score = addonOptionScore(group, option, preferred);
      if (!best || score > best.score) best = { modifier, score };
    }
  }
  return best ? { candidate, basePrice, modifier: best.modifier } : null;
}

function variationChoiceForCandidate(
  candidate: CatalogueProductCandidate,
  branchId: string,
  preferred?: ScenarioVariation
): VariationChoice | null {
  if (!isSellableBranchCandidate(candidate, branchId)) return null;
  const basePrice = catalogueNumber(candidate.data.price);
  let best: { choice: VariationChoice; score: number } | null = null;
  const groups = Array.isArray(candidate.data.customizations)
    ? candidate.data.customizations
    : [];
  for (const group of groups) {
    if (!group || group.kind !== "variation") continue;
    if (!Array.isArray(group.options)) continue;
    for (const option of group.options) {
      if (!option || option.isAvailable === false) continue;
      const posVariationId = String(option.posVariationId ?? "").trim();
      const posItemId = String(option.posItemId ?? option.id ?? "").trim();
      if (!isPosNumericIdValue(posVariationId) || !isPosNumericIdValue(posItemId)) {
        continue;
      }
      const absolute = catalogueNumber(option.absolutePrice);
      const delta = catalogueNumber(option.price) ?? 0;
      const unitPrice =
        absolute !== null && absolute > 0
          ? absolute
          : basePrice !== null
            ? basePrice + delta
            : NaN;
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) continue;
      let score = 1;
      if (preferred) {
        if (posVariationId === String(preferred.id).trim()) score += 50;
        if (posItemId === String(preferred.itemId ?? "").trim()) score += 30;
        if (
          preferred.name &&
          typeof option.name === "string" &&
          option.name.trim().toLowerCase() === preferred.name.trim().toLowerCase()
        ) {
          score += 10;
        }
      }
      const choice: VariationChoice = {
        candidate,
        unitPrice: round2(unitPrice),
        variation: {
          id: posVariationId,
          itemId: posItemId,
          name: String(option.name || ""),
        },
      };
      if (!best || score > best.score) best = { choice, score };
    }
  }
  return best ? best.choice : null;
}

function baseScenarioItemFromChoice(
  source: ScenarioItem,
  candidate: CatalogueProductCandidate,
  basePrice: number
): ScenarioItem {
  return {
    id: candidate.petpoojaItemId,
    name: cleanCandidateName(candidate, source.name),
    price: basePrice,
    quantity: source.quantity,
    isVeg:
      typeof candidate.data.isVeg === "boolean"
        ? candidate.data.isVeg
        : source.isVeg,
  };
}

function blockedCatalogueOutcome(
  field: string,
  reason: string
): RelayOutcome {
  return {
    ok: false,
    reason: "BLOCKED_CONFIGURATION",
    detail: [{ field, reason }],
  };
}

/**
 * LIVE-RELAY ONLY. Binds a preset scenario's lines to THIS outlet's synced
 * `products` (ids, add-on group ids and variation ids from `customizations`).
 * Never lets a preset id survive unless a real, eligible product doc proves it,
 * and never substitutes an addon/variation that the outlet does not publish.
 */
async function rebindOrderToBranchCatalogue(
  order: PetpoojaTestOrder,
  branchId: string
): Promise<{ order?: PetpoojaTestOrder; failure?: RelayOutcome }> {
  let candidates: CatalogueProductCandidate[];
  try {
    candidates = await loadBranchCatalogueCandidates(
      branchId,
      order.items.map((item) => item.id)
    );
  } catch (err: any) {
    return {
      failure: blockedCatalogueOutcome(
        "OrderItem.details[].id",
        `catalogue read failed for branch ${branchId} — refusing to relay unverified item/add-on/variation ids: ${err?.message || err}`
      ),
    };
  }
  if (candidates.length === 0) {
    return {
      failure: blockedCatalogueOutcome(
        "OrderItem.details[].id",
        `branch ${branchId} has zero synced products in products — refusing to relay hardcoded preset item ids`
      ),
    };
  }

  const preset = resolvePetpoojaTestScenario(order.scenarioId);
  const canonical = preset?.id || order.scenarioId;
  const needsAddon =
    canonical === "takeaway-with-modifiers" || canonical === "bulk-party-order";
  const needsVariation =
    canonical === "delivery-gst-fee" || canonical === "bulk-party-order";
  const templateItem: ScenarioItem = order.items[0] || {
    id: "",
    name: "",
    price: 0,
    quantity: 1,
    isVeg: true,
  };
  const preferredModifiers: ScenarioModifier[] = (preset?.items || order.items)
    .flatMap((item) => item.modifiers || []);
  const preferredVariation: ScenarioVariation | undefined = (preset?.items || order.items)
    .find((item) => item.variation)?.variation;

  const addonGap = () =>
    blockedCatalogueOutcome(
      "OrderItem.details[].AddonItem",
      `this outlet's synced menu has no available add-on configuration (no eligible in-stock product in products for branch ${branchId} has an addon group with a positive Petpooja group id and an available numeric addon option)`
    );
  const variationGap = () =>
    blockedCatalogueOutcome(
      "OrderItem.details[].variation_id",
      `this outlet's synced menu has no available variation configuration (no eligible product in products for branch ${branchId} has an available numeric variation id and variation item id)`
    );

  let reboundItems: ScenarioItem[] = [];

  if (needsAddon && needsVariation) {
    // Prefer ONE item that genuinely offers both on this outlet. When the
    // outlet publishes variation and add-on capability on different dishes,
    // compose two truthful lines (one variation line + one add-on line) so the
    // case still exercises both capabilities without inventing either id.
    let combined: ScenarioItem | null = null;
    for (const candidate of candidates) {
      if (!cleanCandidateName(candidate)) continue;
      const variation = variationChoiceForCandidate(candidate, branchId, preferredVariation);
      const addon = addonChoiceForCandidate(candidate, branchId, preferredModifiers);
      if (variation && addon) {
        combined = {
          ...baseScenarioItemFromChoice(templateItem, candidate, variation.unitPrice),
          variation: variation.variation,
          modifiers: [addon.modifier],
        };
        break;
      }
    }
    if (combined) {
      reboundItems = [combined];
    } else {
      const variationLine = candidates
        .map((c) => variationChoiceForCandidate(c, branchId, preferredVariation))
        .find((choice): choice is VariationChoice => !!choice);
      const addonLine = candidates
        .map((c) => addonChoiceForCandidate(c, branchId, preferredModifiers))
        .find((choice): choice is AddonChoice => !!choice);
      if (!addonLine) return { failure: addonGap() };
      if (!variationLine) return { failure: variationGap() };
      const variationSource =
        order.items.find((i) => i.variation) || templateItem;
      const addonSource =
        order.items.find((i) => (i.modifiers || []).length > 0) || templateItem;
      reboundItems = [
        {
          ...baseScenarioItemFromChoice(
            variationSource,
            variationLine.candidate,
            variationLine.unitPrice
          ),
          variation: variationLine.variation,
        },
        {
          ...baseScenarioItemFromChoice(
            addonSource,
            addonLine.candidate,
            addonLine.basePrice
          ),
          modifiers: [addonLine.modifier],
        },
      ];
    }
  } else if (needsAddon) {
    const addonChoice = candidates
      .map((c) => addonChoiceForCandidate(c, branchId, preferredModifiers))
      .find((choice): choice is AddonChoice => !!choice);
    if (!addonChoice) return { failure: addonGap() };
    reboundItems = [
      {
        ...baseScenarioItemFromChoice(
          templateItem,
          addonChoice.candidate,
          addonChoice.basePrice
        ),
        modifiers: [addonChoice.modifier],
      },
    ];
  } else if (needsVariation) {
    const variationChoice = candidates
      .map((c) => variationChoiceForCandidate(c, branchId, preferredVariation))
      .find((choice): choice is VariationChoice => !!choice);
    if (!variationChoice) return { failure: variationGap() };
    reboundItems = [
      {
        ...baseScenarioItemFromChoice(
          templateItem,
          variationChoice.candidate,
          variationChoice.unitPrice
        ),
        variation: variationChoice.variation,
      },
    ];
  } else {
    const usedDocIds = new Set<string>();
    for (const item of order.items) {
      const preferredCandidate = candidates.find(
        (c) => c.petpoojaItemId === String(item.id).trim()
      );
      const preferredBasePrice = preferredCandidate
        ? catalogueNumber(preferredCandidate.data.price)
        : null;
      if (
        preferredCandidate &&
        isSellableBranchCandidate(preferredCandidate, branchId) &&
        preferredBasePrice !== null &&
        preferredBasePrice > 0
      ) {
        usedDocIds.add(preferredCandidate.docId);
        reboundItems.push(
          baseScenarioItemFromChoice(item, preferredCandidate, preferredBasePrice)
        );
        continue;
      }
      const fallback =
        candidates.find(
          (c) =>
            !usedDocIds.has(c.docId) &&
            isSellableBranchCandidate(c, branchId) &&
            cleanCandidateName(c) !== "" &&
            (() => {
              const p = catalogueNumber(c.data.price);
              return p !== null && p > 0;
            })()
        ) || null;
      if (!fallback) {
        return {
          failure: blockedCatalogueOutcome(
            "OrderItem.details[].id",
            `this outlet's synced menu has no eligible available product to bind item "${item.id}" to in branch ${branchId}`
          ),
        };
      }
      const basePrice = catalogueNumber(fallback.data.price)!;
      usedDocIds.add(fallback.docId);
      reboundItems.push(baseScenarioItemFromChoice(item, fallback, basePrice));
    }
  }

  const pricingScenario: PetpoojaTestScenario = preset
    ? { ...preset, items: reboundItems }
    : {
        id: order.scenarioId,
        aliases: [],
        description: "",
        orderType: order.orderType,
        ...(order.tableNumber ? { tableNumber: order.tableNumber } : {}),
        items: reboundItems,
        gstRate: order.pricing.foodGst / Math.max(1, order.pricing.itemTotal - order.pricing.discount),
        deliveryFee: order.pricing.deliveryFee,
        packagingFee: order.pricing.packagingFee,
        discount: order.pricing.discount,
        status: order.status,
      };
  return {
    order: {
      ...order,
      items: reboundItems,
      pricing: computePricing(pricingScenario),
    },
  };
}

/**
 * Live relay to the Petpooja sandbox using the official V2.1.0 contract.
 * Returns a discriminated outcome: `ok: false` on ANY rejection so the caller
 * can fail the QA relay loudly instead of minting a `pp_test_*` order id that
 * never existed on the POS side.
 *
 * `ok: true` means the POS ACCEPTED the order. It deliberately does NOT mean
 * the response carried an id: Petpooja answers `success:"1"` with an empty
 * `orderID` even though the order registers at the outlet (proven against the
 * live Order List — see orderPush.ts). Callers must read `petpoojaOrderId`
 * (id present) separately from `ok` (order accepted).
 */
async function relayScenarioToPetpooja(
  order: PetpoojaTestOrder,
  outlet: RelayOutletMapping | null,
  clientOrderID: string,
  directBranchId?: string
): Promise<RelayOutcome> {
  // M6 — the outlet code travels as the MAPPED petpoojaStoreId (verbatim
  // request arguments never target the vendor).
  const outletCode = outlet ? outlet.petpoojaStoreId : (directBranchId || "");

  // H2 — load the MAPPED branch's captured tax catalogue (the mapped partner
  // branch when a caller was resolved, else the direct sandbox branch id). A
  // blocked catalogue is BLOCKED_CONFIGURATION before anything is built.
  let taxCatalogue: unknown = undefined;
  const partnerBranch = outlet ? outlet.partnerBranchId : directBranchId;
  try {
    if (partnerBranch) {
      const branchSnap = await (db.collection("branches") as any).doc(partnerBranch).get();
      taxCatalogue = branchSnap?.exists ? branchSnap.data()?.petpoojaTaxes : undefined;
      // LIVE-RELAY CATALOGUE BINDING: never POST preset item/addon/variation ids
      // (93021 / 17259 / 14178 / 3067x / 3079x) unless this outlet's synced
      // products prove them; bind to real branch items/options or block before
      // any fetch. Mock mode never reaches this function, and is guarded twice.
      if (!config.mock.petpoojaPos) {
        const rebound = await rebindOrderToBranchCatalogue(order, partnerBranch);
        if (rebound.failure) return rebound.failure;
        if (rebound.order) order = rebound.order;
      }
      // H1/H2 — the synced product docs carry the captured vendor tax metadata.
      // R4: our menu is restaurant-liable, so an item that predates the capture
      // is still taxable to the restaurant; an explicitly unsupported capture or
      // an unknown captured gstType blocks instead of defaulting.
      const resolved: Array<Record<string, any>> = [];
      for (const item of order.items) {
        const snap = await (db.collection("products") as any)
          .doc(`prod_${partnerBranch}_${item.id}`)
          .get();
        const data = snap?.exists ? snap.data() || {} : {};
        if (data.petpoojaTaxUnsupported === true) {
          throw new Error(`item ${item.id} has no representable captured tax metadata`);
        }
        const capturedGst = data.petpoojaGstType;
        const gstType =
          capturedGst === "goods" || capturedGst === "services"
            ? capturedGst
            : "restaurant"; // R4: our own menu is restaurant-liable.
        petpoojaGstLiability(gstType); // Captured gst_type cannot override written liability policy.
        resolved.push({ ...item, gstType });
      }
      order = { ...order, items: resolved as any };
    }
  } catch (err: any) {
    return {
      ok: false,
      reason: "BLOCKED_CONFIGURATION",
      detail: [
        {
          field: "branch.menuMetadata",
          reason: `captured menu/tax metadata unavailable for branch ${partnerBranch}: ${err?.message || err}`,
        },
      ],
    };
  }
  if (!partnerBranch) {
    return { ok: false, reason: "BLOCKED_CONFIGURATION", detail: [{ field: "branch.petpoojaTaxes", reason: "no mapped partner branch — relay requires a real branch mapping" }] };
  }

  // STRUCTURAL GATE (mirrors orderPush.ts): an unverified-mapping payload is
  // never POSTed. Reported BLOCKED_CONFIGURATION is the honest product of the
  // relay — never a fabricated id reaching the vendor.
  const sendability = evaluatePetpoojaTestOrderSendability(order);
  const taxGateBase = order.pricing.itemTotal - order.pricing.discount;
  const taxGate = resolveSandboxTaxRows(
    taxCatalogue,
    taxGateBase > 0
      ? round2((scenarioFoodGst(order.pricing) / taxGateBase) * 100)
      : 0
  );
  if (taxGate.gap) {
    sendability.push({ field: "Tax[].id", reason: taxGate.gap });
  }
  if (sendability.length > 0) {
    return {
      ok: false,
      reason: "BLOCKED_CONFIGURATION",
      detail: sendability,
    };
  }
  const petpoojaConfig = getPetpoojaConfig("order");
  let body: Record<string, unknown>;
  try {
    body = formatPetpoojaV21Payload(
      order, outletCode, clientOrderID,
      (config.petpooja as { callbackUrl?: string }).callbackUrl ||
        `https://asia-south1-${config.firebase.projectId}.cloudfunctions.net/api/petpooja/webhook`,
      new Date(), taxCatalogue
    );
  } catch (error: any) {
    return { ok: false, reason: "BLOCKED_CONFIGURATION", detail: error?.message };
  }
  // Credentials travel in the body (save_order contract) — dropped from the
  // builder above so the payload stays credential-free until this point.
  const payload = {
    ...body,
    app_key: petpoojaConfig.appKey,
    app_secret: petpoojaConfig.appSecret,
    access_token: petpoojaConfig.accessToken,
  };
  try {
    const response = await fetch(petpoojaConfig.orderUrl, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      // #23: credentials ride in headers/body — never follow a redirect.
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        // Headers the tested sandbox relay used (all five scenarios returned
        // HTTP 200 with them); `Content_key` is kept for the older gateway
        // build that reads that spelling.
        "Content-Type-Override": "application/json",
        "app-key": petpoojaConfig.appKey,
        "app-secret": petpoojaConfig.appSecret,
        "access-token": petpoojaConfig.accessToken,
        Content_key: petpoojaConfig.appKey,
        Authorization: `Bearer ${petpoojaConfig.accessToken}`,
      },
      body: JSON.stringify(payload),
    });
    const raw = await response.text();
    let result: any = null;
    try {
      result = raw ? JSON.parse(raw) : null;
    } catch {
      /* non-JSON POS body — kept verbatim as detail */
    }

    if (!response.ok) {
      return {
        ok: false,
        reason: `HTTP ${response.status}`,
        detail: result ?? raw,
      };
    }
    const ok =
      result?.success === "1" ||
      result?.success === 1 ||
      result?.success === true ||
      result?.status === "success";
    if (!ok) {
      return { ok: false, reason: "POS rejected the relay", detail: result ?? raw };
    }
    const liveId =
      result?.petpooja_order_id ||
      result?.order_id ||
      result?.orderID ||
      result?.orderId;
    if (typeof liveId !== "string" || !liveId) {
      // Accepted, id not returned. This is the normal Petpooja response, not a
      // failure — the order is at the outlet (Order List proof) and re-sending
      // it would duplicate the KOT. Report acceptance and say the id is absent.
      return { ok: true, detail: result ?? raw };
    }
    return { ok: true, petpoojaOrderId: liveId };
  } catch (err: any) {
    return { ok: false, reason: err?.message || "transport failure", detail: undefined };
  }
}

/**
 * Runs one sandbox scenario and returns the POS-issued order id.
 *
 * Honesty contract (deliberately NOT "never hard-fails"):
 *  - mock mode ON  → simulated result: `petpoojaOrderId: null`,
 *    `petpoojaOrderIdReturned: false`, `simulated: true` (unit tests /
 *    emulator). The `pp_test_*` value is carried only as `clientOrderID`.
 *  - a cancelled scenario (`cancel-refund-sync`) → 409 before any POST in
 *    both modes; there is no safe cancel relay here (see runPetpoojaTestScenario).
 *  - mock mode OFF + credentials + branch mapping → the relay is LIVE. Any POS
 *    rejection or transport failure THROWS with the POS response attached, so a
 *    QA relay can never report a "fulfilled" scenario that Petpooja never
 *    accepted.
 *  - Acceptance WITHOUT an id does NOT throw: the order is at the outlet, and
 *    reporting that as a failure (the old behaviour) was itself dishonest — it
 *    claimed nothing had synced when the POS had the order. It returns
 *    `petpoojaOrderId: null` with `petpoojaOrderIdReturned: false`.
 */
/**
 * M6 — RESOLVED MAPPING ONLY. The supplied branchId (internal branch id or
 * the outlet's Petpooja store ID / menu-sharing code) must resolve through
 * the authoritative stores/branches mapping. There is NO verbatim fallback:
 * an unmapped outlet resolves to null and is DENIED — relaying a synthetic
 * KOT to an arbitrary id (even a brand admin's) is a cross-outlet write.
 * Returns the partner branch id (for RBAC) plus the canonical Petpooja
 * store id (the ONLY value used as the payload's restID — never the raw
 * request argument).
 */
export interface RelayOutletMapping {
  partnerBranchId: string;
  petpoojaStoreId: string;
}

export async function resolveRelayOutletMapping(
  rawBranchId?: string
): Promise<RelayOutletMapping | null> {
  if (!rawBranchId || typeof rawBranchId !== "string") return null;
  const trimmed = rawBranchId.trim();
  if (!trimmed) return null;

  try {
    if (db && typeof db.collection === "function") {
      // 1. stores mapping (petpoojaRestId -> partnerBranchId). The private
      //    copy is searched first; the public query stays as the migration
      //    fallback and is only reached when no private hit resolves.
      for (const storeId of await findStoreIdsByPrivateOutletId("restId", trimmed)) {
        let storeData: unknown;
        for (const collection of ["stores", "admin_stores"] as const) {
          const snap = await db.collection(collection).doc(storeId).get();
          if (snap?.exists) {
            storeData = snap.data();
            break;
          }
        }
        const ids = await resolveStoreOutletIds(storeId, storeData);
        if (ids.branchId) {
          return {
            partnerBranchId: ids.branchId,
            petpoojaStoreId: ids.restId ?? trimmed,
          };
        }
      }

      const storeCol = db.collection("stores") as any;
      if (typeof storeCol.where === "function") {
        const storeSnap = await storeCol.where("petpoojaRestId", "==", trimmed).limit(1).get();
        const storeDoc = storeSnap.docs?.[0];
        const ids = await resolveStoreOutletIds(
          storeDoc?.id ? String(storeDoc.id) : "",
          storeDoc?.data?.()
        );
        if (ids.branchId) {
          return {
            partnerBranchId: ids.branchId,
            petpoojaStoreId: ids.restId ?? trimmed,
          };
        }
      }

      // 2. branch mapping (petpoojaStoreId -> branch doc id). SEC-11: the
      //    canonical binding is `branch_secrets/{branchId}.petpoojaStoreId`
      //    (brand-only rules); legacy `branches` is still searched.
      const branchId = await findBranchIdByPetpoojaStoreId(trimmed);
      if (branchId) {
        return {
          partnerBranchId: branchId,
          petpoojaStoreId: String((await loadBranchSecrets(branchId)).petpoojaStoreId || trimmed),
        };
      }
      // No verbatim fallback: unmapped is UNMAPPED, whatever the caller is.
    }
  } catch {
    // non-Firestore test environment
  }

  return null;
}

/**
 * Back-compat helper for RBAC callers: resolves to the partner branch id or
 * null (never the raw request string — an unmapped outlet is null).
 */
export async function resolveRelayBranchId(rawBranchId?: string): Promise<string | null> {
  const mapping = await resolveRelayOutletMapping(rawBranchId);
  return mapping ? mapping.partnerBranchId : null;
}

export async function runPetpoojaTestScenario(
  params: PetpoojaTestRunnerParams,
  caller?: any
): Promise<PetpoojaTestRunnerResult> {
  // Branch-scoping & cross-outlet denial:
  // When an authenticated caller is present, resolve the supplied branchId
  // through the authoritative stores/branches mapping and enforce that the
  // caller owns or has access to the MAPPED partner branch, before any
  // vendor save_order POST. An unmapped outlet is denied for EVERY caller
  // role (brand admins included) — no fetch, no socket, nothing (M6).
  let resolvedOutlet: RelayOutletMapping | null = null;
  if (caller) {
    resolvedOutlet = await resolveRelayOutletMapping(params.branchId);
    assertPetpoojaRelayAccess(caller, resolvedOutlet?.partnerBranchId ?? null);
  }
  // ZERO-MOCK policy: this runner fabricates a synthetic order BY DESIGN. In
  // a declared-production process the relay would fire that synthetic KOT at
  // a LIVE outlet — and, when credentials are missing, hand back a fake
  // `pp_test_*` id as if something had synced. Refuse instead; MT-01 runs
  // against the sandbox from staging/dev.
  if (isDeclaredProduction()) {
    const err: any = new Error(
      "Petpooja test runner is disabled in production (zero-mock policy) — run MT-01 against the sandbox from staging/dev"
    );
    err.statusCode = 403;
    throw err;
  }
  // DISABLED BRIDGE (ORDER MATTERS): branch RBAC above and the production
  // refusal above keep precedence — a caller must never learn the capability
  // state instead of being denied, and production must never be talked into
  // relaying. Only then does an explicitly disabled integration refuse, before
  // a scenario is built or a synthetic `pp_test_*` id can be reported.
  assertPetpoojaEnabled(`QA relay scenario "${params.scenarioId}"`);
  const order = buildPetpoojaTestOrder(params.scenarioId);
  // CANCELLED SCENARIO — FAIL CLOSED BEFORE ANY FETCH/POST (F2 fix).
  // `cancel-refund-sync` carries status "cancelled", but this runner only
  // knows how to send save_order: relaying it would create a LIVE COD
  // kitchen ticket instead of cancelling/refunding, and in mock mode it
  // would mint a fake success for a cancel that never happened. There is no
  // explicit safe cancel relay here, so refuse (409) rather than silently
  // converting it to a placed order. Operators use the real cancel path
  // (orderCancel / POS cancel) for cancel + refund reconciliation.
  if (order.status === "cancelled") {
    const err: any = new Error(
      `Petpooja test scenario "${order.scenarioId}" is cancelled but this runner has no safe cancel relay — refusing to send save_order, which would create a live COD kitchen ticket instead of cancelling/refunding. Use the real cancel path (orderCancel / POS cancel) for cancel + refund reconciliation.`
    );
    err.statusCode = 409;
    err.code = "CANCELLED_SCENARIO_NOT_RELAYABLE";
    throw err;
  }
  const clientOrderID = `pp_test_${order.scenarioId}_${Date.now()}`;

  const petpoojaConfig = getPetpoojaConfig("order");
  const relayEligible =
    !config.mock.petpoojaPos &&
    !!params.branchId &&
    !!petpoojaConfig.appKey &&
    !!petpoojaConfig.appSecret &&
    !!petpoojaConfig.accessToken;

  if (!relayEligible) {
    // Mock/emulator path only. `clientOrderID` is synthesised here and exists
    // nowhere on the POS, so returning it from a live process would report a
    // fulfilled scenario that Petpooja never accepted. Only mock mode may do
    // that; anything else fails loudly and names what is missing.
    if (!config.mock.petpoojaPos) {
      const missing = [
        !params.branchId && "branchId (the outlet's menu sharing code)",
        !petpoojaConfig.appKey && "PETPOOJA_APP_KEY",
        !petpoojaConfig.appSecret && "PETPOOJA_APP_SECRET",
        !petpoojaConfig.accessToken && "PETPOOJA_ACCESS_TOKEN",
      ].filter(Boolean) as string[];
      const err: any = new Error(
        `Petpooja test runner cannot relay scenario "${order.scenarioId}" — refusing to report a fabricated order id. Missing: ${missing.join(", ")}`
      );
      err.statusCode = 400;
      throw err;
    }
    // Mock path: the POS was never contacted, so it returned NO id. Report
    // null/false + simulated:true — the pp_test_* value is our client
    // reference only, never a POS-issued id other callers can mistake for real.
    return {
      success: true,
      scenarioId: params.scenarioId,
      petpoojaOrderId: null,
      petpoojaOrderIdReturned: false,
      simulated: true,
      clientOrderID,
    };
  }

  // M6 — the POST's restID is the MAPPED outlet code, never the raw request
  // argument: a mapped-but-renamed store keeps its canonical code, and a raw
  // cosmetic argument can never retarget the vendor POST.
  const outcome = await relayScenarioToPetpooja(
    order,
    resolvedOutlet,
    clientOrderID,
    caller ? undefined : (params.branchId as string)
  );
  if (!outcome.ok) {
    const err: any = new Error(
      `Petpooja rejected scenario "${order.scenarioId}" (${
        outcome.reason || "unknown"
      }) — no fake order id is being reported.`
    );
    // A structural block is NOT a gateway failure: it is our own gate refusing
    // to send unverified mapping data, so the API surfaces it distinctly.
    err.statusCode =
      outcome.reason === "BLOCKED_CONFIGURATION" ? 409 : 502;
    if (outcome.reason === "BLOCKED_CONFIGURATION") {
      err.code = "BLOCKED_CONFIGURATION";
      err.petpoojaDetail = outcome.detail;
    } else {
      err.petpoojaDetail = outcome.detail;
    }
    throw err;
  }

  return {
    success: true,
    scenarioId: params.scenarioId,
    petpoojaOrderId: outcome.petpoojaOrderId ?? null,
    petpoojaOrderIdReturned: !!outcome.petpoojaOrderId,
    simulated: false,
    clientOrderID,
  };
}
