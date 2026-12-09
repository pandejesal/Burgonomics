import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** Backfill plan/apply/rollback with a local Firestore double and a temp receipt. */

const DELETE = "__FIELDVALUE_DELETE__";
const harness = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const writes: Array<{ path: string; data: any; options?: any; receiptReady?: boolean }> = [];
  let receiptPath = "";
  const db: any = {
    collection: (collection: string) => ({
      orderBy: () => ({
        limit: () => ({
          startAfter: () => ({
            get: async () => snapshot(collection),
          }),
          get: async () => snapshot(collection),
        }),
      }),
      doc: (id: string) => ({
        get: async () => {
          const key = `${collection}/${id}`;
          return { exists: key in docs, data: () => (docs[key] ? { ...docs[key] } : undefined) };
        },
        set: async (data: any, options?: any) => {
          const key = `${collection}/${id}`;
          writes.push({
            path: key, data, options,
            receiptReady: receiptPath ? fs.existsSync(receiptPath) : undefined,
          });
          docs[key] = { ...(docs[key] || {}), ...data };
        },
        update: async (patch: any) => {
          const key = `${collection}/${id}`;
          writes.push({
            path: key, data: patch,
            receiptReady: receiptPath ? fs.existsSync(receiptPath) : undefined,
          });
          const next = { ...(docs[key] || {}) };
          for (const [field, value] of Object.entries(patch)) {
            if (value === DELETE) delete next[field]; else next[field] = value;
          }
          docs[key] = next;
        },
      }),
    }),
  };
  function snapshot(collection: string) {
    return {
      docs: Object.keys(docs)
        .filter((key) => key.startsWith(`${collection}/`))
        .map((key) => ({
          id: key.slice(collection.length + 1),
          data: () => ({ ...docs[key] }),
        })),
    };
  }
  return { docs, writes, db, setReceiptPath: (value: string) => { receiptPath = value; } };
});

vi.mock("firebase-admin", () => {
  const FieldValue = { delete: () => DELETE, serverTimestamp: () => "MOCK_TS" };
  const firestoreFn: any = vi.fn(() => harness.db);
  firestoreFn.FieldValue = FieldValue;
  firestoreFn.FieldPath = { documentId: () => "DOC_ID" };
  firestoreFn.getFirestore = () => harness.db;
  return {
    default: {
      firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(), apps: [{ name: "mock" }],
    },
    firestore: firestoreFn, auth: vi.fn(() => ({})), messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(), apps: [{ name: "mock" }],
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
  applyMoveOutletIdsPrivate,
  parseCliArgs,
  planMoveOutletIdsPrivate,
  planOutletIdMove,
  rollbackMoveOutletIdsPrivate,
} from "../../scripts/backfill/moveOutletIdsPrivate";

const receiptPath = path.join(os.tmpdir(), `outlet-ids-receipt-${process.pid}.json`);

beforeEach(() => {
  for (const key of Object.keys(harness.docs)) delete harness.docs[key];
  harness.writes.length = 0;
  harness.setReceiptPath(receiptPath);
  if (fs.existsSync(receiptPath)) fs.unlinkSync(receiptPath);
});
afterEach(() => {
  if (fs.existsSync(receiptPath)) fs.unlinkSync(receiptPath);
  harness.setReceiptPath("");
});

function seed(storeId: string, collection: "stores" | "admin_stores", data: any): void {
  harness.docs[`${collection}/${storeId}`] = data;
}

describe("plan", () => {
  it("records field NAMES only — never the moved values", () => {
    expect(
      planOutletIdMove("stores", "s1", { petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH" })
    ).toEqual({ collection: "stores", storeId: "s1", fields: ["petpoojaRestId", "partnerBranchId"] });
    expect(JSON.stringify(planOutletIdMove("stores", "s1", { petpoojaRestId: "x" }))).not.toContain("x");
  });

  it("does not plan empty or non-string values that apply would not copy", () => {
    expect(
      planOutletIdMove("stores", "blank", { partnerBranchId: "", petpoojaRestId: " " }).fields
    ).toEqual([]);
    expect(
      planOutletIdMove("stores", "wrong-type", { partnerBranchId: 42 }).fields
    ).toEqual([]);
  });

  it("scans BOTH collections and skips already-clean docs", async () => {
    seed("s1", "stores", { petpoojaRestId: "r1", partnerBranchId: "b1" });
    seed("s2", "admin_stores", { partnerBranchId: "b2" });
    seed("s3", "admin_stores", { name: "already migrated" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    expect(planned.scanned).toBe(3);
    expect(planned.planned).toBe(2);
    expect(planned.skipped).toBe(1);
    expect(planned.entries.map((entry) => `${entry.collection}/${entry.storeId}`)).toEqual([
      "stores/s1", "admin_stores/s2",
    ]);
    expect(harness.writes).toEqual([]);
  });
});

describe("apply", () => {
  it("saves the full doc, writes private copies, THEN deletes public fields", async () => {
    const before = {
      name: "Kitchen", petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH",
      isOpen: true, pricing: { gstRate: 5 },
    };
    seed("s1", "stores", before);
    const planned = await planMoveOutletIdsPrivate(harness.db);
    const applied = await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);

    expect(applied.written).toBe(1);
    expect(harness.docs["stores/s1"]).toEqual({ name: "Kitchen", isOpen: true, pricing: { gstRate: 5 } });
    expect(harness.docs["admin_stores_private/s1"]).toEqual({
      petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH",
    });
    expect(harness.docs["branch_secrets/SECRET_BRANCH"]).toEqual({ petpoojaRestId: "SECRET_REST" });

    const privateWrite = harness.writes.find((w) => w.path === "admin_stores_private/s1");
    const secretWrite = harness.writes.find((w) => w.path === "branch_secrets/SECRET_BRANCH");
    const deleteWrite = harness.writes.find((w) => w.path === "stores/s1");
    expect(privateWrite?.receiptReady).toBe(true);
    expect(secretWrite?.receiptReady).toBe(true);
    expect(deleteWrite?.data).toEqual({ petpoojaRestId: DELETE, partnerBranchId: DELETE });
    expect(privateWrite!.options).toEqual({ merge: true });

    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(receipt.receipt[0].before).toEqual(before);
    expect(receipt.receipt[0].applied).toBe(true);
  });

  it("only writes branch_secrets when BOTH ids exist", async () => {
    seed("s2", "admin_stores", { petpoojaRestId: "only_rest" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    expect(harness.docs["admin_stores_private/s2"]).toEqual({ petpoojaRestId: "only_rest" });
    expect(harness.docs).not.toHaveProperty("branch_secrets/only_rest");
  });

  it("refuses apply without a receipt path", async () => {
    seed("s3", "stores", { partnerBranchId: "b3" });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await expect(applyMoveOutletIdsPrivate(harness.db, planned.entries, "")).rejects.toThrow(/receipt/);
  });
});

describe("rollback", () => {
  it("restores ONLY the two moved fields from the full saved document", async () => {
    seed("s1", "stores", {
      name: "Kitchen", petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH", isOpen: true,
    });
    const planned = await planMoveOutletIdsPrivate(harness.db);
    await applyMoveOutletIdsPrivate(harness.db, planned.entries, receiptPath);
    // A legitimate edit after the apply must survive a rollback.
    harness.docs["stores/s1"].isOpen = false;
    harness.writes.length = 0;

    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(await rollbackMoveOutletIdsPrivate(harness.db, receipt)).toBe(1);
    expect(harness.docs["stores/s1"]).toEqual({
      name: "Kitchen", petpoojaRestId: "SECRET_REST", partnerBranchId: "SECRET_BRANCH", isOpen: false,
    });
  });
});

describe("cli", () => {
  it("defaults to plan and parses --apply / --rollback <file>", () => {
    expect(parseCliArgs(["node", "script"])).toEqual({ mode: "plan", receiptPath: undefined, rollbackPath: undefined });
    expect(parseCliArgs(["node", "script", "--apply", "--receipt", "r.json"])).toEqual({
      mode: "apply", receiptPath: "r.json", rollbackPath: undefined,
    });
    expect(parseCliArgs(["node", "script", "--rollback", "r.json"])).toEqual({
      mode: "rollback", receiptPath: undefined, rollbackPath: "r.json",
    });
    expect(() => parseCliArgs(["node", "script", "--rollback"])).toThrow(/--rollback needs/);
  });
});
