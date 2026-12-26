import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * W7-R5-F1 — promotional admission (broadcast + direct send) must READ the
 * recorded `marketing` consent state.
 *
 * `device_prefs` is the per-installation toggle with documented defaults
 * (offers ON, announcements OFF). The ACCOUNT-level decision recorded by the
 * privacy banner/settings lives in `users/{uid}/consent_state/marketing`. Before
 * this wave, a customer who explicitly withdrew marketing still received offers
 * because only the device default was consulted. These cases pin:
 *
 *  - an explicit `granted:false` suppresses that account's device(s) in a
 *    broadcast (offers AND announcements) and is counted honestly;
 *  - an ABSENT row changes nothing (fail-open by absence);
 *  - an unreadable row FAILS CLOSED for promotional sends and is counted
 *    separately (H9); transactional purposes keep defaults/availability;
 *  - a DIRECT single-recipient offers/announcements send is refused by the
 *    send gate, while non-promotional purposes stay untouched.
 */

const h = vi.hoisted(() => {
  const devices: any[] = [];
  const consentDocs = new Map<string, any>();
  const prefDocs = new Map<string, any>();
  const unreadable = new Set<string>();
  const prefsUnreadable = new Set<string>();
  const broadcasts: any[] = [];
  const quarantine: any[] = [];
  const sends: Array<{ tokens: string[]; opts: any }> = [];

  const consentRef = (uid: string, purpose: string) => ({
    path: `users/${uid}/consent_state/${purpose}`,
    id: purpose,
    get: async () => {
      if (unreadable.has(uid)) throw new Error("simulated consent read failure");
      const data = consentDocs.get(uid);
      return { exists: !!data, data: () => data };
    },
  });

  const db: any = {
    collection(name: string) {
      if (name === "device_tokens") {
        const query: any = {
          orderBy: () => query,
          startAfter: () => query,
          limit: () => query,
          get: async () => ({
            docs: devices.map((device) => ({ id: device.token, data: () => device })),
          }),
        };
        return query;
      }
      if (name === "broadcasts") {
        return {
          doc: () => ({
            id: `bc_${broadcasts.length + 1}`,
            set: async (doc: any) => {
              broadcasts.push(doc);
            },
          }),
        };
      }
      if (name === "notification_quarantine") {
        return {
          doc: (id: string) => ({
            id,
            set: async (doc: any) => {
              quarantine.push({ id, ...doc });
            },
          }),
        };
      }
      if (name === "users") {
        return {
          doc: (uid: string) => ({
            collection: (sub: string) => {
              if (sub === "consent_state") {
                return {
                  doc: (purpose: string) => consentRef(uid, purpose),
                  get: async () => ({ docs: [] }),
                };
              }
              if (sub === "device_prefs") {
                return {
                  doc: (installationId: string) => ({
                    id: installationId,
                    path: `users/${uid}/device_prefs/${installationId}`,
                  }),
                };
              }
              throw new Error(`unexpected user subcollection: ${sub}`);
            },
          }),
        };
      }
      throw new Error(`unexpected collection: ${name}`);
    },
    getAll: async (...refs: any[]) =>
      refs.map((ref: any) => {
        const path = String(ref.path);
        if (path.includes("/device_prefs/")) {
          const [, uid, , installationId] = path.split("/");
          if (prefsUnreadable.has(uid)) throw new Error("simulated prefs read failure");
          const prefs = prefDocs.get(`${uid}/${installationId}`);
          return { exists: !!prefs, data: () => prefs };
        }
        const [, uid] = path.split("/");
        if (unreadable.has(uid)) throw new Error("simulated consent read failure");
        const data = consentDocs.get(uid);
        return { exists: !!data, data: () => data };
      }),
  };

  const sendMulticastFcm = vi.fn(async (tokens: string[], _payload: any, _uid: any, opts: any) => {
    sends.push({ tokens, opts });
    return {
      successCount: tokens.length,
      failureCount: 0,
      prunedTokens: [],
      providerAccepted: tokens.length,
      providerFailed: 0,
    };
  });

  return {
    devices,
    consentDocs,
    prefDocs,
    unreadable,
    prefsUnreadable,
    broadcasts,
    quarantine,
    sends,
    db,
    sendMulticastFcm,
    reset: () => {
      devices.length = 0;
      consentDocs.clear();
      prefDocs.clear();
      unreadable.clear();
      prefsUnreadable.clear();
      broadcasts.length = 0;
      quarantine.length = 0;
      sends.length = 0;
      sendMulticastFcm.mockClear();
    },
  };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, messaging: {} }));
vi.mock("firebase-admin", () => ({
  firestore: { FieldValue: { serverTimestamp: () => "UNIT_TIMESTAMP" } },
}));
vi.mock("../src/core/errors", () => ({
  captureErrorSnapshot: vi.fn(async () => undefined),
}));
vi.mock("../src/modules/audit/auditLog", () => ({
  writeAuditLog: vi.fn(async () => undefined),
}));
vi.mock("../src/modules/notifications/fcmClient", () => ({
  sendMulticastFcm: h.sendMulticastFcm,
}));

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

import { broadcastToDevices } from "../src/modules/notifications/broadcast";
import { SendGateError, resolveSend } from "../src/modules/notifications/sendGate";

const CALLER = { uid: "brand_1", email: "owner@burgonomics.in" };

function marketing(purpose: string, granted: boolean) {
  return {
    purpose,
    granted,
    noticeVersion: "2026-12-14",
    method: "settings",
    updatedAt: "2026-12-14T09:00:00.000Z",
  };
}

beforeEach(() => {
  h.reset();
});

describe("broadcast: a recorded marketing withdrawal suppresses the account", () => {
  it("withholds an offers device whose owner withdrew marketing", async () => {
    h.devices.push(
      { token: "tok_withdrawn", userId: "cust_out" },
      { token: "tok_ok", userId: "cust_in" }
    );
    h.consentDocs.set("cust_out", marketing("marketing", false));
    h.consentDocs.set("cust_in", marketing("marketing", true));

    const result = await broadcastToDevices(
      { title: "Offer", body: "Today only", purpose: "offers" },
      CALLER
    );

    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].tokens).toEqual(["tok_ok"]);
    expect(result).toMatchObject({
      targeted: 2,
      eligible: 1,
      suppressedCount: 1,
      consentSuppressedCount: 1,
      consentUnresolved: 0,
    });
  });

  it("withholds an announcements device whose owner withdrew marketing", async () => {
    h.devices.push(
      { token: "tok_withdrawn", userId: "cust_out", installationId: "install_1" },
      { token: "tok_ok", userId: "cust_in", installationId: "install_2" }
    );
    h.consentDocs.set("cust_out", marketing("marketing", false));
    h.consentDocs.set("cust_in", marketing("marketing", true));
    // Canonical device prefs opt BOTH installations in, so the only reason for
    // suppression is the account-level withdrawal.
    h.prefDocs.set("cust_out/install_1", { notificationPrefs: { announcements: true } });
    h.prefDocs.set("cust_in/install_2", { notificationPrefs: { announcements: true } });

    const result = await broadcastToDevices(
      { title: "Announcement", body: "New menu", purpose: "announcements" },
      CALLER
    );

    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].tokens).toEqual(["tok_ok"]);
    expect(result).toMatchObject({
      purpose: "announcements",
      eligible: 1,
      consentSuppressedCount: 1,
    });
  });

  it("changes nothing when no state row exists (documented defaults still decide)", async () => {
    h.devices.push({ token: "tok_legacy", userId: "cust_legacy" });
    const result = await broadcastToDevices(
      { title: "Offer", body: "Today only", purpose: "offers" },
      CALLER
    );
    expect(h.sends[0].tokens).toEqual(["tok_legacy"]);
    expect(result).toMatchObject({ consentSuppressedCount: 0, consentUnresolved: 0 });
  });

  it("withholds an unreadable row for promotional offers and reports it (H9 fail closed)", async () => {
    h.devices.push({ token: "tok_blip", userId: "cust_blip" });
    h.unreadable.add("cust_blip");
    const result = await broadcastToDevices(
      { title: "Offer", body: "Today only", purpose: "offers" },
      CALLER
    );
    expect(h.sendMulticastFcm).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "no_eligible_devices",
      eligible: 0,
      suppressedCount: 1,
      suppressedAll: true,
      consentSuppressedCount: 0,
      consentUnreadableSuppressedCount: 1,
      consentUnresolved: 1,
      blockedReason: "consent_unreadable",
    });
  });

  it("withholds a broadcast device whose canonical device_prefs read fails (H9 fail closed)", async () => {
    h.devices.push({ token: "tok_pref_fail", userId: "cust_pref_fail", installationId: "install_pf" });
    h.prefsUnreadable.add("cust_pref_fail");
    const result = await broadcastToDevices(
      { title: "Offer", body: "Today only", purpose: "offers" },
      CALLER
    );
    expect(h.sendMulticastFcm).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "no_eligible_devices",
      eligible: 0,
      suppressedCount: 1,
      suppressedAll: true,
      prefsUnreadableSuppressedCount: 1,
      blockedReason: "prefs_unreadable",
    });
  });

  it("all-suppressed by consent performs zero transport calls", async () => {
    h.devices.push({ token: "tok_out", userId: "cust_out" });
    h.consentDocs.set("cust_out", marketing("marketing", false));
    const result = await broadcastToDevices(
      { title: "Offer", body: "Nothing to send", purpose: "offers" },
      CALLER
    );
    expect(h.sendMulticastFcm).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      eligible: 0,
      suppressedAll: true,
      consentSuppressedCount: 1,
      status: "no_eligible_devices",
    });
  });

  it("fails closed for ownerless legacy tokens on promotional broadcasts", async () => {
    h.devices.push({ token: "tok_ownerless" });
    const result = await broadcastToDevices(
      { title: "Offer", body: "Today only", purpose: "offers" },
      CALLER
    );
    expect(h.sendMulticastFcm).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "no_eligible_devices",
      eligible: 0,
      suppressedCount: 1,
      suppressedAll: true,
      ownerlessSuppressedCount: 1,
      consentSuppressedCount: 0,
      consentUnresolved: 0,
      blockedReason: "ownerless_device",
    });
  });

  it("delivers to owned devices while withholding ownerless legacy tokens", async () => {
    h.devices.push(
      { token: "tok_ownerless" },
      { token: "tok_owned", userId: "cust_owned" }
    );
    const result = await broadcastToDevices(
      { title: "Offer", body: "Today only", purpose: "offers" },
      CALLER
    );
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].tokens).toEqual(["tok_owned"]);
    expect(result).toMatchObject({
      targeted: 2,
      eligible: 1,
      suppressedCount: 1,
      ownerlessSuppressedCount: 1,
    });
  });
});

describe("send gate: a direct promotional send honours the withdrawal too", () => {
  it("refuses a single-recipient offers send when the account withdrew marketing", async () => {
    h.consentDocs.set("cust_out", marketing("marketing", false));
    await expect(
      resolveSend({
        purpose: "offers",
        recipientUid: "cust_out",
        tokens: ["tok_1"],
        actor: { trusted: true },
        source: "unit_test",
      })
    ).rejects.toBeInstanceOf(SendGateError);
    // The violation is quarantined with its own reason — no transport call is
    // even reached by this function.
    expect(h.quarantine).toHaveLength(1);
    expect(h.quarantine[0]).toMatchObject({
      reason: "marketing_consent_withdrawn",
      purpose: "offers",
    });
  });

  it("allows the same recipient a non-promotional (order) send", async () => {
    h.consentDocs.set("cust_out", marketing("marketing", false));
    const approved = await resolveSend({
      purpose: "orderUpdates",
      recipientUid: "cust_out",
      tokens: ["tok_1"],
      actor: { trusted: true },
    });
    expect(approved).toMatchObject({ kind: "customer", recipientUid: "cust_out" });
  });

  it("allows a promotional send when no decision was ever recorded", async () => {
    const approved = await resolveSend({
      purpose: "offers",
      recipientUid: "cust_legacy",
      tokens: ["tok_1"],
      actor: { trusted: true },
    });
    expect(approved).toMatchObject({ kind: "customer", purpose: "offers" });
  });

  it("fails closed on an unreadable consent row for a direct promotional send (H9)", async () => {
    h.unreadable.add("cust_blip");
    await expect(
      resolveSend({
        purpose: "offers",
        recipientUid: "cust_blip",
        tokens: ["tok_1"],
        actor: { trusted: true },
        source: "unit_test",
      })
    ).rejects.toMatchObject({ code: "marketing_consent_unreadable" });
    expect(h.quarantine[0]).toMatchObject({
      reason: "marketing_consent_unreadable",
      purpose: "offers",
    });
  });

  it("keeps the transactional send available when consent storage is unreadable", async () => {
    h.unreadable.add("cust_blip");
    const approved = await resolveSend({
      purpose: "orderUpdates",
      recipientUid: "cust_blip",
      tokens: ["tok_1"],
      actor: { trusted: true },
    });
    expect(approved).toMatchObject({ kind: "customer", purpose: "orderUpdates" });
  });
});
