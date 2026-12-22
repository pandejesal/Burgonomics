import { describe, it, expect, vi } from "vitest";

/**
 * Cross-module contract for the "order is fulfilled" vocabulary.
 *
 * WHY THIS EXISTS: DELIVERED / COMPLETED / PICKED_UP used to be hand-copied
 * into every consumer. A new fulfilled code meant editing every copy, and a
 * missed one silently refused valid orders (ratings 409, cancels refused, KOT
 * terminal guards blind). The canonical set now lives in
 * `modules/orders/orderStatus.ts` and every consumer DERIVES from it.
 *
 * This suite pins three things a refactor must not break:
 *   1. every consumer's membership is EXACTLY the pre-refactor membership —
 *      hard-coded below from the code as it stood before the consolidation, so
 *      a derivation that silently adds or drops a status fails here;
 *   2. the rateable set IS the canonical set (identity, not a copy);
 *   3. a brand-new fulfilled code flows to every consumer's derivation, and
 *      CANCELLED never becomes rateable.
 */

const { dbState } = vi.hoisted(() => ({ dbState: { db: null as any } }));

// The modules under test import singletons at module load; neither the
// datastore nor the messaging client is exercised by the vocabulary assertions
// below, so only the two entrypoints they touch are doubled.
vi.mock("../src/core/firebase", () => ({
  get db() {
    return dbState.db;
  },
  auth: {},
  messaging: {},
}));

vi.mock("firebase-admin/firestore", () => ({
  FieldValue: {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (value: unknown) => [value],
    delete: () => "MOCK_DELETE",
  },
}));

import {
  COMPLETED_STATUS_CODE_LIST,
  COMPLETED_STATUS_CODES,
} from "../src/modules/orders/orderStatus";
import { RATEABLE_STATUS_CODES, createOrderRating } from "../src/modules/orders/orderRating";
import {
  TERMINAL_CODES as CUSTOMER_CANCEL_TERMINAL_CODES,
  deriveTerminalCodes as deriveCustomerCancelTerminalCodes,
} from "../src/modules/orders/customerCancel";
import {
  CONFIRMED_OR_LATER,
  TERMINAL_ORDER_CODES,
  deriveConfirmedOrLater,
} from "../src/modules/payments/captureFulfillment";
import {
  KITCHEN_ACCEPTED_STATUSES,
  deriveKitchenAcceptedStatuses,
} from "../src/modules/payments/lateCaptureRefund";
import {
  deriveClosedOrderStatuses,
  deriveConfirmedLaterStatuses,
} from "../src/modules/payments/razorpay.service";
import {
  TERMINAL_STATUS_CODES as ORDER_PUSH_TERMINAL_CODES,
  deriveTerminalStatusCodes as deriveOrderPushTerminalStatusCodes,
} from "../src/modules/petpooja/orderPush";
import { deriveWebhookConfirmedLater } from "../src/modules/payments/webhookHandler";

/** Order-independent comparison for sets and arrays of codes. */
const sorted = (codes: Iterable<string>): string[] => [...codes].sort();

/** A fulfilled code that does not exist yet — stands in for the next one. */
const NOVEL_COMPLETED_CODE = "RETURNED_TO_STORE";
const withNovelCompletedCode = (): ReadonlySet<string> =>
  new Set<string>([...COMPLETED_STATUS_CODES, NOVEL_COMPLETED_CODE]);

// ── Pre-refactor memberships, verbatim from the hand-copied lists ────────────
// orderRating.ts:  new Set(["DELIVERED", "COMPLETED", "PICKED_UP"])
const PRE_REFACTOR_RATEABLE = ["COMPLETED", "DELIVERED", "PICKED_UP"];
// customerCancel.ts: ["CANCELLED", "DELIVERED", "COMPLETED", "PICKED_UP",
//                     "REFUNDED", "FAILED"]
const PRE_REFACTOR_CUSTOMER_CANCEL_TERMINAL = [
  "CANCELLED",
  "COMPLETED",
  "DELIVERED",
  "FAILED",
  "PICKED_UP",
  "REFUNDED",
];
// captureFulfillment.ts: the no-sale family includes the legacy US spelling
// CANCELED alongside CANCELLED/REFUNDED.
const PRE_REFACTOR_CAPTURE_TERMINAL = ["CANCELED", "CANCELLED", "REFUNDED"];
// captureFulfillment.ts: new Set(["CONFIRMED", "PREPARING", "READY",
//   "READY_FOR_PICKUP", "READY_TO_SERVE", "OUT_FOR_DELIVERY", "IN_TRANSIT",
//   "DELIVERED", "COMPLETED", "PICKED_UP", "CANCELLED", "CANCELED",
//   "REFUNDED"])
const PRE_REFACTOR_CONFIRMED_OR_LATER = [
  "CANCELED",
  "CANCELLED",
  "COMPLETED",
  "CONFIRMED",
  "DELIVERED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "PICKED_UP",
  "PREPARING",
  "READY",
  "READY_FOR_PICKUP",
  "READY_TO_SERVE",
  "REFUNDED",
];
// lateCaptureRefund.ts: new Set(["ACCEPTED", "PREPARING", "READY",
//   "READY_FOR_PICKUP", "READY_TO_SERVE", "PICKED_UP", "OUT_FOR_DELIVERY",
//   "IN_TRANSIT", "DELIVERED", "COMPLETED"])
const PRE_REFACTOR_KITCHEN_ACCEPTED = [
  "ACCEPTED",
  "COMPLETED",
  "DELIVERED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "PICKED_UP",
  "PREPARING",
  "READY",
  "READY_FOR_PICKUP",
  "READY_TO_SERVE",
];
// orderPush.ts: new Set(["CANCELLED", "CANCELED", "DELIVERED", "COMPLETED",
//                        "PICKED_UP"])
const PRE_REFACTOR_ORDER_PUSH_TERMINAL = [
  "CANCELED",
  "CANCELLED",
  "COMPLETED",
  "DELIVERED",
  "PICKED_UP",
];
// razorpay.service.ts: new Set(["CANCELLED", "CANCELED", "REFUNDED",
//                               "DELIVERED", "COMPLETED", "PICKED_UP"])
const PRE_REFACTOR_RAZORPAY_CLOSED = [
  "CANCELED",
  "CANCELLED",
  "COMPLETED",
  "DELIVERED",
  "PICKED_UP",
  "REFUNDED",
];
// razorpay.service.ts: new Set(["PREPARING", "READY", "READY_FOR_PICKUP",
//   "READY_TO_SERVE", "OUT_FOR_DELIVERY", "IN_TRANSIT", "DELIVERED",
//   "COMPLETED", "PICKED_UP", "CANCELLED", "CANCELED", "REFUNDED"])
const PRE_REFACTOR_RAZORPAY_CONFIRMED_LATER = [
  "CANCELED",
  "CANCELLED",
  "COMPLETED",
  "DELIVERED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "PICKED_UP",
  "PREPARING",
  "READY",
  "READY_FOR_PICKUP",
  "READY_TO_SERVE",
  "REFUNDED",
];
// webhookHandler.ts WH_CONFIRMED_LATER: new Set(["PREPARING", "READY",
//   "READY_FOR_PICKUP", "READY_TO_SERVE", "OUT_FOR_DELIVERY", "IN_TRANSIT",
//   "DELIVERED", "COMPLETED", "PICKED_UP", "CANCELLED", "CANCELED",
//   "REFUNDED"])
const PRE_REFACTOR_WEBHOOK_CONFIRMED_LATER = [
  "CANCELED",
  "CANCELLED",
  "COMPLETED",
  "DELIVERED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "PICKED_UP",
  "PREPARING",
  "READY",
  "READY_FOR_PICKUP",
  "READY_TO_SERVE",
  "REFUNDED",
];

describe("canonical completed-status vocabulary", () => {
  it("is the delivered/completed/picked-up family and nothing else", () => {
    expect(sorted(COMPLETED_STATUS_CODES)).toEqual(["COMPLETED", "DELIVERED", "PICKED_UP"]);
    // The array form must agree with the set form, or derivations seeded from
    // one would diverge from checks made against the other.
    expect(sorted(COMPLETED_STATUS_CODE_LIST)).toEqual(sorted(COMPLETED_STATUS_CODES));
  });

  it("contains no cancellation/refund end state", () => {
    for (const code of ["CANCELLED", "CANCELED", "REFUNDED", "FAILED"]) {
      expect(COMPLETED_STATUS_CODES.has(code)).toBe(false);
    }
  });
});

describe("consumer memberships are unchanged by the derivation", () => {
  it("orderRating.RATEABLE_STATUS_CODES", () => {
    expect(sorted(RATEABLE_STATUS_CODES)).toEqual(PRE_REFACTOR_RATEABLE);
  });

  it("customerCancel.TERMINAL_CODES", () => {
    expect(sorted(CUSTOMER_CANCEL_TERMINAL_CODES)).toEqual(
      PRE_REFACTOR_CUSTOMER_CANCEL_TERMINAL
    );
  });

  it("captureFulfillment.TERMINAL_ORDER_CODES (the no-sale family, not this one)", () => {
    expect(sorted(TERMINAL_ORDER_CODES)).toEqual(PRE_REFACTOR_CAPTURE_TERMINAL);
  });

  it("captureFulfillment.CONFIRMED_OR_LATER", () => {
    expect(sorted(CONFIRMED_OR_LATER)).toEqual(PRE_REFACTOR_CONFIRMED_OR_LATER);
  });

  it("lateCaptureRefund.KITCHEN_ACCEPTED_STATUSES", () => {
    expect(sorted(KITCHEN_ACCEPTED_STATUSES)).toEqual(PRE_REFACTOR_KITCHEN_ACCEPTED);
  });

  it("orderPush.TERMINAL_STATUS_CODES", () => {
    expect(sorted(ORDER_PUSH_TERMINAL_CODES)).toEqual(PRE_REFACTOR_ORDER_PUSH_TERMINAL);
  });

  it("razorpay.CLOSED_ORDER_STATUSES", () => {
    expect(sorted(deriveClosedOrderStatuses())).toEqual(PRE_REFACTOR_RAZORPAY_CLOSED);
  });

  it("razorpay.CONFIRMED_LATER_STATUSES", () => {
    expect(sorted(deriveConfirmedLaterStatuses())).toEqual(
      PRE_REFACTOR_RAZORPAY_CONFIRMED_LATER
    );
  });

  it("webhookHandler.WH_CONFIRMED_LATER", () => {
    expect(sorted(deriveWebhookConfirmedLater())).toEqual(
      PRE_REFACTOR_WEBHOOK_CONFIRMED_LATER
    );
  });
});

describe("the rateable set is the canonical set itself", () => {
  it("is the same object, so it cannot drift by being re-listed", () => {
    // Identity is the whole contract: a copy would satisfy membership checks
    // today but silently omit the next fulfilled code added upstream.
    expect(RATEABLE_STATUS_CODES).toBe(COMPLETED_STATUS_CODES);
    expect(RATEABLE_STATUS_CODES.has("CANCELLED")).toBe(false);
  });

  it("refuses a CANCELLED order through the real rating service", async () => {
    dbState.db = ratingDb({ customerId: "uid_1", status: { code: "CANCELLED" } });
    await expect(
      createOrderRating({ orderId: "ord_rate_1", uid: "uid_1", stars: 5 })
    ).rejects.toMatchObject({ code: "ORDER_NOT_RATEABLE", statusCode: 409 });
  });

  it("still rates a DELIVERED order (control for the refusal above)", async () => {
    dbState.db = ratingDb({ customerId: "uid_1", status: { code: "DELIVERED" } });
    const result = await createOrderRating({ orderId: "ord_rate_1", uid: "uid_1", stars: 5 });
    expect(result.created).toBe(true);
    expect(result.rating.orderId).toBe("ord_rate_1");
  });
});

describe("a new fulfilled code reaches every consumer", () => {
  const completedCodes = withNovelCompletedCode();

  it("each derivation carries the new code", () => {
    expect(deriveCustomerCancelTerminalCodes(completedCodes)).toContain(NOVEL_COMPLETED_CODE);
    expect(deriveOrderPushTerminalStatusCodes(completedCodes).has(NOVEL_COMPLETED_CODE)).toBe(true);
    expect(deriveConfirmedOrLater(completedCodes).has(NOVEL_COMPLETED_CODE)).toBe(true);
    expect(deriveKitchenAcceptedStatuses(completedCodes).has(NOVEL_COMPLETED_CODE)).toBe(true);
    expect(deriveClosedOrderStatuses(completedCodes).has(NOVEL_COMPLETED_CODE)).toBe(true);
    expect(deriveConfirmedLaterStatuses(completedCodes).has(NOVEL_COMPLETED_CODE)).toBe(true);
    expect(deriveWebhookConfirmedLater(completedCodes).has(NOVEL_COMPLETED_CODE)).toBe(true);
  });
});

/**
 * Minimal in-memory `orders` + `order_ratings` double for one rating attempt.
 * Keeps the rating-service assertions above behavioural (the real predicate
 * runs) without spinning a full Firestore fixture.
 */
function ratingDb(orderData: Record<string, any>) {
  const docs = new Map<string, any>([["orders/ord_rate_1", orderData]]);
  const ref = (path: string) => ({
    get: async () => ({ exists: docs.has(path), data: () => docs.get(path) }),
    set: async (data: any) => {
      docs.set(path, data);
    },
  });
  return {
    collection: (name: string) => ({ doc: (id: string) => ref(`${name}/${id}`) }),
    runTransaction: async (fn: (tx: any) => Promise<any>) =>
      fn({
        get: async (target: any) => target.get(),
        set: (target: any, data: any) => {
          void target.set(data);
        },
      }),
  };
}
