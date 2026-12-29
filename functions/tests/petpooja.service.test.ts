import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const mockDb = {
    batch: () => ({
      set: vi.fn((docRef: any, data: any) => {
        savedDocs[docRef.id || "last"] = data;
      }),
      commit: async () => {},
    }),
    collection: (colName: string) => ({
      where: (field: string, op: string, val: any) => ({
        limit: (n: number) => ({
          get: async () => {
            const matched = Object.entries(savedDocs)
              .filter(([p]) => p.startsWith(`${colName}/`))
              .map(([p, data]) => {
                const id = p.slice(colName.length + 1);
                return {
                  id,
                  ref: { id, path: p },
                  data: () => data,
                };
              })
              .filter((d) => d.data()[field] === val)
              .slice(0, n);
            return { docs: matched, empty: matched.length === 0 };
          },
        }),
      }),
      doc: (docId: string) => ({
        id: docId,
        update: vi.fn(async (data: any) => {
          savedDocs[`${colName}/${docId}`] = {
            ...(savedDocs[`${colName}/${docId}`] || {}),
            ...data,
          };
        }),
        set: vi.fn(async (data: any) => {
          savedDocs[`${colName}/${docId}`] = {
            ...(savedDocs[`${colName}/${docId}`] || {}),
            ...data,
          };
        }),
        get: vi.fn(async () => ({
          exists:
            Object.prototype.hasOwnProperty.call(savedDocs, `${colName}/${docId}`) ||
            colName === "orders",
          data: () =>
            savedDocs[`${colName}/${docId}`] || {
              branchId: "branch_ahmedabad_1",
              items: [
                {
                  id: "itm_1",
                  name: "Classic Smash Burger",
                  price: 199,
                  quantity: 1,
                  isVeg: true,
                },
              ],
              pricing: { grandTotal: 250, gst: 10, deliveryFee: 40 },
              payment: { razorpayPaymentId: "pay_test_123" },
              status: "pending",
            },
          ref: {
            id: docId,
            // Real DocumentReference exposes `get`. Delegate to the document
            // mock's own read so every call returns a FRESH snapshot of
            // `savedDocs` — never a stale captured object.
            get: vi.fn(async () => mockDb.collection(colName).doc(docId).get()),
            update: vi.fn(async (data: any) => {
              savedDocs[`${colName}/${docId}`] = {
                ...(savedDocs[`${colName}/${docId}`] || {}),
                ...data,
              };
            }),
            set: vi.fn(async (data: any) => {
              savedDocs[`${colName}/${docId}`] = {
                ...(savedDocs[`${colName}/${docId}`] || {}),
                ...data,
              };
            }),
          },
        })),
      }),
    }),
  };
  return { mockDb, savedDocs };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
  };

  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;

  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
async function __adminModules() {
  const { moduleMocks } = await import("./helpers/firebaseAdminMock");
  return moduleMocks(await import("firebase-admin"));
}
vi.mock("firebase-admin/app", async () => (await __adminModules()).app);
vi.mock("firebase-admin/firestore", async () => (await __adminModules()).firestore);
vi.mock("firebase-admin/auth", async () => (await __adminModules()).auth);
vi.mock("firebase-admin/messaging", async () => (await __adminModules()).messaging);
vi.mock("firebase-admin/storage", async () => (await __adminModules()).storage);
vi.mock("firebase-admin/app-check", async () => (await __adminModules()).appCheck);

import {
  syncPetpoojaMenu,
  normalizePetpoojaStatus,
  pushOrderToPetpooja,
  handlePetpoojaWebhook,
  formatPetpoojaOrderPayload,
  handlePetpoojaStockWebhook,
  pushItemStockToPetpooja,
  handlePetpoojaMenuWebhook,
  extractMenuRestId,
} from "../src/modules/petpooja";
import { computeStockQuarantineDocId } from "../src/modules/petpooja/item86ingSync";
import { config } from "../src/config/env";

describe("Petpooja POS Bridge Service", () => {
  // Explicit sandbox opt-in (was auto-mock): fail-closed env defaults to
  // live, so tests exercising mock paths must set MOCK_PETPOOJA_POS.
  let prevMock = false;
  let prevStockPush = false;
  beforeEach(() => {
    prevMock = config.mock.petpoojaPos;
    config.mock.petpoojaPos = true;
    // This suite pins the ENABLED outbound stock path; stock push is
    // vendor-managed and OFF by default (PETPOOJA_STOCK_PUSH_ENABLED).
    prevStockPush = config.petpooja.stockPushEnabled;
    config.petpooja.stockPushEnabled = true;
  });
  afterEach(() => {
    config.mock.petpoojaPos = prevMock;
    config.petpooja.stockPushEnabled = prevStockPush;
  });
  it("synchronizes mock catalog into Firestore with items and categories", async () => {
    const result = await syncPetpoojaMenu("branch_ahmedabad_1");
    expect(result).toBeDefined();
    expect(result.itemCount).toBe(4);
    expect(result.categoriesCount).toBe(3);
  });

  describe("formatPetpoojaOrderPayload", () => {
    // Sanitized vendor-shape fixture: real-shaped NUMERIC POS ids taken from
    // the vendor's corrected save_order sample, no credentials, no real
    // H2 — the branch's CAPTURED tax catalogue fixture (what menuSyncWebhook
    // writes; no builder default exists anymore). The ids are the outlet's
    // own captured rows, used as test FIXTURE truth only.
    const CAPTURED_TAXES = [
      { id: "3928", name: "CGST", rate: 2.5 },
      { id: "3929", name: "SGST", rate: 2.5 },
    ];
    const capturedBranch = (extra: Record<string, any> = {}) => ({
      id: "branch_surat_01",
      petpoojaStoreId: "PP_SURAT_01",
      petpoojaTaxes: CAPTURED_TAXES,
      ...extra,
    });
    // H1 — per-product tax metadata snapshots (edited per test as needed).
    const snapshotFor = (posId: string, taxIds: string[] = ["3928", "3929"]) => ({
      petpoojaItemId: posId,
      taxIds,
      taxInclusive: false,
      taxUnsupported: false,
      gstType: "goods", // Explicit ownership of this synthetic fixture, not a default.
    });

    // customer data (names/phones/address are fictional placeholders).
    function vendorShapeOrder(extra: Record<string, any> = {}) {
      return {
        id: "ord_1001",
        orderNumber: "BUR-1001",
        branchId: "branch_surat_01",
        fulfillmentType: "DELIVERY",
        paymentMethod: "RAZORPAY",
        paymentChannel: "razorpay",
        customerName: "Aarav Mehta",
        customerPhone: "+919825100001",
        address: { street: "123 Adajan Main Rd" },
        items: [
          {
            id: "l1",
            productId: "prod_branch_surat_01_7765862",
            petpoojaItemId: "7765862",
            name: "Classic Smash Cheese Burger",
            price: 235,
            quantity: 2,
            isVeg: true,
            modifiers: [
              {
                id: "bun_brioche",
                name: "Brioche Bun",
                price: 20,
                // R4b: the POS only accepts its OWN ids.
                petpoojaItemId: "201",
                petpoojaGroupId: 7,
              },
            ],
          },
        ],
        // GST-INCLUSIVE (R1/R4): foodSubtotal 470 = 2 x 235, discount 50,
        // net food 420, included GST 20.00, total 420 + 15 + 40 = 475.
        pricing: {
          subtotal: 470,
          foodSubtotal: 470,
          gst: 20,
          deliveryFee: 40,
          packagingFee: 15,
          discount: 50,
          grandTotal: 475,
        },
        ...extra,
      };
    }

    it("correctly maps order details, items, GST tax splits, and order types", () => {
      const branch = capturedBranch();
      const payload = formatPetpoojaOrderPayload(
        vendorShapeOrder(),
        branch,
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_1001"
      );

      // ---- the vendor's envelope (sample of 2026-10-26) ----
      // `orderinfo` contains exactly OrderInfo + udid + device_type. Extra
      // siblings and root-level duplicates are what Petpooja called structural
      // issues, so they must never come back.
      expect(Object.keys(payload)).toEqual(["orderinfo"]);
      expect(Object.keys(payload.orderinfo).sort()).toEqual([
        "OrderInfo",
        "device_type",
        "udid",
      ]);
      expect(payload.orderinfo.udid).toBe("");
      expect(payload.orderinfo.device_type).toBe("Web");

      const info = payload.orderinfo.OrderInfo;
      const orderDetails = info.Order.details;
      const customerDetails = info.Customer.details;

      // `orderID` is the client reference the POS echoes to our status webhook,
      // and the webhook resolves it as `orders/{orderID}`. It must be the
      // Firestore document id, not the decorative order number.
      expect(orderDetails.orderID).toBe("ord_1001");
      // The vendor sample carries restID only on Restaurant.details.
      expect(info.Restaurant.details.restID).toBe("PP_SURAT_01");
      expect(info.Restaurant.details).not.toHaveProperty("resID");
      // DOC VERIFIED: callback_url must be sent in EVERY save_order request, and
      // the POS reads it from Order.details.
      const callbackUrl = orderDetails.callback_url;
      expect(typeof callbackUrl).toBe("string");
      expect(callbackUrl).toMatch(/\/petpooja\/webhook$/);
      // Official V2.1.0 order_type is a letter code (H/P/D), not 1/2/3.
      expect(orderDetails.order_type).toBe("H"); // H = home delivery
      // Petpooja accepts COD / CARD / ONLINE — "Prepaid" is not a valid value.
      expect(orderDetails.payment_type).toBe("ONLINE");
      // Petpooja ruling 2026-11-02: `total` is the amount collected for this
      // order — 420 net food + 15 packing + the 40 courier fee all belong in it.
      expect(orderDetails.total).toBe("475.00");
      // Inclusive prices add no food GST, so tax_total is 0 (no charge GST).
      expect(orderDetails.tax_total).toBe("0.00");
      // The old `tax`/`discount` aliases are not in the sample.
      expect(orderDetails).not.toHaveProperty("tax");
      expect(orderDetails).not.toHaveProperty("discount");
      expect(orderDetails.discount_total).toBe("50.00");
      expect(orderDetails.delivery_charges).toBe("40.00");
      expect(orderDetails.packing_charges).toBe("15.00");
      expect(orderDetails.service_charge).toBe("0.00");
      // The vendor sample requires the full charge-tax block.
      expect(orderDetails.sc_tax_amount).toBe("0.00");
      expect(orderDetails.dc_tax_percentage).toBe("0");
      expect(orderDetails.dc_tax_amount).toBe("0.00");
      expect(orderDetails.dc_gst_details).toEqual([
        { gst_liable: "restaurant", amount: "0.00" },
      ]);
      expect(orderDetails.pc_tax_percentage).toBe("0");
      expect(orderDetails.pc_tax_amount).toBe("0.00");
      expect(orderDetails.pc_gst_details).toEqual([{ gst_liable: "restaurant", amount: "0.00" }]);
      expect(orderDetails.ondc_bap).toBe("");
      expect(orderDetails.advanced_order).toBe("N");
      expect(orderDetails.urgent_order).toBe(false);
      expect(orderDetails.urgent_time).toBe(0);
      expect(orderDetails.no_of_persons).toBe("0");
      expect(orderDetails.table_no).toBe("");
      // Numbers, not strings, in the vendor sample.
      expect(orderDetails.enable_delivery).toBe(0);
      expect(orderDetails.min_prep_time).toBe(0);
      // ONLINE order: nothing for the rider to collect.
      expect(orderDetails.collect_cash).toBe("0.00");
      expect(orderDetails.otp).toBe("");

      // Official Customer object carries the contact.
      expect(customerDetails.name).toBe("Aarav Mehta");
      expect(customerDetails.phone).toBe("+919825100001");
      expect(customerDetails.address).toBe("123 Adajan Main Rd");

      // Official Tax[] shape (id/title/type/price/tax/restaurant_liable_amt).
      // `price` is a numeric percentage string, as in the vendor sample.
      // Ruling 2026-11-02: an inclusive order asserts no food GST, so the block
      // keeps the required `details` key with NO rows.
      expect(info.Tax.details).toEqual([]);
      // The sample has no Discount member at all.
      expect(info).not.toHaveProperty("Discount");

      // Verify item mapping with addons — vendor OrderItem names only.
      expect(info.OrderItem.details).toHaveLength(1);
      const line = info.OrderItem.details[0];
      expect(line.id).toBe("7765862");
      expect(line.name).toBe("Classic Smash Cheese Burger");
      expect(line.quantity).toBe("2");
      expect(line.price).toBe("235.00");
      // `final_price = price - item_discount` — a UNIT figure. The old line
      // total ("498.00") violated the vendor's own invariant.
      expect(line.final_price).toBe("235.00");
      expect(line.item_discount).toBe("0.00");
      // R4 + ruling 2026-11-02: menu prices are GST-inclusive, so the POS is
      // told so and the line carries NO item_tax key at all (the included tax
      // is never re-asserted per line).
      expect(line.tax_inclusive).toBe(true);
      expect(line.gst_liability).toBe("restaurant");
      expect(line).not.toHaveProperty("item_tax");
      expect(line.description).toBe("");
      expect(line.variation_id).toBe("");
      expect(line.variation_name).toBe("");
      // Official AddonItem carries its entries under `details`; group_id is an
      // integer and quantity a string, per the sample.
      expect(line.AddonItem.details).toHaveLength(1);
      expect(line.AddonItem.details[0]).toMatchObject({
        // R4b: the POS's own addon id and group id — never the local cart id
        // ("bun_brioche") or a fabricated group_id 0.
        id: "201",
        name: "Brioche Bun",
        group_name: "Addons",
        price: "20.00",
        group_id: 7,
        quantity: "1",
      });
      // The legacy duplicate spellings are gone.
      expect(line).not.toHaveProperty("item_id");
      expect(line).not.toHaveProperty("addons");
      expect(line).not.toHaveProperty("addon_items");
      expect(line).not.toHaveProperty("item_attribute");
    });

    it("min_prep_time prefers the branch default but falls back to the stored prepTimeMinutes", () => {
      const detailsFor = (
        orderExtra: Record<string, any>,
        branchExtra: Record<string, any>
      ) =>
        formatPetpoojaOrderPayload(
          vendorShapeOrder(orderExtra),
          capturedBranch(branchExtra),
          "PP_SURAT_01",
          "branch_surat_01",
          "ord_1001"
        ).orderinfo.OrderInfo.Order.details;

      // Production branch shape (`branches/hl-road`): the prep time is stored
      // as `prepTimeMinutes` with NO `defaultPrepTimeMinutes` at all. It must
      // reach the POS instead of being silently sent as 0.
      expect(detailsFor({}, { prepTimeMinutes: 20 }).min_prep_time).toBe(20);
      // The older `defaultPrepTimeMinutes` spelling still works on its own...
      expect(detailsFor({}, { defaultPrepTimeMinutes: 12 }).min_prep_time).toBe(12);
      // ...and wins when a branch carries both spellings.
      expect(
        detailsFor({}, { defaultPrepTimeMinutes: 12, prepTimeMinutes: 20 }).min_prep_time
      ).toBe(12);
      // An explicit order-level prep time wins over either branch field.
      expect(
        detailsFor({ prepTimeMinutes: 5 }, { defaultPrepTimeMinutes: 12, prepTimeMinutes: 20 })
          .min_prep_time
      ).toBe(5);
      // Nothing configured anywhere stays 0.
      expect(detailsFor({}, {}).min_prep_time).toBe(0);
    });

    it("declares GST-inclusive prices, omits item_tax and keeps the fee in total (ruling 2026-11-02)", () => {
      // Petpooja's binding ruling: an inclusive line declares `tax_inclusive: true`
      // and carries NO item_tax at all; the bottom Tax block reports no food GST;
      // tax_total is only charge GST (none today); and total includes the
      // courier fee and packaging. COD collect_cash equals total.
      const order = {
        id: "ord_incl_01",
        branchId: "branch_surat_01",
        fulfillmentType: "DELIVERY",
        paymentMethod: "CASH",
        customerName: "Aarav Mehta",
        customerPhone: "+919825100001",
        address: { street: "123 Adajan Main Rd" },
        items: [
          { id: "l1", petpoojaItemId: "pp_b1", name: "Burger", price: 235, quantity: 2 },
          { id: "l2", petpoojaItemId: "pp_s1", name: "Fries", price: 105, quantity: 1 },
        ],
        // foodSubtotal 575 inclusive; gst = round2(575 · 5/105) = 27.38.
        pricing: {
          foodSubtotal: 575,
          gst: 27.38,
          deliveryFee: 35,
          packagingFee: 15,
          discount: 0,
          grandTotal: 625,
        },
      };
      const branch = {
        id: "branch_surat_01",
        petpoojaStoreId: "PP_SURAT_01",
        // H2: the branch's CAPTURED tax catalogue (no builder default exists).
        petpoojaTaxes: [
          { id: "3928", name: "CGST", rate: 2.5 },
          { id: "3929", name: "SGST", rate: 2.5 },
        ],
      };
      const payload = formatPetpoojaOrderPayload(order, branch, "PP_SURAT_01");
      const info = payload.orderinfo.OrderInfo;

      for (const line of info.OrderItem.details) {
        expect(line.tax_inclusive).toBe(true);
        // line price stays the INCLUSIVE menu price, and no item tax is claimed
        expect(Number(line.price)).toBe(Number(line.final_price));
        expect(line).not.toHaveProperty("item_tax");
      }
      // No food GST asserted at the bottom either; the key stays present.
      expect(info.Tax.details).toEqual([]);

      const details = info.Order.details;
      // 575 inclusive + 15 packaging + 35 courier = 625 (the customer total).
      expect(details.total).toBe("625.00");
      expect(details.tax_total).toBe("0.00");
      expect(details.delivery_charges).toBe("35.00");
      expect(details.packing_charges).toBe("15.00");
      expect(details.enable_delivery).toBe(0);
      // COD collects exactly the total — same value, same string form.
      expect(details.collect_cash).toBe("625.00");
      expect(details.collect_cash).toBe(details.total);
      // Packaging and delivery are outside the GST base: no tax on either.
      expect(details.dc_tax_amount).toBe("0.00");
      expect(details.pc_tax_amount).toBe("0.00");
      expect(details.sc_tax_amount).toBe("0.00");
    });

    it("carries the vendor's optional variation fields, as empty strings when absent", () => {
      // Vendor pp.6-7: `variation_id`/`variation_name` are OPTIONAL and its own
      // OrderItem example emits both as EMPTY STRINGS for a line with no
      // variant. The key must exist (not omitted) — a stricter parser could
      // read a missing member differently.
      const order = {
        id: "ord_var_01",
        orderNumber: "BUR-VAR-01",
        branchId: "branch_surat_01",
        fulfillmentType: "DELIVERY",
        paymentMethod: "COD",
        customerName: "Variation Case",
        customerPhone: "+919825100009",
        address: { street: "123 Adajan Main Rd" },
        items: [
          { id: "l_no_variant", petpoojaResolvedId: "30791", name: "Tandoori Dahi Kebab", price: 350, quantity: 1 },
          {
            id: "l_with_variant",
            petpoojaResolvedId: "30792",
            name: "Half Dish Case",
            price: 200,
            quantity: 1,
            petpoojaVariationId: "110",
            petpoojaVariationName: "Half Dish",
          },
        ],
        pricing: { grandTotal: 550 },
      };

      const payload = formatPetpoojaOrderPayload(order, null, "TEST_RES_ID");
      const [noVariant, withVariant] = payload.orderinfo.OrderInfo.OrderItem.details;

      expect(noVariant.variation_id).toBe("");
      expect(noVariant.variation_name).toBe("");
      expect(Object.prototype.hasOwnProperty.call(noVariant, "variation_id")).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(noVariant, "variation_name")).toBe(true);

      expect(withVariant.variation_id).toBe("110");
      expect(withVariant.variation_name).toBe("Half Dish");
    });

    it("refuses the legacy `variationId`/`variationName` cart-line spellings instead of sending a local id", () => {
      // R4b (corrected R4): a local cart variation value is NOT a POS id. The
      // relay used to pass it through and the POS could print the wrong dish;
      // it must refuse the relay and hand the operator a reason instead.
      const order = {
        id: "ord_var_02",
        orderNumber: "BUR-VAR-02",
        fulfillmentType: "TAKEAWAY",
        paymentMethod: "COD",
        items: [
          {
            lineId: "l1",
            productId: "prod_branch_surat_01_30792",
            name: "Legacy Spelling",
            unitPrice: 200,
            quantity: 1,
            variationId: "110",
            variationName: "Full Dish",
          },
        ],
        pricing: { grandTotal: 200 },
      };

      expect(() =>
        formatPetpoojaOrderPayload(order, null, "TEST_RES_ID", "branch_surat_01")
      ).toThrow(/variation "Full Dish" without a verified Petpooja variation id/);
    });

    it("maps takeaway and dine-in fulfillment types correctly", () => {
      // Real items: an item-less order is a structural block now (even at a
      // reconciled ₹0), so type mapping is exercised on a priced line.
      const item = { id: "l1", petpoojaItemId: "7765862", name: "Fixture Item", price: 100, quantity: 1 };
      const takeawayOrder = {
        id: "ord_1002",
        fulfillmentType: "TAKEAWAY",
        paymentMethod: "COD",
        items: [item],
        pricing: { grandTotal: 100, gst: 0, discount: 0, packagingFee: 0, deliveryFee: 0 },
      };
      const dineInOrder = {
        id: "ord_1003",
        fulfillmentType: "DINE_IN",
        paymentMethod: "PREPAID",
        paymentChannel: "razorpay",
        items: [item],
        pricing: { grandTotal: 100, gst: 0, discount: 0, packagingFee: 0, deliveryFee: 0 },
      };

      const payload1 = formatPetpoojaOrderPayload(takeawayOrder, null, "TEST_RES_ID");
      expect(payload1.orderinfo.OrderInfo.Order.details.order_type).toBe("P");
      expect(payload1.orderinfo.OrderInfo.Order.details.payment_type).toBe("COD");

      const payload2 = formatPetpoojaOrderPayload(dineInOrder, null, "TEST_RES_ID");
      expect(payload2.orderinfo.OrderInfo.Order.details.order_type).toBe("D");
      expect(payload2.orderinfo.OrderInfo.Order.details.payment_type).toBe("ONLINE");
    });

    it("refuses client-authored totals when server pricing is absent", () => {
      expect(() =>
        formatPetpoojaOrderPayload(
          {
            id: "ord_no_pricing",
            fulfillmentType: "DELIVERY",
            paymentMethod: "COD",
            items: [{ id: "l1", name: "Tampered", price: 1, quantity: 1 }],
            totalAmount: 1,
            total: 1,
          },
          null,
          "TEST_RES_ID"
        )
      ).toThrow(/server-authoritative pricing/);
    });

    it("resolves the POS item id and price from the CartLine shape the app actually writes", () => {
      // Regression: the `orders` document stores CartLine objects, which carry
      // `productId` / `unitPrice` / `veg` / `meta` — none of the names the relay
      // used to read. Every line therefore shipped `id: undefined` at price 0.
      const order = {
        id: "ord_2001",
        orderNumber: "BUR-2001",
        fulfillmentType: "DELIVERY",
        paymentMethod: "COD",
        customerName: "Cartline Case",
        customerPhone: "9825100001",
        items: [
          {
            lineId: "l1",
            productId: "prod_branch_surat_01_30791",
            unitPrice: 350,
            quantity: 2,
            veg: false,
            name: "Tandoori Dahi Kebab",
          },
          {
            lineId: "l2",
            productId: "prod_branch_surat_01_30787",
            unitPrice: 220,
            quantity: 1,
            veg: true,
            name: "French Fries",
            // The cart's agreement escape hatch: it must AGREE with the
            // branch-scoped doc id's numeric tail (H3) or the line blocks.
            meta: { petpoojaItemId: "30787" },
          },
        ],
        pricing: { subtotal: 920, gst: 46, grandTotal: 966 },
      };

      const payload = formatPetpoojaOrderPayload(
        order,
        capturedBranch(),
        "TEST_RES_ID",
        "branch_surat_01"
      );
      const lines = payload.orderinfo.OrderInfo.OrderItem.details as Array<
        Record<string, any>
      >;

      // `prod_<branchId>_<itemid>` is stripped by exact prefix.
      expect(lines[0].id).toBe("30791");
      // `meta.petpoojaItemId` outranks the doc-id fallback.
      expect(lines[1].id).toBe("30787");
      // Prices come from `unitPrice`, not the absent `price`/`basePrice`.
      expect(lines[0].price).toBe("350.00");
      expect(lines[1].price).toBe("220.00");
      // Unit figures, per the vendor sample; qty carries the multiplier.
      expect(lines[0].final_price).toBe("350.00");
      expect(lines[0].quantity).toBe("2");
      // The vendor sample has no veg flag — the POS resolves it from the menu
      // item id, and the duplicate legacy key is no longer emitted.
      expect(lines[0]).not.toHaveProperty("item_attribute");
      // Ruling 2026-11-02: an inclusive line asserts no per-line tax at all.
      expect(lines[0]).not.toHaveProperty("item_tax");
      expect(lines[0].tax_inclusive).toBe(true);
    });

    it("refuses a line whose item id cannot be resolved rather than inventing one", () => {
      // R4b: an empty id is a POS landmine ("which item?") — the relay refuses
      // and parks the order for an operator instead of sending a blank id.
      // Wrong-branch prefix must NOT be stripped into a bogus id either.
      expect(() =>
        formatPetpoojaOrderPayload(
          {
            id: "ord_2002",
            fulfillmentType: "TAKEAWAY",
            paymentMethod: "COD",
            items: [{ lineId: "l1", productId: "prod_other_branch_9", unitPrice: 100, quantity: 1 }],
            pricing: { grandTotal: 100 },
          },
          null,
          "TEST_RES_ID",
          "branch_surat_01"
        )
      ).toThrow(/no verified Petpooja item id/);
    });

    // ---- #19 KOT ticket truth / PII minimization ---------------------------

    const kotBaseOrder = (extra: Record<string, any> = {}) => ({
      id: "ord_kot19",
      branchId: "branch_surat_01",
      fulfillmentType: "DELIVERY",
      paymentMethod: "COD",
      customerName: "Aarav Mehta",
      customerPhone: "+919825100001",
      customerEmail: "aarav@example.com",
      items: [
        { id: "l1", petpoojaItemId: "101", name: "Burger", price: 100, quantity: 1 },
      ],
      pricing: {
        subtotal: 100,
        foodSubtotal: 100,
        gst: 0,
        deliveryFee: 0,
        packagingFee: 0,
        discount: 0,
        grandTotal: 100,
      },
      ...extra,
    });

    it("#19 prints the catalog name and catalog variation label, not the order line name", () => {
      const order = kotBaseOrder({
        items: [
          { id: "l1", productId: "prod_cheap", name: "Tampered Premium Wagyu", price: 9999, quantity: 1 },
        ],
        pricing: { grandTotal: 99, gst: 0, deliveryFee: 0, packagingFee: 0, discount: 0 },
      });
      const plain = formatPetpoojaOrderPayload(
        order,
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19",
        undefined,
        [{ unitPrice: 99, posItemId: "101", name: "Plain Bun", addons: [] }]
      );
      const plainLine = plain.orderinfo.OrderInfo.OrderItem.details[0];
      expect(plainLine.name).toBe("Plain Bun");
      expect(plainLine.price).toBe("99.00");

      const varied = formatPetpoojaOrderPayload(
        { ...order, pricing: { grandTotal: 160, gst: 0, deliveryFee: 0, packagingFee: 0, discount: 0 } },
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19",
        undefined,
        [
          {
            unitPrice: 160,
            posItemId: "base_101",
            name: "Catalog Burger",
            variation: { posItemId: "v_large", posVariationId: "22", name: "Large" },
            addons: [],
          },
        ]
      );
      const variedLine = varied.orderinfo.OrderInfo.OrderItem.details[0];
      expect(variedLine.name).toBe("Catalog Burger (Large)");
      expect(variedLine.variation_name).toBe("Large");
      expect(variedLine.variation_id).toBe("22");
      expect(variedLine.id).toBe("v_large");
    });

    it("#19 parks a catalog line with no catalog name instead of printing the order name / undefined", () => {
      const order = kotBaseOrder();
      expect(() =>
        formatPetpoojaOrderPayload(
          order,
          capturedBranch(),
          "PP_SURAT_01",
          "branch_surat_01",
          "ord_kot19",
          undefined,
          [{ unitPrice: 100, posItemId: "101", addons: [] }]
        )
      ).toThrow(/no catalog name/);
      expect(() =>
        formatPetpoojaOrderPayload(
          order,
          capturedBranch(),
          "PP_SURAT_01",
          "branch_surat_01",
          "ord_kot19",
          undefined,
          [{ unitPrice: 100, posItemId: "101", name: "  \n  ", addons: [] }]
        )
      ).toThrow(/no catalog name/);
      // Legacy (no catalog) path: a nameless line has nothing to print either.
      expect(() =>
        formatPetpoojaOrderPayload(
          kotBaseOrder({
            items: [{ id: "l1", petpoojaItemId: "101", price: 100, quantity: 1 }],
          }),
          capturedBranch(),
          "PP_SURAT_01",
          "branch_surat_01",
          "ord_kot19"
        )
      ).toThrow(/no name to print/);
    });

    it("#19 joins fulfillmentInstructions + notes + specialInstructions on the Order description (distinct, non-empty)", () => {
      const withInstructions = formatPetpoojaOrderPayload(
        kotBaseOrder({ fulfillmentInstructions: "Less spicy, no onion" }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(withInstructions.orderinfo.OrderInfo.Order.details.description).toBe(
        "Less spicy, no onion"
      );

      const priority = formatPetpoojaOrderPayload(
        kotBaseOrder({
          fulfillmentInstructions: "Ring the bell twice",
          notes: "Legacy note",
          specialInstructions: "Legacy special",
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      // Cooking/allergy notes must not be dropped just because
      // fulfillmentInstructions is also present: every distinct source joins.
      expect(priority.orderinfo.OrderInfo.Order.details.description).toBe(
        "Ring the bell twice; Legacy note; Legacy special"
      );

      const deduped = formatPetpoojaOrderPayload(
        kotBaseOrder({
          fulfillmentInstructions: "No onion",
          notes: "no onion",
          specialInstructions: "  ",
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(deduped.orderinfo.OrderInfo.Order.details.description).toBe("No onion");

      const legacyOnly = formatPetpoojaOrderPayload(
        kotBaseOrder({ notes: "Legacy note" }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(legacyOnly.orderinfo.OrderInfo.Order.details.description).toBe("Legacy note");
    });

    it("#19 composes the full delivery address from components when `full` is absent", () => {
      const composed = formatPetpoojaOrderPayload(
        kotBaseOrder({
          deliveryAddress: {
            line1: "B-42 Sunshine Heights",
            line2: "Near FC Road",
            landmark: "Opposite Metro",
            city: "Surat",
            state: "Gujarat",
            pincode: "395007",
          },
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(composed.orderinfo.OrderInfo.Customer.details.address).toBe(
        "B-42 Sunshine Heights, Near FC Road, Opposite Metro, Surat, Gujarat, 395007"
      );

      // The `address` shape composes the same way.
      const viaAddress = formatPetpoojaOrderPayload(
        kotBaseOrder({
          address: { line1: "1 MG Road", city: "Surat", pincode: "395001" },
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(viaAddress.orderinfo.OrderInfo.Customer.details.address).toBe(
        "1 MG Road, Surat, 395001"
      );

      // A stored `full` still wins verbatim over the components.
      const fullFirst = formatPetpoojaOrderPayload(
        kotBaseOrder({
          deliveryAddress: { full: "Stored Full Address", line1: "Line One", city: "Surat" },
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(fullFirst.orderinfo.OrderInfo.Customer.details.address).toBe("Stored Full Address");
    });

    it("#19 sends email/latitude/longitude only for delivery orders", () => {
      const piiFields = {
        customerEmail: "aarav@example.com",
        deliveryAddress: { full: "123 Somewhere", lat: 21.17, lng: 72.83 },
      };
      const takeaway = formatPetpoojaOrderPayload(
        kotBaseOrder({ ...piiFields, fulfillmentType: "TAKEAWAY" }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      const takeawayCustomer = takeaway.orderinfo.OrderInfo.Customer.details;
      expect(takeawayCustomer.email).toBe("");
      expect(takeawayCustomer.latitude).toBe("");
      expect(takeawayCustomer.longitude).toBe("");
      expect(takeawayCustomer.address).toBe("");
      // Name/phone are still required at the counter.
      expect(takeawayCustomer.name).toBe("Aarav Mehta");
      expect(takeawayCustomer.phone).toBe("+919825100001");

      const delivery = formatPetpoojaOrderPayload(
        kotBaseOrder(piiFields),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      const deliveryCustomer = delivery.orderinfo.OrderInfo.Customer.details;
      expect(deliveryCustomer.email).toBe("aarav@example.com");
      expect(deliveryCustomer.latitude).toBe("21.17");
      expect(deliveryCustomer.longitude).toBe("72.83");
      expect(deliveryCustomer.address).toBe("123 Somewhere");
    });

    it("#19 sanitizes printed fields: CR/LF/control stripped and lengths capped", () => {
      const payload = formatPetpoojaOrderPayload(
        kotBaseOrder({
          customerName: "Evil\nName",
          tableNumber: "T-1\nEVIL",
          fulfillmentInstructions: "no\nonion",
          deliveryAddress: {
            line1: "Line1\nInjected",
            line2: "Line2",
            city: "Surat",
            pincode: "395007",
          },
          items: [
            {
              id: "l1",
              petpoojaItemId: "101",
              name: "Bad\nBurger\r\nNow",
              price: 100,
              quantity: 1,
              notes: "extra\ncheese\rnow",
            },
          ],
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      const info = payload.orderinfo.OrderInfo;
      const line = info.OrderItem.details[0];
      expect(line.name).toBe("Bad Burger Now");
      expect(line.description).toBe("extra cheese now");
      // Order-level note stays first and verbatim; the item-level note is now
      // also mirrored onto Order.description because Petpooja prints no
      // OrderItem.description on the KOT.
      expect(info.Order.details.description).toBe("no onion; 1x Bad Burger Now: extra cheese now");
      expect(info.Order.details.table_no).toBe("T-1 EVIL");
      expect(info.Customer.details.name).toBe("Evil Name");
      expect(info.Customer.details.address).toBe("Line1 Injected, Line2, Surat, 395007");
      for (const field of [
        line.name,
        line.description,
        info.Order.details.description,
        info.Order.details.table_no,
        info.Customer.details.name,
        info.Customer.details.address,
      ]) {
        expect(field).not.toMatch(/[\r\n\u0000-\u001F\u007F]/);
      }

      const longName = formatPetpoojaOrderPayload(
        kotBaseOrder({
          items: [
            { id: "l1", petpoojaItemId: "101", name: "A".repeat(200), price: 100, quantity: 1 },
          ],
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      expect(longName.orderinfo.OrderInfo.OrderItem.details[0].name).toHaveLength(120);
    });

    it("#19 strips bidi/format controls but preserves ZWJ/ZWNJ, and caps by code point", () => {
      const payload = formatPetpoojaOrderPayload(
        kotBaseOrder({
          // U+202E RIGHT-TO-LEFT OVERRIDE + U+200F RLM around printable text.
          customerName: "A\u202Eevil\u200F Name",
          items: [
            {
              id: "l1",
              petpoojaItemId: "101",
              // ZWJ (U+200D) inside an Indic conjunct-style cluster must survive.
              name: "क\u200Dष Burger",
              price: 100,
              quantity: 1,
              notes: "प\u200Cepsi\u2066 now",
            },
          ],
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      const info = payload.orderinfo.OrderInfo;
      expect(info.Customer.details.name).toBe("A evil Name");
      expect(info.OrderItem.details[0].name).toContain("\u200D");
      expect(info.OrderItem.details[0].description).toContain("\u200C");
      expect(info.OrderItem.details[0].description).not.toContain("\u2066");
      for (const field of [
        info.Customer.details.name,
        info.OrderItem.details[0].name,
        info.OrderItem.details[0].description,
      ]) {
        expect(field).not.toMatch(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/);
      }

      // Code-point cap: 200 astral characters cap to 120 whole code points
      // (never a lone surrogate half).
      const emoji = formatPetpoojaOrderPayload(
        kotBaseOrder({
          items: [
            { id: "l1", petpoojaItemId: "101", name: "🍔".repeat(200), price: 100, quantity: 1 },
          ],
        }),
        capturedBranch(),
        "PP_SURAT_01",
        "branch_surat_01",
        "ord_kot19"
      );
      const emojiName = emoji.orderinfo.OrderInfo.OrderItem.details[0].name;
      expect([...emojiName]).toHaveLength(120);
      expect(emojiName).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });

    it("#19 coerces guest/no_of_persons to a clamped integer string", () => {
      const personsOf = (extra: Record<string, any>) =>
        formatPetpoojaOrderPayload(
          kotBaseOrder(extra),
          capturedBranch(),
          "PP_SURAT_01",
          "branch_surat_01",
          "ord_kot19"
        ).orderinfo.OrderInfo.Order.details.no_of_persons;
      expect(personsOf({ guestCount: 4 })).toBe("4");
      expect(personsOf({ guestCount: "6" })).toBe("6");
      expect(personsOf({ noOfPersons: 3 })).toBe("3");
      expect(personsOf({ guestCount: -2 })).toBe("0");
      expect(personsOf({ guestCount: 2.9 })).toBe("2");
      expect(personsOf({ guestCount: 500 })).toBe("99");
      expect(personsOf({ guestCount: "evil\n7" })).toBe("0");
      expect(personsOf({ guestCount: "  " })).toBe("0");
    });

    it("#19 structural gap messages never carry CR/LF from free-text names", () => {
      let caught: any;
      try {
        formatPetpoojaOrderPayload(
          kotBaseOrder({
            items: [
              {
                // No id / petpoojaItemId at all: parks with the item name in
                // the reason, alongside the unverified add-on below.
                name: "Bad\nBurger\r\nNow\u202E",
                price: 100,
                quantity: 1,
                modifiers: [{ name: "Evil\nAddon", price: 10 }],
              },
            ],
          }),
          capturedBranch(),
          "PP_SURAT_01",
          "branch_surat_01",
          "ord_kot19"
        );
      } catch (err: any) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).not.toMatch(/[\r\n]/);
      expect(caught.message).not.toContain("\u202E");
      for (const gap of caught.gaps || []) {
        expect(gap.field).not.toMatch(/[\r\n]/);
        expect(gap.reason).not.toMatch(/[\r\n]/);
      }
      expect(caught.message).toContain("Bad Burger Now");
      expect(caught.message).toContain("Evil Addon");
    });
  });


  describe("normalizePetpoojaStatus", () => {
    it("correctly maps numeric Petpooja status codes", () => {
      expect(normalizePetpoojaStatus(-1)).toBe("cancelled");
      expect(normalizePetpoojaStatus("-1")).toBe("cancelled");
      expect(normalizePetpoojaStatus(1)).toBe("accepted");
      expect(normalizePetpoojaStatus(2)).toBe("accepted");
      expect(normalizePetpoojaStatus(3)).toBe("accepted");
      expect(normalizePetpoojaStatus(4)).toBe("out_for_delivery");
      expect(normalizePetpoojaStatus(5)).toBe("ready");
      expect(normalizePetpoojaStatus(10)).toBe("delivered");
    });

    it("correctly maps string Petpooja status codes", () => {
      expect(normalizePetpoojaStatus("KITCHEN_ACCEPTED")).toBe("accepted");
      expect(normalizePetpoojaStatus("FOOD_READY")).toBe("ready");
      expect(normalizePetpoojaStatus("CANCELLED")).toBe("cancelled");
      expect(normalizePetpoojaStatus("DISPATCH")).toBe("out_for_delivery");
      expect(normalizePetpoojaStatus("DELIVERED")).toBe("delivered");
    });

    it("returns unknown for null or unmapped statuses", () => {
      expect(normalizePetpoojaStatus(null)).toBe("unknown");
      expect(normalizePetpoojaStatus(undefined)).toBe("unknown");
      expect(normalizePetpoojaStatus("INVALID_STATUS")).toBe("unknown");
    });

    it("maps negated, waiting and ambiguous strings to unknown so they cannot reach delivered/accepted", () => {
      // Regression: the old substring heuristic mapped "Waiting For
      // Acceptance" -> accepted (contains ACCEPT), "NOT_ACCEPTED" ->
      // accepted, and "NOT_DELIVERED"/"UNDELIVERED"/"DELIVERY_PENDING" ->
      // delivered (contains DELIVER), which could trigger COD cash
      // settlement for an order that was never even accepted.
      expect(normalizePetpoojaStatus("Waiting For Acceptance")).toBe("unknown");
      expect(normalizePetpoojaStatus("NOT_ACCEPTED")).toBe("unknown");
      expect(normalizePetpoojaStatus("NOT_DELIVERED")).toBe("unknown");
      expect(normalizePetpoojaStatus("UNDELIVERED")).toBe("unknown");
      expect(normalizePetpoojaStatus("DELIVERY_PENDING")).toBe("unknown");
    });

    it("still maps legitimate accepted/ready/delivered strings and codes", () => {
      expect(normalizePetpoojaStatus("ACCEPTED")).toBe("accepted");
      expect(normalizePetpoojaStatus("Accept")).toBe("accepted");
      expect(normalizePetpoojaStatus("READY")).toBe("ready");
      expect(normalizePetpoojaStatus("DELIVERED")).toBe("delivered");
      expect(normalizePetpoojaStatus(10)).toBe("delivered");
      // Case/separator-insensitive exact tokens.
      expect(normalizePetpoojaStatus("out for delivery")).toBe(
        "out_for_delivery"
      );
      expect(normalizePetpoojaStatus("food-ready")).toBe("ready");
    });
  });

  describe("86ing & Menu Webhook Handlers", () => {
    it("handles incoming 86ing out-of-stock webhook from Petpooja POS for unlinked outlet by capturing review evidence", async () => {
      await handlePetpoojaStockWebhook(
        {
          rest_id: "branch_surat_01",
          item_id: "pp_b1",
          in_stock: 0,
        },
        { authenticated: true }
      );

      // rest_id is unlinked in this fixture, so canonical products are NOT mutated and no prod_unlinked doc is created.
      expect(savedDocs["products/prod_unlinked_pp_b1"]).toBeUndefined();
      const productKeys = Object.keys(savedDocs).filter((k) => k.startsWith("products/"));
      expect(productKeys).toHaveLength(0);

      // Captured in unmatched_petpooja_stock as explicit review evidence.
      const qId = computeStockQuarantineDocId("branch_surat_01", "pp_b1");
      expect(savedDocs[`unmatched_petpooja_stock/${qId}`]).toBeDefined();
      expect(savedDocs[`unmatched_petpooja_stock/${qId}`]?.inStock).toBe(false);
      expect(savedDocs[`unmatched_petpooja_stock/${qId}`]?.status).toBe("needs_review");
    });

    it("fails CLOSED on the stock verb for every value outside the on-whitelist on linked canonical product", async () => {
      // The vendor documents the Item On/Off Webhook as carrying "the item stock
      // status (in-stock or out-of-stock)" but documents NO value encoding for it
      // - while its Push Menu payload uses "2" for all 166 items (see the
      // in_stock census in the reference doc section 18.1). This verb is the
      // AUTHORITATIVE stock channel, and before this test only in_stock: 0 was
      // pinned, so the mapping for every other value was unspecified.
      //
      // Pin it: ONLY explicit 1 / "1" / true mean in stock and explicit
      // 0 / "0" / false mean out-of-stock. Unknown ("ON") or omitted values make
      // no stock assertion, so they keep the current state instead of being
      // mass-86'd (same keep-state rule as "2" / Do Not Track below).
      const cases: Array<[unknown, boolean]> = [
        [1, true],
        ["1", true],
        [true, true],
        [0, false],
        ["0", false],
        [false, false],
        ["2", true], // "Do Not Track" — no stock assertion, keep current state
        // §22: 2 = Do Not Track. The vendor makes no assertion, so the item
        // keeps its current state (true here) instead of being mass-86'd.
        [2, true],
        ["ON", true], // unknown encoding — no stock assertion, keep current state
        [undefined, true], // omitted — keep current state
      ];

      for (const [in_stock, expected] of cases) {
        for (const key of Object.keys(savedDocs)) delete savedDocs[key];
        savedDocs["branches/branch_surat_01"] = { petpoojaStoreId: "PP_SURAT_01" };
        savedDocs["products/prod_branch_surat_01_pp_b1"] = {
          id: "prod_branch_surat_01_pp_b1",
          branchId: "branch_surat_01",
          petpoojaItemId: "pp_b1",
          inStock: true,
        };

        await handlePetpoojaStockWebhook(
          {
            rest_id: "PP_SURAT_01",
            item_id: "pp_b1",
            in_stock,
          } as any,
          { authenticated: true }
        );
        expect(
          savedDocs["products/prod_branch_surat_01_pp_b1"]?.inStock,
          `in_stock=${String(in_stock)} must resolve to inStock=${expected}`
        ).toBe(expected);
      }
    });

    it("pushes stock toggle to Petpooja API successfully", async () => {
      const res = await pushItemStockToPetpooja("branch_surat_01", "pp_b1", true);
      expect(res).toBe(true);
    });

    it("refuses the stock push for an UNLINKED branch without touching the vendor", async () => {
      // Consumer-scope guard on the OUTBOUND management surface. In live mode
      // (mock off) the push resolves the branch's linked outlet from
      // branches/{id}.petpoojaStoreId and REFUSES when there is none
      // (item86ingSync.ts:148-159). Refusing BEFORE any network call is the
      // point: a toggle sent to a wrong-but-valid outlet SUCCEEDS remotely and
      // 86s someone else's item silently (the Loop 6 note at :118-122), so a
      // success return here would be a fabricated stock change.
      // No branch doc is seeded, so the lookup finds no petpoojaStoreId.
      config.mock.petpoojaPos = false;
      const fetchSpy = vi.fn(async () => {
        throw new Error("the outbound push must not reach the vendor for an unlinked branch");
      });
      vi.stubGlobal("fetch", fetchSpy);
      try {
        const res = await pushItemStockToPetpooja("branch_unlinked", "pp_b1", true);
        expect(res).toBe(false);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("refuses the stock push outright when a declared-production process has the POS mock active", async () => {
      // ZERO-MOCK runtime guard (env.ts:267-273). The boot assert alone is not
      // enough because config.mock is a plain mutable object, so the push
      // re-checks at its own boundary. Without this, the mock branch at
      // item86ingSync.ts:112-115 returns TRUE for a toggle it never sent -
      // reporting success to staff for a stock change the POS never received.
      const prevEnv = process.env.BURGONOMICS_ENV;
      config.mock.petpoojaPos = true; // the mock branch would otherwise "succeed"
      process.env.BURGONOMICS_ENV = "production";
      try {
        await expect(
          pushItemStockToPetpooja("branch_surat_01", "pp_b1", true)
        ).rejects.toThrow(/MOCK_PETPOOJA_POS is active in production/);
      } finally {
        if (prevEnv === undefined) delete process.env.BURGONOMICS_ENV;
        else process.env.BURGONOMICS_ENV = prevEnv;
      }
    });

    it("handles full menu webhook synchronization", async () => {
      const res = await handlePetpoojaMenuWebhook({
        rest_id: "branch_surat_01",
      });
      expect(res.success).toBe(true);
      expect(res.itemCount).toBe(4);
    });

    it("resolves a menu PUSH's outlet code from restaurants[].details.menusharingcode", () => {
      // The dashboard's "API Menu" push nests the code — reading only a
      // top-level rest_id made every real push throw "Missing rest_id" and
      // answer 400, and made the audit row for a refused push name no outlet.
      expect(
        extractMenuRestId({
          restaurants: [{ restaurantid: "5439", details: { menusharingcode: "31z58ciw0h" } }],
        })
      ).toBe("31z58ciw0h");
    });

    it.each([
      ["details.menusharingcode", { details: { menusharingcode: "31z58ciw0h" } }],
      ["details.menu_sharing_code", { details: { menu_sharing_code: "31z58ciw0h" } }],
      ["details.restID", { details: { restID: "31z58ciw0h" } }],
      ["flattened menusharingcode without details", { menusharingcode: "31z58ciw0h" }],
      ["flattened menusharingcode with empty details", { details: {}, menusharingcode: "31z58ciw0h" }],
    ])("resolves a menu PUSH's outlet code from %s", (_shape, restaurant) => {
      // Flattened pushes are a fallback, not a reason to require details.
      expect(extractMenuRestId({ restaurants: [restaurant] })).toBe("31z58ciw0h");
    });

    it.each([
      ["details.menusharingcode", {
        details: { menusharingcode: "primary_code", menu_sharing_code: "underscored_code", restID: "alias_code" },
        menusharingcode: "flattened_code",
      }, "primary_code"],
      ["details.menu_sharing_code", {
        details: { menu_sharing_code: "underscored_code", restID: "alias_code" },
        menusharingcode: "flattened_code",
      }, "underscored_code"],
      ["details.restID", {
        details: { restID: "alias_code" },
        menusharingcode: "flattened_code",
      }, "alias_code"],
    ])("prefers %s over the remaining push-code fallbacks", (_shape, restaurant, expected) => {
      // Conflicting spellings must keep the source's order — not whichever
      // property a vendor happens to send first.
      expect(extractMenuRestId({ restaurants: [restaurant] })).toBe(expected);
    });

    it("prefers an explicit top-level rest_id over all push-code spellings", () => {
      expect(
        extractMenuRestId({
          rest_id: "explicit_code",
          restaurants: [{
            details: { menusharingcode: "primary_code", menu_sharing_code: "underscored_code", restID: "alias_code" },
            menusharingcode: "flattened_code",
          }],
        })
      ).toBe("explicit_code");
    });

    it.each([
      ["keeps the first value even when a later entry has a nested code", [
        { menusharingcode: "first_code" },
        { details: { menusharingcode: "later_code" } },
      ]],
      ["skips an entry without a sharing code", [
        { restaurantid: "5439", details: {} },
        { details: { restID: "first_code" } },
        { details: { menusharingcode: "later_code" } },
      ]],
    ])("resolves the first restaurant entry that yields a code: %s", (_case, restaurants) => {
      expect(extractMenuRestId({ restaurants })).toBe("first_code");
    });

    it("prefers an explicit top-level rest_id over the nested push code", () => {
      expect(
        extractMenuRestId({
          rest_id: "explicit_code",
          restaurants: [{ details: { menusharingcode: "31z58ciw0h" } }],
        })
      ).toBe("explicit_code");
    });

    it("falls back to the numeric restaurantid only as a last resort", () => {
      expect(
        extractMenuRestId({ restaurants: [{ restaurantid: "5439", details: {} }] })
      ).toBe("5439");
      expect(extractMenuRestId({ restaurants: [{ details: {} }] })).toBeNull();
    });
  });

  describe("pushOrderToPetpooja & handlePetpoojaWebhook", () => {
    it("pushes order KOT to Petpooja and marks order synced", async () => {
      const success = await pushOrderToPetpooja("order_test_999");
      expect(success).toBe(true);
      expect(savedDocs["orders/order_test_999"]?.petpoojaStatus).toBe("synced");
      // Finding 5: A mock or relay push sets kotPushedAt, but does not manufacture kotPrinted!
      expect(savedDocs["orders/order_test_999"]?.kotPrinted).toBeUndefined();
      expect(savedDocs["orders/order_test_999"]?.kotPushedAt).toBeDefined();
      expect(savedDocs["orders/order_test_999"]?.petpoojaMock).toBe(true);
    });

    it("processes webhook food ready status update", async () => {
      savedDocs["branches/branch_ahmedabad_1"] = { petpoojaStoreId: "PP_AHM_01" };
      savedDocs["orders/order_test_999"] = {
        id: "order_test_999",
        branchId: "branch_ahmedabad_1",
        status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
        payment: { razorpayPaymentId: "pay_test_123" },
        pricing: { grandTotal: 250 },
      };
      await handlePetpoojaWebhook(
        {
          restID: "PP_AHM_01",
          order_id: "order_test_999",
          status: "FOOD_READY",
        },
        { authenticated: true }
      );
      expect(savedDocs["orders/order_test_999"]?.status).toMatchObject({
        code: "READY_FOR_PICKUP",
        kind: "in_progress",
      });

      expect(savedDocs["orders/order_test_999"]?.petpoojaKitchenStatus).toBe("FOOD_READY");
    });

    it("processes webhook numeric 5 (food ready) status update", async () => {
      savedDocs["branches/branch_ahmedabad_1"] = { petpoojaStoreId: "PP_AHM_01" };
      savedDocs["orders/order_test_999"] = {
        id: "order_test_999",
        branchId: "branch_ahmedabad_1",
        status: { code: "PENDING", label: "Pending", kind: "upcoming", terminal: false },
        payment: { razorpayPaymentId: "pay_test_123" },
        pricing: { grandTotal: 250 },
      };
      await handlePetpoojaWebhook(
        {
          restID: "PP_AHM_01",
          order_id: "order_test_999",
          status: 5,
        },
        { authenticated: true }
      );

      expect(savedDocs["orders/order_test_999"]?.status).toMatchObject({
        code: "READY_FOR_PICKUP",
        kind: "in_progress",
      });
    });
  });
});
