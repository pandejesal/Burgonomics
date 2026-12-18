import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * W7-R5-F1 — the WhatsApp consent gate must READ the recorded consent state.
 *
 * Before this, `users/{uid}/consent_state/whatsapp_updates` was write-only
 * evidence: the sender-facing guard only looked at `order.whatsappOptIn`. A
 * customer who explicitly withdrew WhatsApp updates in settings could still be
 * messaged for an order created earlier. These cases pin the combined gate:
 *
 *  - an explicit recorded `granted:false` refuses the send (403);
 *  - an ABSENT state row keeps the order-level decision (fail-open by absence);
 *  - an unreadable row never blocks and never pretends to be consent;
 *  - the uid whose state is read is the CANONICAL order owner, so an order whose
 *    aliases disagree can never borrow the other account's consent.
 */
vi.mock("firebase-admin/firestore", () => ({
  FieldValue: { serverTimestamp: () => "UNIT_TIMESTAMP" },
}));

import {
  assertWhatsappConsent,
  checkWhatsappConsent,
  hasEffectiveWhatsappConsent,
  hasWhatsappConsent,
} from "../src/modules/notifications/whatsappConsent";

const STAMP = "2026-12-14T09:00:00.000Z";

function fakeDb() {
  const docs = new Map<string, any>();
  const failPaths = new Set<string>();
  const reads: string[] = [];

  const docRef = (path: string) => ({
    path,
    get: async () => {
      reads.push(path);
      if (failPaths.has(path)) throw new Error("simulated consent read failure");
      const found = docs.get(path);
      return { exists: !!found, data: () => found };
    },
  });

  return {
    docs,
    reads,
    failRead: (path: string) => failPaths.add(path),
    db: {
      collection(name: string) {
        return {
          doc: (id: string) => ({
            ...docRef(`${name}/${id}`),
            collection: (sub: string) => ({
              doc: (childId: string) => docRef(`${name}/${id}/${sub}/${childId}`),
            }),
          }),
        };
      },
    },
  };
}

function consentedOrder(overrides: Record<string, unknown> = {}) {
  return {
    customerId: "cust_a",
    whatsappOptIn: true,
    whatsappOptInAt: STAMP,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("WhatsApp gate: the recorded account decision wins over the order flag", () => {
  it("allows the send when the order opt-in and the state both agree", async () => {
    const { db, docs } = fakeDb();
    docs.set("users/cust_a/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: true,
      noticeVersion: "2026-12-14",
      method: "settings",
      updatedAt: STAMP,
    });

    const gate = await checkWhatsappConsent(consentedOrder(), { db });
    expect(gate).toMatchObject({
      allowed: true,
      reason: "allowed",
      ownerUid: "cust_a",
      consentState: "granted",
    });
    await expect(
      assertWhatsappConsent(consentedOrder(), "ord_1", { db })
    ).resolves.toBeUndefined();
    expect(hasWhatsappConsent(consentedOrder())).toBe(true);
  });

  it("refuses the send when the account EXPLICITLY withdrew whatsapp_updates", async () => {
    const { db, docs } = fakeDb();
    docs.set("users/cust_a/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: false,
      noticeVersion: "2026-12-14",
      method: "settings",
      updatedAt: STAMP,
    });

    const gate = await checkWhatsappConsent(consentedOrder(), { db });
    expect(gate).toMatchObject({
      allowed: false,
      reason: "consent_state_withdrawn",
      ownerUid: "cust_a",
      consentState: "withdrawn",
    });
    expect(await hasEffectiveWhatsappConsent(consentedOrder(), { db })).toBe(false);
    // The ORDER flag is untouched — the refusal is the account's state, and the
    // order-level predicate still reports the evidence it holds.
    expect(hasWhatsappConsent(consentedOrder())).toBe(true);

    await expect(
      assertWhatsappConsent(consentedOrder(), "ord_1", { db })
    ).rejects.toMatchObject({
      code: "WHATSAPP_CONSENT_WITHDRAWN",
      statusCode: 403,
    });
  });

  it("stays allowed when no state row exists (fail-open by absence)", async () => {
    const { db, docs } = fakeDb();
    expect(docs.size).toBe(0);
    const gate = await checkWhatsappConsent(consentedOrder(), { db });
    expect(gate).toMatchObject({ allowed: true, consentState: "absent" });
    await expect(
      assertWhatsappConsent(consentedOrder(), "ord_1", { db })
    ).resolves.toBeUndefined();
  });

  it("refuses an order with no usable opt-in even when the state row says granted", async () => {
    const { db, docs } = fakeDb();
    docs.set("users/cust_a/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: true,
    });
    for (const order of [
      consentedOrder({ whatsappOptIn: undefined }),
      consentedOrder({ whatsappOptIn: "yes" }),
      // A `true` without the server stamp is the legacy default, not consent.
      consentedOrder({ whatsappOptInAt: undefined }),
    ]) {
      const gate = await checkWhatsappConsent(order, { db });
      expect(gate.allowed).toBe(false);
      expect(gate.reason).toBe("order_opt_in_missing");
    }
    await expect(
      assertWhatsappConsent(consentedOrder({ whatsappOptInAt: undefined }), "ord_1", { db })
    ).rejects.toMatchObject({ code: "WHATSAPP_CONSENT_MISSING", statusCode: 403 });
  });

  it("reads the CANONICAL owner's row, never the disagreeing alias's", async () => {
    const { db, docs } = fakeDb();
    // The alias (guest/anonymous source) withdrew; the permanent owner did not.
    docs.set("users/cust_old/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: false,
    });
    const order = consentedOrder({ customerId: "cust_a", userId: "cust_old" });
    const gate = await checkWhatsappConsent(order, { db });
    expect(gate.ownerUid).toBe("cust_a");
    expect(gate.allowed).toBe(true);

    // ...and the reverse: the permanent owner's withdrawal blocks the order,
    // whatever the stale alias row says.
    docs.set("users/cust_a/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: false,
    });
    docs.set("users/cust_old/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: true,
    });
    expect(await hasEffectiveWhatsappConsent(order, { db })).toBe(false);
  });

  it("treats a cross-purpose or malformed row as no decision (never forged consent)", async () => {
    const { db, docs } = fakeDb();
    // A row whose stored purpose names something else is not this purpose's
    // evidence, even though the document id matched.
    docs.set("users/cust_a/consent_state/whatsapp_updates", {
      purpose: "marketing",
      granted: false,
    });
    expect((await checkWhatsappConsent(consentedOrder(), { db })).allowed).toBe(true);

    // A missing/non-boolean decision is not evidence either.
    docs.set("users/cust_a/consent_state/whatsapp_updates", {
      purpose: "whatsapp_updates",
      granted: "false",
    });
    expect((await checkWhatsappConsent(consentedOrder(), { db })).allowed).toBe(true);
  });

  it("does not block on an unreadable row, and reports it honestly", async () => {
    const { db, failRead } = fakeDb();
    failRead("users/cust_a/consent_state/whatsapp_updates");
    const gate = await checkWhatsappConsent(consentedOrder(), { db });
    expect(gate).toMatchObject({ allowed: true, consentState: "unreadable" });
  });
});
