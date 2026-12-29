import { describe, expect, it } from "vitest";
import { formatPetpoojaOrderPayload } from "../src/modules/petpooja/orderPush";

const CAPTURED_TAXES = [
  { id: "3928", name: "CGST", rate: 2.5 },
  { id: "3929", name: "SGST", rate: 2.5 },
];

const capturedBranch = () => ({
  id: "branch_surat_01",
  petpoojaStoreId: "PP_SURAT_01",
  petpoojaTaxes: CAPTURED_TAXES,
});

function baseOrder(items: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return {
    id: "ord_item_notes_1",
    branchId: "branch_surat_01",
    fulfillmentType: "DELIVERY",
    paymentMethod: "COD",
    customerName: "Aarav Mehta",
    customerPhone: "+919825100001",
    items,
    pricing: {
      subtotal: 200,
      foodSubtotal: 200,
      gst: 0,
      deliveryFee: 0,
      packagingFee: 0,
      discount: 0,
      grandTotal: 200,
    },
    ...extra,
  };
}

function orderDescription(order: Record<string, unknown>): string {
  const payload = formatPetpoojaOrderPayload(
    order,
    capturedBranch(),
    "PP_SURAT_01",
    "branch_surat_01",
    "ord_item_notes_1"
  ) as any;
  return payload.orderinfo.OrderInfo.Order.details.description as string;
}

describe("orderPush order-level description mirrors item-level notes", () => {
  it("leaves Order.description byte-identical to before when no item has notes/instructions", () => {
    const items = [
      { id: "l1", petpoojaItemId: "101", name: "Paneer Wrap", price: 100, quantity: 2 },
      {
        id: "l2",
        petpoojaItemId: "102",
        name: "Fries",
        price: 50,
        quantity: 1,
        notes: "   ",
        fulfillmentInstructions: "",
      },
    ];
    expect(orderDescription(baseOrder(items))).toBe("");
    expect(orderDescription(baseOrder(items, { notes: "Leave at gate" }))).toBe("Leave at gate");
    expect(
      orderDescription(
        baseOrder(items, {
          fulfillmentInstructions: "Ring bell",
          notes: "No cutlery",
          specialInstructions: "Extra napkins",
        })
      )
    ).toBe("Ring bell; No cutlery; Extra napkins");
  });

  it("appends <qty>x <itemName>: <note> for item notes / fulfillmentInstructions and keeps line description", () => {
    const items = [
      {
        id: "l1",
        petpoojaItemId: "101",
        name: "Paneer Wrap",
        price: 100,
        quantity: 2,
        notes: "extra spicy",
      },
      {
        id: "l2",
        petpoojaItemId: "102",
        name: "Masala Coke",
        price: 50,
        quantity: 1,
        fulfillmentInstructions: "no ice",
      },
    ];
    const payload = formatPetpoojaOrderPayload(
      baseOrder(items, { notes: "Ring bell" }),
      capturedBranch(),
      "PP_SURAT_01",
      "branch_surat_01",
      "ord_item_notes_1"
    ) as any;
    const desc = payload.orderinfo.OrderInfo.Order.details.description as string;
    expect(desc).toContain("extra spicy");
    expect(desc).toContain("Paneer Wrap");
    expect(desc).toBe("Ring bell; 2x Paneer Wrap: extra spicy; 1x Masala Coke: no ice");
    // Backwards-compat: OrderItem.details keeps its line description too.
    expect(payload.orderinfo.OrderInfo.OrderItem.details[0].description).toBe("extra spicy");
  });

  it("keeps order-level notes in full and bounds total description when item notes are huge", () => {
    const longOrderNote = "O".repeat(495);
    const longItemNote = "very extra spicy with lots of detail ".repeat(40);
    const desc = orderDescription(
      baseOrder(
        [
          {
            id: "l1",
            petpoojaItemId: "101",
            name: "Paneer Wrap",
            price: 100,
            quantity: 2,
            notes: longItemNote,
          },
        ],
        { notes: longOrderNote }
      )
    );
    // Order-level joinPrintedInstructions cap is PRINTED_TEXT_MAX (500); our
    // appended block never cuts into the order-level portion.
    expect(desc.startsWith(longOrderNote)).toBe(true);
    expect(desc.slice(longOrderNote.length)).toContain("2x Paneer Wrap: ");
    expect(desc).toContain("very extra spicy");
    expect([...desc].length).toBeLessThanOrEqual(1000);
  });

  it("does not duplicate an item note already present in order-level instructions", () => {
    expect(
      orderDescription(
        baseOrder(
          [
            {
              id: "l1",
              petpoojaItemId: "101",
              name: "Paneer Wrap",
              price: 100,
              quantity: 2,
              notes: "no onion",
            },
          ],
          { fulfillmentInstructions: "No onion", notes: "extra spicy" }
        )
      )
    ).toBe("No onion; extra spicy");

    // A different item note still appends while the duplicate part is dropped.
    expect(
      orderDescription(
        baseOrder(
          [
            {
              id: "l1",
              petpoojaItemId: "101",
              name: "Paneer Wrap",
              price: 100,
              quantity: 2,
              notes: "No onion",
              specialInstructions: "cut in half",
            },
          ],
          { notes: "No onion" }
        )
      )
    ).toBe("No onion; 2x Paneer Wrap: cut in half");
  });
});
