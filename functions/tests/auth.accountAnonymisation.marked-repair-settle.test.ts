import { describe, expect, it, vi } from "vitest";

/**
 * Regression: (1) a LEGACY already-marked ticket still carrying
 * customerName/customerPhone/customerEmail/diagnostics.deviceInfo must be
 * repaired on re-run (previously gated on `!alreadyMarked`, so that PII
 * survived forever); (2) a fully scrubbed marked ticket/order must SETTLE
 * to `{}` — timeline messages / cancellationReason already equal to
 * REDACTED_TEXT must not re-flag a whole-array rewrite every run.
 */
const { placeholderDb } = vi.hoisted(() => ({ placeholderDb: { collection: () => ({}) } }));

vi.mock("../src/core/firebase", () => ({
  db: placeholderDb,
  auth: { revokeRefreshTokens: vi.fn(async () => {}) },
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TS",
    delete: () => "__DELETE__",
    increment: (n: number) => n,
  };
  const FieldPath = { documentId: () => "__name__" };
  const firestoreFn: any = vi.fn(() => placeholderDb);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = FieldPath;
  const storageFn: any = vi.fn(() => ({
    bucket: () => ({ name: "mock.firebasestorage.app", deleteFiles: vi.fn(async () => [[]]) }),
  }));
  return {
    default: { firestore: firestoreFn, FieldValue, FieldPath, storage: storageFn },
    firestore: firestoreFn,
    FieldValue,
    FieldPath,
    storage: storageFn,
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

import {
  ANONYMISED_NAME,
  REDACTED_TEXT,
  orderAnonymisationPatch,
  scrubTicketTimeline,
  ticketAnonymisationPatch,
} from "../src/modules/auth/accountAnonymisation";

const UID = "u_marked_repair";

describe("marked ticket identity repair", () => {
  it("scrubs legacy marked ticket name/phone/email/diagnostics without re-stamping", () => {
    const patch = ticketAnonymisationPatch(
      {
        piiAnonymisedAt: "LEGACY_MARKER",
        customerId: UID,
        customerName: "Ada Lovelace",
        customerPhone: "+919800000001",
        customerEmail: "ada@example.com",
        diagnostics: { deviceInfo: "Pixel 8 / Android", keepMe: 1 },
      },
      UID
    );
    expect(patch.customerName).toBe(ANONYMISED_NAME);
    expect(patch.customerPhone).toBe("__DELETE__");
    expect(patch.customerEmail).toBe("__DELETE__");
    expect(patch.diagnostics).toMatchObject({ keepMe: 1, deviceInfo: "__DELETE__" });
    expect(patch.piiAnonymisedAt).toBeUndefined();
    expect(patch.updatedAt).toBeUndefined();
  });

  it("a fully scrubbed marked ticket settles to {}", () => {
    expect(
      ticketAnonymisationPatch(
        {
          piiAnonymisedAt: "M",
          customerId: UID,
          customerName: ANONYMISED_NAME,
          subject: REDACTED_TEXT,
          description: REDACTED_TEXT,
          timeline: [
            { actorRole: "customer", actorName: ANONYMISED_NAME, message: REDACTED_TEXT },
            { actorRole: "staff", actorName: "Ravi (Support)", message: "staff words stay" },
          ],
        },
        UID
      )
    ).toEqual({});
  });
});

describe("scrubbed text settles (no perpetual whole-array rewrite)", () => {
  it("timeline scrub reports no change when the customer message is already redacted", () => {
    const result = scrubTicketTimeline(
      [{ actorRole: "customer", actorName: ANONYMISED_NAME, message: REDACTED_TEXT }],
      UID
    );
    expect(result.changed).toBe(false);
  });

  it("marked order with an already-redacted cancellationReason settles to {}", () => {
    expect(
      orderAnonymisationPatch(
        {
          piiAnonymisedAt: "M",
          customerId: UID,
          cancellationReason: REDACTED_TEXT,
          requestedBy: "customer:anonymised",
          address: {},
          totals: { grandTotal: 1 },
        },
        UID
      )
    ).toEqual({});
  });

  it("still redacts a not-yet-redacted customer timeline message", () => {
    const result = scrubTicketTimeline(
      [{ actorId: UID, actorRole: "customer", actorName: "Ada", message: "call me" }],
      UID
    );
    expect(result.changed).toBe(true);
    expect(result.timeline).toEqual([
      { actorRole: "customer", actorName: ANONYMISED_NAME, message: REDACTED_TEXT },
    ]);
  });
});
