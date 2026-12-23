import { describe, expect, it, vi } from "vitest";

/**
 * Dispatch-ledger crash recovery.
 *
 * The claim is written BEFORE the send and the outcome after it. A process
 * death in between leaves `outcome: "pending"`, and every retry path treats
 * any existing row as a duplicate - so that notice is suppressed forever. A
 * `pending` row older than the stale threshold is now re-claimed; a fresh
 * pending row (genuinely in flight) and any RESOLVED row stay duplicates.
 */
const h = vi.hoisted(() => {
  const store = new Map<string, any>();
  const FieldValue = { serverTimestamp: () => "TS" };
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          id,
          __path: path,
          create: async (data: any) => {
            if (store.has(path)) {
              throw Object.assign(new Error("already exists"), { code: 6 });
            }
            store.set(path, { ...data });
          },
          get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
          set: async (data: any, opts?: any) => {
            store.set(path, opts?.merge ? { ...(store.get(path) ?? {}), ...data } : data);
          },
        };
      },
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
      }),
  };
  return { store, FieldValue, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, default: { db: h.db } }));
vi.mock("firebase-admin/firestore", () => ({ FieldValue: h.FieldValue, default: { FieldValue: h.FieldValue } }));
vi.mock("firebase-functions/logger", () => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

import {
  NOTIFICATION_ATTEMPT_STALE_MS,
  claimNotificationAttempt,
  notificationAttemptId,
} from "../src/modules/tickets/supportNotifications";

const input = {
  purpose: "supportReplies" as const,
  stableId: "res_ord_1",
  targetId: "tkt_1",
  recipientUid: "cust_1",
};

describe("claimNotificationAttempt crash recovery", () => {
  it("re-claims a PENDING attempt older than the stale threshold", async () => {
    h.store.clear();
    const path = `notification_dispatch/${notificationAttemptId(input.purpose, input.stableId)}`;
    h.store.set(path, {
      outcome: "pending",
      attemptedAt: Date.now() - NOTIFICATION_ATTEMPT_STALE_MS - 60_000,
    });

    const claim = await claimNotificationAttempt(input);
    expect(claim).toBe("claimed");
    expect(h.store.get(path)?.outcome).toBe("pending");
    expect(h.store.get(path)?.reclaimedAtMs).toBeTypeOf("number");
  });

  it("refuses a FRESH pending attempt (genuinely in flight) and any resolved row", async () => {
    h.store.clear();
    const path = `notification_dispatch/${notificationAttemptId(input.purpose, input.stableId)}`;
    h.store.set(path, { outcome: "pending", attemptedAt: Date.now() - 5 * 60_000 });
    expect(await claimNotificationAttempt(input)).toBe("duplicate");

    h.store.set(path, { outcome: "sent", attemptedAt: Date.now() - 10 * 60 * 60_000 });
    expect(await claimNotificationAttempt(input)).toBe("duplicate");

    // An unreadable stamp cannot be PROVEN stale: stays a duplicate.
    h.store.set(path, { outcome: "pending", attemptedAt: { bogus: true } });
    expect(await claimNotificationAttempt(input)).toBe("duplicate");
  });
});
