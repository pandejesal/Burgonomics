/**
 * Regression tests for two ticket-refund defects in tickets.service.ts:
 *
 * 1. PENDING MARKER CLEARING via non-refund closes: resolveTicketNote and
 *    resolveTicket(explanation/discount_coupon) committed
 *    `pendingResolution: FieldValue.delete()` unconditionally. A ticket
 *    carrying a durable pending/settled refund marker (gateway settled but
 *    the resolution commit aborted, or outcome uncertain) could be closed
 *    as a plain note/explanation, erasing the only record of the money and
 *    recording a resolution that never mentions the refund. Non-refund
 *    closes must refuse TICKET_PENDING_REFUND_CONFLICT and keep the marker.
 *
 * 2. LEASE FENCING on marker writes: writePendingResolutionMarker was a
 *    plain unconditional merge-set. After the 2.5-minute lease expired and
 *    a successor took over (writing its own claim + marker), the original
 *    resolver's post-refund marker refresh overwrote the successor's
 *    marker with its own intent. Marker writes must be conditional on
 *    still holding the claim, like the commit/release/clear paths.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] =
        options?.merge && savedDocs[docPath] ? { ...savedDocs[docPath], ...data } : data;
    }),
    update: vi.fn(async (data: any) => {
      const docPath = `${colName}/${docId}`;
      savedDocs[docPath] = { ...(savedDocs[docPath] || {}), ...data };
    }),
  });
  const mockDb = {
    collection: (colName: string) => ({
      doc: (docId?: string) =>
        docRef(colName, docId || `mock_${Math.random().toString(36).slice(2, 8)}`),
    }),
    runTransaction: vi.fn(async (fn: any) =>
      fn({
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
      })
    ),
  };
  return { mockDb, savedDocs };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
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

vi.mock("../src/modules/payments/razorpay.service", () => ({
  autoRefund: vi.fn(async () => ({ id: "rfnd_mock_1", status: "processed" })),
}));

import { resolveTicket, resolveTicketNote } from "../src/modules/tickets/tickets.service";
import { autoRefund } from "../src/modules/payments/razorpay.service";

const TICKET = "tkt_pending_regression";
const staff = { uid: "staff_1", role: "brand_owner" };

const SETTLED_MARKER = {
  refundRequestId: "tkt_pending1",
  action: "partial_refund",
  amount: 250,
  amountRupees: 250,
  razorpayPaymentId: "pay_1",
  gatewayRefundId: "rfnd_settled_1",
  refundId: "rfnd_settled_1",
  status: "settled",
  markedAt: 1700000000000,
};

function seedTicket(extra: Record<string, any> = {}) {
  savedDocs[`support_tickets/${TICKET}`] = {
    ticketNumber: "TKT-PMR-1",
    status: "open",
    branchId: "branch_1",
    customerId: "cust_1",
    orderId: "ord_paid_1",
    timeline: [],
    pendingResolution: { ...SETTLED_MARKER },
    ...extra,
  };
  savedDocs["orders/ord_paid_1"] = { payment: { razorpayPaymentId: "pay_1" } };
}

describe("pending refund marker regressions", () => {
  beforeEach(() => {
    for (const k of Object.keys(savedDocs)) delete savedDocs[k];
    vi.mocked(autoRefund).mockReset();
    vi.mocked(autoRefund).mockImplementation(async () => ({
      id: "rfnd_mock_1",
      status: "processed",
    }));
    seedTicket();
  });

  it("resolveTicketNote refuses beside a pending refund marker and keeps it", async () => {
    await expect(
      resolveTicketNote({ ticketId: TICKET, resolution: "all good now", caller: staff })
    ).rejects.toMatchObject({ code: "TICKET_PENDING_REFUND_CONFLICT", statusCode: 409 });

    const doc = savedDocs[`support_tickets/${TICKET}`];
    expect(doc.status).toBe("open");
    expect(doc.pendingResolution).toMatchObject({
      refundRequestId: "tkt_pending1",
      status: "settled",
      gatewayRefundId: "rfnd_settled_1",
    });
    expect(doc.timeline).toEqual([]);
    expect(doc.resolution).toBeUndefined();
  });

  it("resolveTicket(explanation) refuses beside a pending refund marker and keeps it", async () => {
    await expect(
      resolveTicket({
        ticketId: TICKET,
        resolvedBy: "staff_1",
        resolvedByName: "Staff One",
        action: "explanation",
        notes: "explained verbally",
        caller: staff,
      } as any)
    ).rejects.toMatchObject({ code: "TICKET_PENDING_REFUND_CONFLICT", statusCode: 409 });

    const doc = savedDocs[`support_tickets/${TICKET}`];
    expect(doc.status).toBe("open");
    expect(doc.pendingResolution).toMatchObject({
      refundRequestId: "tkt_pending1",
      status: "settled",
    });
    expect(vi.mocked(autoRefund)).not.toHaveBeenCalled();
  });

  it("a resolver that lost its lease cannot overwrite the successor's pending marker", async () => {
    const successorClaim = { actorUid: "staff_successor", claimedAt: 1700000000000 };
    const successorMarker = {
      refundRequestId: "tkt_successor",
      action: "partial_refund",
      amount: 100,
      amountRupees: 100,
      razorpayPaymentId: "pay_1",
      gatewayRefundId: null,
      refundId: null,
      status: "pending",
      markedAt: 1700000000001,
    };
    // Mid-refund, the lease is taken over: the successor's claim and marker
    // land on the ticket while the original resolver is inside autoRefund.
    vi.mocked(autoRefund).mockImplementationOnce(async () => {
      const doc = savedDocs[`support_tickets/${TICKET}`];
      doc.resolutionClaim = { ...successorClaim };
      doc.pendingResolution = { ...successorMarker };
      return { id: "rfnd_old_settled", status: "processed", amount: 25000 };
    });
    seedTicket({ pendingResolution: undefined });
    delete savedDocs[`support_tickets/${TICKET}`].pendingResolution;

    await expect(
      resolveTicket({
        ticketId: TICKET,
        resolvedBy: "staff_1",
        resolvedByName: "Staff One",
        action: "partial_refund",
        amount: 250,
        notes: "original resolver",
        caller: staff,
      } as any)
    ).rejects.toMatchObject({ code: "TICKET_RESOLUTION_CLAIM_LOST", statusCode: 409 });

    const doc = savedDocs[`support_tickets/${TICKET}`];
    // The successor's marker and claim survive untouched: the fenced-out
    // resolver neither overwrote the marker nor released the claim.
    expect(doc.pendingResolution).toEqual(successorMarker);
    expect(doc.resolutionClaim).toEqual(successorClaim);
    expect(vi.mocked(autoRefund)).toHaveBeenCalledTimes(1);
  });
});
