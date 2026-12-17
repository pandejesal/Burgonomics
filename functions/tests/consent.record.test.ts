import { describe, expect, it } from "vitest";
import {
  CONSENT_NOTICE_VERSION,
  ConsentError,
  isConsentPurpose,
  readConsentState,
  recordConsent,
} from "../src/modules/consent/consent";

/**
 * DPDP consent evidence: a grant and a later withdrawal must both survive as
 * separate events, while the current state reflects only the latest decision.
 * Driven against an in-memory fake, so no emulator or Firebase init is needed.
 */
function createFakeDb() {
  const docs = new Map<string, any>();
  let counter = 0;
  let failNextCommit = false;

  function collection(path: string): any {
    return {
      doc(id: string) {
        const full = `${path}/${id}`;
        return {
          __path: full,
          set: async (data: Record<string, any>, options?: { merge?: boolean }) => {
            docs.set(
              full,
              options?.merge ? { ...(docs.get(full) ?? {}), ...data } : { ...data }
            );
          },
          collection: (child: string) => collection(`${full}/${child}`),
        };
      },
      add: async (data: Record<string, any>) => {
        counter += 1;
        const id = `auto_${counter}`;
        docs.set(`${path}/${id}`, { ...data });
        return { id };
      },
      get: async () => ({
        docs: [...docs.entries()]
          .filter(
            ([p]) =>
              p.startsWith(`${path}/`) &&
              !p.slice(path.length + 1).includes("/")
          )
          .map(([p, data]) => ({
            id: p.slice(path.length + 1),
            data: () => data,
          })),
      }),
    };
  }

  const db = {
    collection,
    batch() {
      const ops: Array<{
        ref: { __path: string };
        data: Record<string, any>;
        options?: { merge?: boolean };
      }> = [];
      return {
        set(
          ref: { __path: string },
          data: Record<string, any>,
          options?: { merge?: boolean }
        ) {
          ops.push({ ref, data, options });
        },
        async commit() {
          if (failNextCommit) {
            failNextCommit = false;
            throw new Error("simulated commit failure");
          }
          // Atomic application: all staged writes land together or none do.
          const next = new Map(docs);
          for (const op of ops) {
            next.set(
              op.ref.__path,
              op.options?.merge
                ? { ...(next.get(op.ref.__path) ?? {}), ...op.data }
                : { ...op.data }
            );
          }
          docs.clear();
          for (const [key, value] of next) docs.set(key, value);
        },
      };
    },
  };

  return {
    db,
    docs,
    failNextCommit: () => {
      failNextCommit = true;
    },
  };
}

const NOW = Date.UTC(2026, 11, 14, 9, 0, 0);

describe("DPDP consent records", () => {
  it("writes current state and an append-only event for a grant", async () => {
    const { db, docs } = createFakeDb();
    const row = await recordConsent(
      {
        uid: "cust_a",
        purpose: "analytics",
        granted: true,
        method: "settings",
        nowMs: NOW,
      },
      { db }
    );

    expect(row).toMatchObject({
      purpose: "analytics",
      granted: true,
      noticeVersion: CONSENT_NOTICE_VERSION,
      method: "settings",
      updatedAt: new Date(NOW).toISOString(),
    });
    expect(docs.get("users/cust_a/consent_state/analytics")).toMatchObject({
      granted: true,
    });
    const events = [...docs.keys()].filter((p) =>
      p.startsWith("users/cust_a/consent_events/")
    );
    expect(events).toHaveLength(1);
    expect(docs.get(events[0])).toMatchObject({
      purpose: "analytics",
      granted: true,
      actor: "customer",
    });
  });

  it("keeps the grant event when the same purpose is later withdrawn", async () => {
    const { db, docs } = createFakeDb();
    await recordConsent(
      { uid: "cust_a", purpose: "personalized_ads", granted: true, nowMs: NOW },
      { db }
    );
    await recordConsent(
      {
        uid: "cust_a",
        purpose: "personalized_ads",
        granted: false,
        method: "settings",
        nowMs: NOW + 60_000,
      },
      { db }
    );

    expect(docs.get("users/cust_a/consent_state/personalized_ads")).toMatchObject({
      granted: false,
      method: "settings",
    });
    const events = [...docs.keys()].filter((p) =>
      p.startsWith("users/cust_a/consent_events/")
    );
    expect(events).toHaveLength(2);
    const decisions = events.map((p) => docs.get(p).granted).sort();
    expect(decisions).toEqual([false, true]);
  });

  it("commits state and evidence atomically and is idempotent on retry (W5-R5-F2)", async () => {
    const { db, docs, failNextCommit } = createFakeDb();
    failNextCommit();
    await expect(
      recordConsent(
        { uid: "cust_a", purpose: "analytics", granted: true, nowMs: NOW },
        { db }
      )
    ).rejects.toMatchObject({ statusCode: 503, code: "CONSENT_RECORD_FAILED" });
    expect(docs.size).toBe(0);

    const first = await recordConsent(
      { uid: "cust_a", purpose: "analytics", granted: true, nowMs: NOW },
      { db }
    );
    const second = await recordConsent(
      { uid: "cust_a", purpose: "analytics", granted: true, nowMs: NOW },
      { db }
    );
    expect(second).toEqual(first);
    let events = [...docs.keys()].filter((p) =>
      p.startsWith("users/cust_a/consent_events/")
    );
    expect(events).toHaveLength(1);

    // A different decision at the same millisecond appends a distinct row and
    // never overwrites the earlier evidence.
    await recordConsent(
      { uid: "cust_a", purpose: "analytics", granted: false, nowMs: NOW },
      { db }
    );
    events = [...docs.keys()].filter((p) =>
      p.startsWith("users/cust_a/consent_events/")
    );
    expect(events).toHaveLength(2);
    expect(events.map((p) => docs.get(p).granted).sort()).toEqual([false, true]);
    expect(docs.get("users/cust_a/consent_state/analytics")).toMatchObject({
      granted: false,
    });
  });

  it("refuses unknown purposes, non-boolean decisions and a missing uid", async () => {
    const { db } = createFakeDb();
    await expect(
      recordConsent(
        { uid: "cust_a", purpose: "advertising" as any, granted: true },
        { db }
      )
    ).rejects.toBeInstanceOf(ConsentError);
    await expect(
      recordConsent(
        { uid: "cust_a", purpose: "analytics", granted: "yes" as any },
        { db }
      )
    ).rejects.toBeInstanceOf(ConsentError);
    await expect(
      recordConsent(
        { uid: "  ", purpose: "analytics", granted: true },
        { db }
      )
    ).rejects.toMatchObject({ statusCode: 401, code: "UNAUTHORIZED" });
  });

  it("refuses WITHDRAWING essential (contractual) but still records a grant (W6-R5-F5)", async () => {
    const { db, docs } = createFakeDb();

    await expect(
      recordConsent(
        { uid: "cust_a", purpose: "essential", granted: false, nowMs: NOW },
        { db }
      )
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "ESSENTIAL_NOT_WITHDRAWABLE",
    });
    // Nothing is written: no state row that the server would ignore, and no
    // event claiming a withdrawal that never took effect.
    expect(docs.size).toBe(0);

    // The banner's grant still works, and the row is normal.
    const granted = await recordConsent(
      { uid: "cust_a", purpose: "essential", granted: true, method: "banner", nowMs: NOW },
      { db }
    );
    expect(granted).toMatchObject({ purpose: "essential", granted: true, method: "banner" });
    expect(docs.get("users/cust_a/consent_state/essential")).toMatchObject({
      granted: true,
    });
  });

  it("still lets every OPTIONAL purpose be withdrawn", async () => {
    const { db, docs } = createFakeDb();
    for (const purpose of ["analytics", "personalized_ads", "whatsapp_updates", "marketing"] as const) {
      await recordConsent({ uid: "cust_a", purpose, granted: true, nowMs: NOW }, { db });
      const row = await recordConsent(
        { uid: "cust_a", purpose, granted: false, nowMs: NOW + 1 },
        { db }
      );
      expect(row).toMatchObject({ purpose, granted: false });
      expect(docs.get(`users/cust_a/consent_state/${purpose}`)).toMatchObject({
        granted: false,
      });
    }
  });

  it("returns the latest state sorted by purpose and ignores malformed rows", async () => {
    const { db, docs } = createFakeDb();
    await recordConsent(
      { uid: "cust_a", purpose: "essential", granted: true, nowMs: NOW },
      { db }
    );
    await recordConsent(
      { uid: "cust_a", purpose: "marketing", granted: false, nowMs: NOW },
      { db }
    );
    // A malformed row must not make the whole state unreadable.
    docs.set("users/cust_a/consent_state/broken", { purpose: "broken" });

    const state = await readConsentState("cust_a", { db });
    expect(state.uid).toBe("cust_a");
    expect(state.noticeVersion).toBe(CONSENT_NOTICE_VERSION);
    expect(state.purposes.map((p) => p.purpose)).toEqual(["essential", "marketing"]);
    expect(state.purposes[1].granted).toBe(false);
  });

  it("accepts a custom notice version and rejects an over-long one", async () => {
    const { db } = createFakeDb();
    const row = await recordConsent(
      {
        uid: "cust_a",
        purpose: "essential",
        granted: true,
        noticeVersion: "2027-01-01",
      },
      { db }
    );
    expect(row.noticeVersion).toBe("2027-01-01");

    await expect(
      recordConsent(
        {
          uid: "cust_a",
          purpose: "essential",
          granted: true,
          noticeVersion: "x".repeat(65),
        },
        { db }
      )
    ).rejects.toMatchObject({ code: "INVALID_NOTICE_VERSION" });
  });

  it("recognises only the reviewed purpose list", () => {
    expect(isConsentPurpose("essential")).toBe(true);
    expect(isConsentPurpose("analytics")).toBe(true);
    expect(isConsentPurpose("advertising")).toBe(false);
    expect(isConsentPurpose(null)).toBe(false);
  });
});
