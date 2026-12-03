import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH lane, finding 1.
 *
 * `dispatchFCM` used to report `successCount > 0 || inboxPersisted === true` for
 * customer sends, so a dead transport with a persisted inbox row looked like a
 * delivered push to every caller that gated retries/telemetry on the boolean.
 *
 * The fix keeps the boolean but makes it DELIVERY truth, and exposes the inbox
 * fallback separately through `dispatchFCMWithReport`.
 *
 * HONESTY LIMIT: the core multicast primitive is mocked (its own no-devices
 * state is proven against the real client in
 * notifications.dispatch-zero-devices.test.ts); no FCM call leaves this file.
 */
const h = vi.hoisted(() => ({
  sendMulticastFcm: vi.fn(),
  sendFcmMessage: vi.fn(),
  getUnreadCount: vi.fn(async () => 0),
}));

vi.mock("../src/core/firebase", () => ({ db: {}, messaging: {} }));
vi.mock("firebase-admin", () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => "UNIT_TIMESTAMP",
      increment: (n: number) => n,
      delete: () => "DELETE",
    },
  },
}));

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
vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendMulticastFcm: h.sendMulticastFcm,
  sendFcmMessage: h.sendFcmMessage,
  getUnreadCount: h.getUnreadCount,
  pushToCustomer: vi.fn(),
  writeCustomerInboxDoc: vi.fn(),
  persistInboxDoc: vi.fn(async () => ({ ref: "unit_ref", persisted: true })),
  updateInboxDelivery: vi.fn(async () => undefined),
  FCM_SEND_TIMEOUT_MS: 10_000,
}));

import { dispatchFCM, dispatchFCMWithReport } from "../src/modules/notifications/fcm.service";

const params = () => ({
  token: "tok_customer_1",
  recipientUid: "cust_1",
  title: "Order Confirmed!",
  body: "We have your order.",
  purpose: "orderUpdates" as const,
  actor: { trusted: true },
});

beforeEach(() => {
  vi.clearAllMocks();
  h.getUnreadCount.mockResolvedValue(0);
});

describe("dispatchFCM reports delivery, never inbox persistence", () => {
  it("a failed transport with a persisted inbox row is NOT delivery", async () => {
    h.sendMulticastFcm.mockResolvedValueOnce({
      successCount: 0,
      failureCount: 1,
      prunedTokens: [],
      inboxRef: "inbox_n1",
      inboxPersisted: true,
    });

    const delivered = await dispatchFCM(params());

    expect(delivered).toBe(false);
  });

  it("keeps the inbox-fallback signal available SEPARATELY from delivery", async () => {
    h.sendMulticastFcm.mockResolvedValueOnce({
      successCount: 0,
      failureCount: 1,
      prunedTokens: [],
      inboxRef: "inbox_n1",
      inboxPersisted: true,
    });

    const report = await dispatchFCMWithReport(params());

    expect(report.delivered).toBe(false);
    expect(report.inboxPersisted).toBe(true);
    expect(report.inboxRef).toBe("inbox_n1");
    expect(report.failureCount).toBe(1);
  });

  it("a transport success is delivery", async () => {
    h.sendMulticastFcm.mockResolvedValueOnce({
      successCount: 1,
      failureCount: 0,
      prunedTokens: [],
      inboxRef: "inbox_n2",
      inboxPersisted: true,
    });

    const report = await dispatchFCMWithReport(params());

    expect(report.delivered).toBe(true);
    expect(report.successCount).toBe(1);
    expect(report.inboxPersisted).toBe(true);
  });

  it("a recipient with zero device tokens reports no delivery and still routes the inbox write", async () => {
    h.sendMulticastFcm.mockResolvedValueOnce({
      successCount: 0,
      failureCount: 0,
      prunedTokens: [],
      inboxRef: "inbox_n3",
      inboxPersisted: true,
    });

    const report = await dispatchFCMWithReport({ ...params(), token: undefined });

    expect(report.delivered).toBe(false);
    expect(report.inboxPersisted).toBe(true);
    // The zero-token path still hands the recipient to the shared primitive so
    // the delivery state (`no_devices`) and the inbox row are recorded.
    expect(h.sendMulticastFcm).toHaveBeenCalledTimes(1);
    expect(h.sendMulticastFcm.mock.calls[0][0]).toEqual([]);
    expect(h.sendMulticastFcm.mock.calls[0][2]).toBe("cust_1");
  });

  it("staff topic sends still report transport truth only", async () => {
    h.sendFcmMessage.mockResolvedValueOnce(false);

    const delivered = await dispatchFCM({
      topic: "branch_branch_a_orders",
      title: "New KOT",
      body: "Order received",
      purpose: "operational",
      actor: { trusted: true },
    });

    expect(delivered).toBe(false);
    expect(h.sendMulticastFcm).not.toHaveBeenCalled();
  });
});
