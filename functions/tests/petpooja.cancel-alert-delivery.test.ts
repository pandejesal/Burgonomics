import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * NOTIFICATION-TRUTH lane, finding 5.
 *
 * `alertCancelUndelivered` discarded the `dispatchFCM` result: the branch alert
 * could reach nobody and the only trace was a snapshot about the POS cancel, not
 * about the silent page. The false case now warns AND leaves a second, explicit
 * operator-visible snapshot.
 */
const h = vi.hoisted(() => ({
  dispatchFCM: vi.fn(),
  warn: vi.fn(),
  snapshots: [] as any[],
}));

vi.mock("firebase-functions/logger", () => ({
  warn: h.warn,
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  log: vi.fn(),
}));

vi.mock("../src/modules/notifications/fcm.service", () => ({
  dispatchFCM: h.dispatchFCM,
  dispatchFCMWithReport: vi.fn(),
}));

vi.mock("../src/core/errors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/errors")>()),
  captureErrorSnapshot: vi.fn(async (snapshot: any) => {
    h.snapshots.push(snapshot);
    return "mock_snapshot";
  }),
}));

vi.mock("../src/core/firebase", () => ({ db: {}, auth: {}, messaging: {} }));
vi.mock("firebase-admin", () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => "SERVER_TS",
      increment: (n: number) => n,
      delete: () => "DELETE",
    },
  },
}));

import { alertCancelUndelivered } from "../src/modules/petpooja/orderCancel";

beforeEach(() => {
  h.snapshots.length = 0;
  h.dispatchFCM.mockReset();
  h.warn.mockClear();
});

describe("alertCancelUndelivered", () => {
  it("warns and records a second snapshot when the branch alert reaches nobody", async () => {
    h.dispatchFCM.mockResolvedValueOnce(false);

    await alertCancelUndelivered("ord_cancel_truth", "branch_a", "gateway 503");

    // The pre-existing POS-cancel snapshot is untouched.
    expect(
      h.snapshots.some((snapshot) =>
        String(snapshot.message).includes("POS cancel could not be delivered for order ord_cancel_truth")
      )
    ).toBe(true);
    // The silent page is now its own row.
    const undelivered = h.snapshots.find((snapshot) =>
      String(snapshot.message).includes("POS cancel alert for order ord_cancel_truth reached no device")
    );
    expect(undelivered).toBeDefined();
    expect(undelivered?.severity).toBe("high");
    expect(h.warn).toHaveBeenCalledWith(
      expect.stringContaining("reported no delivery")
    );
  });

  it("does not add the undelivered snapshot when the alert was delivered", async () => {
    h.dispatchFCM.mockResolvedValueOnce(true);

    await alertCancelUndelivered("ord_cancel_ok", "branch_a", "gateway 503");

    expect(
      h.snapshots.some((snapshot) =>
        String(snapshot.message).includes("POS cancel alert for order ord_cancel_ok reached no device")
      )
    ).toBe(false);
  });
});
