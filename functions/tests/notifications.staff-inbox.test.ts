/**
 * STAFF-INBOX lane: the partner notification bell reads
 * `users/{uid}/notifications`, but the send gate classified every
 * `purpose: "operational"` send as `kind: "staff"` with `writesInbox: false`,
 * so the staff tray was empty by construction while pushes went out.
 *
 * Contract under test:
 *  - a DIRECT staff send (concrete, server-resolved recipient uid, no topic)
 *    persists exactly ONE inbox row under the RECIPIENT's uid, in the same
 *    document shape the customer path writes;
 *  - a TOPIC broadcast persists none (unknown recipient set — no fan-out, and
 *    it must never be able to touch arbitrary inboxes);
 *  - a staff send without a recipient uid persists none;
 *  - delivery truth stays the transport result and is never conflated with the
 *    inbox row;
 *  - a failed inbox write does not withhold the push and is reported
 *    (`inboxPersisted: false`), never smoothed into a success.
 *
 * Hermetic: the Firestore/messaging boundary is faked in memory. No network,
 * no emulator, no device.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const inbox = new Map<string, any>();
  const writes: Array<{ path: string; doc: any }> = [];
  const updates: Array<{ path: string; patch: any }> = [];
  const events: string[] = [];
  // device_tokens ledger the pre-send ownership re-proof reads.
  const ledger = new Map<string, string>();
  const pruned: string[] = [];
  let failInboxWrite = false;
  let sendThrows = false;
  let sendErrorCode = "messaging/internal";
  let unreadCount = 0;
  let usersTouched = 0;
  let inboxAttempts = 0;

  const db = {
    collection(name: string) {
      if (name === "device_tokens") {
        return {
          doc(token: string) {
            return {
              get: async () => ({
                exists: ledger.has(token),
                data: () => ({ userId: ledger.get(token) }),
              }),
              delete: async () => {
                ledger.delete(token);
                pruned.push(token);
              },
            };
          },
        };
      }
      if (name !== "users") throw new Error(`unexpected collection: ${name}`);
      return {
        doc(uid: string) {
          return {
            get: async () => ({ exists: true, data: () => ({ fcmTokens: [] }) }),
            update: async () => undefined,
            collection(sub: string) {
              if (sub !== "notifications") throw new Error(`unexpected subcollection: ${sub}`);
              return {
                doc(ref: string) {
                  const path = `users/${uid}/notifications/${ref}`;
                  return {
                    set: async (doc: any) => {
                      inboxAttempts++;
                      if (failInboxWrite) throw new Error("unit inbox unavailable");
                      events.push("inbox:set");
                      inbox.set(path, doc);
                      writes.push({ path, doc });
                    },
                    update: async (patch: any) => {
                      events.push("inbox:update");
                      updates.push({ path, patch });
                      inbox.set(path, { ...(inbox.get(path) || {}), ...patch });
                    },
                  };
                },
                where: (_field: string, _op: string, _value: unknown) => ({
                  limit: (_n: number) => ({
                    get: async () => {
                      usersTouched++;
                      events.push("inbox:count");
                      return {
                        size: unreadCount,
                        docs: Array.from({ length: unreadCount }, (_, i) => ({ id: `u${i}` })),
                      };
                    },
                  }),
                }),
              };
            },
          };
        },
      };
    },
    getAll: async (...refs: any[]) => refs.map((ref: any) => ({ id: ref.id, exists: false })),
  };

  const send = vi.fn(async () => {
    events.push("fcm");
    if (sendThrows) {
      throw Object.assign(new Error("unit transport down"), { code: sendErrorCode });
    }
    return "projects/unit/messages/1";
  });

  return {
    inbox,
    writes,
    updates,
    events,
    ledger,
    pruned,
    db,
    send,
    reset() {
      failInboxWrite = false;
      sendThrows = false;
      sendErrorCode = "messaging/internal";
      unreadCount = 0;
      usersTouched = 0;
      inboxAttempts = 0;
    },
    setFailInboxWrite(value: boolean) {
      failInboxWrite = value;
    },
    setSendThrows(value: boolean) {
      sendThrows = value;
    },
    setSendErrorCode(value: string) {
      sendErrorCode = value;
    },
    setUnreadCount(value: number) {
      unreadCount = value;
    },
    usersTouched: () => usersTouched,
    inboxAttempts: () => inboxAttempts,
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, messaging: { send: h.send } }));
vi.mock("firebase-admin", () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => "UNIT_TIMESTAMP",
      arrayRemove: (...tokens: string[]) => ({ remove: tokens }),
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

import { dispatchFCM, dispatchFCMWithReport } from "../src/modules/notifications/fcm.service";
import { resolveSend } from "../src/modules/notifications/sendGate";

const STAFF_UID = "unit_staff_uid";
const CALLER_UID = "unit_caller_uid";
const STAFF_TOKEN = "unit_staff_token_0123456789";

const directStaffParams = () => ({
  token: STAFF_TOKEN,
  recipientUid: STAFF_UID,
  title: "Paid order waiting for Petpooja",
  body: "Order #a1b2c3 was paid 4 min ago but it has no POS acceptance.",
  data: { type: "pos_pending_alert", orderId: "ord_1", branchId: "branch_1" },
  purpose: "operational" as const,
  // The caller is a DIFFERENT staff member: the row must land on the
  // recipient's uid, never the actor's.
  actor: { uid: CALLER_UID, role: "branch_owner", trusted: true },
});

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST", "");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  h.inbox.clear();
  h.writes.length = 0;
  h.updates.length = 0;
  h.events.length = 0;
  h.ledger.clear();
  h.ledger.set(STAFF_TOKEN, STAFF_UID);
  h.pruned.length = 0;
  h.send.mockClear();
  h.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("send gate: only a direct staff send qualifies for an inbox row", () => {
  it("marks a staff send with a resolved recipient uid AND no topic as writesInbox", async () => {
    const approved = await resolveSend({
      purpose: "operational",
      recipientUid: STAFF_UID,
      token: STAFF_TOKEN,
      actor: { trusted: true },
    });
    expect(approved.kind).toBe("staff");
    expect(approved.writesInbox).toBe(true);
  });

  it("does not mark a staff topic broadcast as writesInbox", async () => {
    const approved = await resolveSend({
      purpose: "operational",
      topic: "branch_branch_1_orders",
      actor: { trusted: true },
    });
    expect(approved.kind).toBe("staff");
    expect(approved.writesInbox).toBe(false);
  });

  it("does not mark a staff send without a recipient uid as writesInbox", async () => {
    const approved = await resolveSend({
      purpose: "operational",
      token: STAFF_TOKEN,
      actor: { trusted: true },
    });
    expect(approved.writesInbox).toBe(false);
  });

  it("still refuses a staff inbox-capable send from an untrusted actor", async () => {
    await expect(
      resolveSend({
        purpose: "operational",
        recipientUid: STAFF_UID,
        actor: { uid: CALLER_UID },
      })
    ).rejects.toMatchObject({ code: "untrusted_actor" });
  });
});

describe("direct staff send persists exactly one inbox row under the recipient", () => {
  it("writes users/{recipientUid}/notifications with the customer-path shape", async () => {
    const report = await dispatchFCMWithReport(directStaffParams());

    expect(h.send).toHaveBeenCalledOnce();
    expect(report.delivered).toBe(true);
    expect(report.inboxPersisted).toBe(true);
    expect(report.inboxRef).toBeTruthy();

    expect(h.inbox.size).toBe(1);
    expect(h.writes).toHaveLength(1);
    const [{ path, doc }] = h.writes;
    // RECIPIENT's uid — not the caller's, and no second row anywhere.
    expect(path).toBe(`users/${STAFF_UID}/notifications/${report.inboxRef}`);
    expect(path).not.toContain(CALLER_UID);
    expect(report.inboxRef).toBe(doc.id);

    expect(doc).toEqual({
      id: report.inboxRef,
      title: "Paid order waiting for Petpooja",
      message: "Order #a1b2c3 was paid 4 min ago but it has no POS acceptance.",
      purpose: "operational",
      targetId: "ord_1",
      type: "pos_pending_alert",
      read: false,
      createdAt: "UNIT_TIMESTAMP",
    });
    // The sender's full `data` payload is NOT copied into the row (no extra
    // keys such as branchId), so the inbox only ever exposes push copy.
    expect(Object.keys(doc).sort()).toEqual([
      "createdAt",
      "id",
      "message",
      "purpose",
      "read",
      "targetId",
      "title",
      "type",
    ]);
  });

  it("persists the row before the transport call and labels the same ref sent", async () => {
    await dispatchFCMWithReport(directStaffParams());

    expect(h.events.indexOf("inbox:set")).toBeGreaterThanOrEqual(0);
    expect(h.events.indexOf("inbox:set")).toBeLessThan(h.events.indexOf("fcm"));
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0].patch.delivery).toBe("sent");
    expect(h.inbox.size).toBe(1);
  });

  it("still routes a direct staff send with zero unread rows (badge is not the reason)", async () => {
    h.setUnreadCount(0);
    const report = await dispatchFCMWithReport(directStaffParams());
    expect(report.inboxPersisted).toBe(true);
    expect(h.inbox.size).toBe(1);
  });
});

describe("staff sends that must NOT write an inbox row", () => {
  it("a topic broadcast persists none", async () => {
    const report = await dispatchFCMWithReport({
      topic: "branch_branch_1_orders",
      title: "New KOT",
      body: "Order received",
      data: { type: "NEW_KOT", orderId: "ord_2" },
      purpose: "operational",
      actor: { trusted: true },
    });

    expect(report.delivered).toBe(true);
    expect(report.inboxPersisted).toBe(false);
    expect(report.inboxRef).toBeNull();
    expect(h.inbox.size).toBe(0);
    expect(h.usersTouched()).toBe(0);
  });

  it("a topic send that also carries a recipient uid still persists none", async () => {
    const report = await dispatchFCMWithReport({
      topic: "branch_branch_1_orders",
      recipientUid: STAFF_UID,
      title: "New KOT",
      body: "Order received",
      data: { type: "NEW_KOT", orderId: "ord_3" },
      purpose: "operational",
      actor: { trusted: true },
    });

    expect(report.delivered).toBe(true);
    expect(report.inboxPersisted).toBe(false);
    expect(h.inbox.size).toBe(0);
  });

  it("a staff token send with no recipient uid persists none", async () => {
    const report = await dispatchFCMWithReport({
      token: STAFF_TOKEN,
      title: "New KOT",
      body: "Order received",
      data: { type: "NEW_KOT", orderId: "ord_4" },
      purpose: "operational",
      actor: { trusted: true },
    });

    expect(report.delivered).toBe(true);
    expect(report.inboxPersisted).toBe(false);
    expect(h.inbox.size).toBe(0);
  });
});

describe("delivery truth is unchanged by inbox persistence", () => {
  it("a failed transport is NOT delivery even with a persisted row, and marks the ref failed", async () => {
    h.setSendThrows(true);

    const delivered = await dispatchFCM(directStaffParams());
    expect(delivered).toBe(false);

    h.setSendThrows(true);
    const report = await dispatchFCMWithReport(directStaffParams());
    expect(report.delivered).toBe(false);
    expect(report.inboxPersisted).toBe(true);
    expect(h.updates.map((entry) => entry.patch.delivery)).toEqual(["failed", "failed"]);
  });

  it("a transport success is delivery and is reported separately from the row", async () => {
    const report = await dispatchFCMWithReport(directStaffParams());
    expect(report.delivered).toBe(true);
    expect(report.inboxPersisted).toBe(true);
    expect(report.inboxRef).toBeTruthy();
  });
});

describe("a failed inbox write is honest, never fatal", () => {
  it("still pushes, reports inboxPersisted false, and exposes no ref to a row that does not exist", async () => {
    h.setFailInboxWrite(true);

    const report = await dispatchFCMWithReport(directStaffParams());

    // The operational push is not withheld by a tray-row failure.
    expect(h.send).toHaveBeenCalledOnce();
    expect(report.delivered).toBe(true);
    // ...and the failure is not laundered into success.
    expect(report.inboxPersisted).toBe(false);
    expect(report.inboxRef).toBeNull();
    expect(h.inbox.size).toBe(0);
    expect(h.updates).toHaveLength(0);
    // The writer WAS attempted — this is a reported failure, not a silent
    // no-op that would make the assertions above vacuous.
    expect(h.inboxAttempts()).toBe(1);
  });

  it("drops the speculative +1 APNs badge when the inbox write fails", async () => {
    h.setUnreadCount(3);
    const okReport = await dispatchFCMWithReport(directStaffParams());
    expect(okReport.inboxPersisted).toBe(true);
    expect((h.send.mock.calls[0] as unknown as Array<any>)[0]?.apns?.payload?.aps?.badge).toBe(4);

    h.send.mockClear();
    h.setFailInboxWrite(true);
    const failReport = await dispatchFCMWithReport(directStaffParams());
    expect(failReport.delivered).toBe(true);
    expect(failReport.inboxPersisted).toBe(false);
    expect((h.send.mock.calls[0] as unknown as Array<any>)[0]?.apns?.payload?.aps?.badge).toBe(3);
  });
});

describe("direct staff send re-proves token ownership before transport", () => {
  it("withholds the send and the inbox row when the ledger now names another account", async () => {
    h.ledger.set(STAFF_TOKEN, "some_other_uid");

    const report = await dispatchFCMWithReport(directStaffParams());

    expect(h.send).not.toHaveBeenCalled();
    expect(report.delivered).toBe(false);
    expect(report.inboxPersisted).toBe(false);
    expect(h.inbox.size).toBe(0);
  });

  it("withholds the send when the ledger row is gone", async () => {
    h.ledger.delete(STAFF_TOKEN);

    const report = await dispatchFCMWithReport(directStaffParams());

    expect(h.send).not.toHaveBeenCalled();
    expect(report.delivered).toBe(false);
    expect(report.inboxPersisted).toBe(false);
  });

  it("prunes a not-registered token from the ledger after the provider rejects it", async () => {
    h.setSendThrows(true);
    h.setSendErrorCode("messaging/registration-token-not-registered");

    const report = await dispatchFCMWithReport(directStaffParams());

    expect(report.delivered).toBe(false);
    expect(h.pruned).toEqual([STAFF_TOKEN]);
    expect(h.ledger.has(STAFF_TOKEN)).toBe(false);
  });

  it("never prunes on a non-token error (bad payload must not wipe the ledger)", async () => {
    h.setSendThrows(true);
    h.setSendErrorCode("messaging/invalid-argument");

    await dispatchFCMWithReport(directStaffParams());

    expect(h.pruned).toEqual([]);
    expect(h.ledger.get(STAFF_TOKEN)).toBe(STAFF_UID);
  });
});
