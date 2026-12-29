import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Operational-safety contract tests for the one-off scripts under `scripts/backfill/`.
 * Every Firestore and Firebase Admin import is mocked hermetically; no test in this
 * file can reach a real Firebase project. Pins:
 *  - explicit target projectId passed to `initializeApp({ projectId }, name)` and `getFirestore(app)`;
 *  - refusal on ambient `GCLOUD_PROJECT` / `GOOGLE_CLOUD_PROJECT` mismatch before app init;
 *  - dry-run default (zero Firestore writes) and receipt requirement for every apply;
 *  - delivery OTP prod double-confirmation and plaintext scrub safety;
 *  - Phase-1 -> Phase-2 concurrent-edit fence on private-field strip migrations.
 */
const adminMock = vi.hoisted(() => {
  const apps: Array<{ name: string; options: Record<string, unknown> }> = [];
  const initializeApp = vi.fn((options: Record<string, unknown> = {}, name?: string) => {
    const app = { name: name ?? "[DEFAULT]", options: { ...options } };
    apps.push(app);
    return app;
  });
  const getApps = vi.fn(() => apps);
  const getFirestore = vi.fn();
  const FieldValue = {
    delete: () => "__FIELD_DELETE__",
    serverTimestamp: () => "__SERVER_TS__",
  };
  const FieldPath = { documentId: () => "__name__" };
  return { apps, initializeApp, getApps, getFirestore, FieldValue, FieldPath };
});

vi.mock("firebase-admin/app", () => ({
  initializeApp: adminMock.initializeApp,
  getApps: adminMock.getApps,
}));
vi.mock("firebase-admin/firestore", () => ({
  getFirestore: adminMock.getFirestore,
  FieldValue: adminMock.FieldValue,
  FieldPath: adminMock.FieldPath,
}));

import * as effectiveAt from "../../scripts/backfill/settlementEffectiveAt";
import * as paymentRefs from "../../scripts/backfill/settlementPaymentReferences";
import * as retireOps from "../../scripts/backfill/retireRefundedCaptureOps";
import * as otpBackfill from "../../scripts/backfill/deliveryOtpBackfill";
import * as costPrice from "../../scripts/backfill/productsCostPriceMigration";
import * as storePii from "../../scripts/backfill/adminStoresPrivatePiiMigration";

const STAGING = "burgonomics-7faa8";
const PROD = "burgonomics-prod";

interface FakeStore {
  docs: Record<string, Record<string, unknown>>;
  writes: Array<{ op: string; path: string; data: Record<string, unknown> }>;
  txCount: number;
  beforeTx?: (txIndex: number, docs: Record<string, Record<string, unknown>>) => void;
  db: any;
}

function makeFakeDb(initial: Record<string, Record<string, unknown>> = {}): FakeStore {
  const docs: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(initial)) docs[k] = structuredClone(v);
  const writes: FakeStore["writes"] = [];
  const state: FakeStore = { docs, writes, txCount: 0, db: null };

  const applyData = (
    key: string,
    data: Record<string, unknown>,
    merge: boolean,
    recordOp: "set" | "update" | "create"
  ) => {
    writes.push({ op: recordOp, path: key, data: { ...data } });
    const next = merge || recordOp === "update" ? { ...(docs[key] || {}) } : {};
    for (const [field, value] of Object.entries(data || {})) {
      if (value === "__FIELD_DELETE__") delete next[field];
      else next[field] = value;
    }
    docs[key] = next;
  };

  const docRef = (col: string, id: string): any => {
    const key = `${col}/${id}`;
    return {
      id,
      path: key,
      get: async () => ({
        id,
        path: key,
        exists: key in docs,
        data: () => (docs[key] ? { ...docs[key] } : undefined),
      }),
      set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) =>
        applyData(key, data, opts?.merge === true, "set"),
      update: async (data: Record<string, unknown>) => {
        if (!(key in docs)) throw new Error(`No document ${key}`);
        applyData(key, data, true, "update");
      },
      create: async (data: Record<string, unknown>) => {
        if (key in docs) throw Object.assign(new Error("ALREADY_EXISTS"), { code: 6 });
        applyData(key, data, false, "create");
      },
    };
  };

  const makeQuery = (
    col: string,
    filters: Array<[string, string, unknown]> = [],
    afterId?: string,
    limitN = Infinity
  ): any => {
    const q: any = {
      where: (f: string, op: string, v: unknown) => makeQuery(col, [...filters, [f, op, v]], afterId, limitN),
      orderBy: () => q,
      limit: (n: number) => makeQuery(col, filters, afterId, n),
      startAfter: (cursor: unknown) =>
        makeQuery(
          col,
          filters,
          typeof cursor === "string" ? cursor : String((cursor as { id?: unknown })?.id ?? ""),
          limitN
        ),
      doc: (id: string) => docRef(col, id),
      get: async () => {
        const rows = Object.keys(docs)
          .filter((key) => key.startsWith(`${col}/`))
          .filter((key) => !afterId || key.slice(col.length + 1) > afterId)
          .filter((key) =>
            filters.every(([field, , value]) => docs[key]?.[field] === value)
          )
          .sort()
          .slice(0, Number.isFinite(limitN) ? limitN : undefined)
          .map((key) => ({
            id: key.slice(col.length + 1),
            path: key,
            data: () => ({ ...docs[key] }),
          }));
        return { docs: rows, empty: rows.length === 0 };
      },
    };
    return q;
  };

  state.db = {
    collection: (col: string) => makeQuery(col),
    runTransaction: async (fn: (tx: any) => Promise<unknown>) => {
      const index = state.txCount++;
      state.beforeTx?.(index, docs);
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => ref.set(data, opts),
        update: (ref: any, data: any) => ref.update(data),
        create: (ref: any, data: any) => ref.create(data),
      };
      return fn(tx);
    },
  };
  return state;
}

const tmpDirs: string[] = [];
function tempFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backfill-safety-"));
  tmpDirs.push(dir);
  return path.join(dir, name);
}

async function captureJson(fn: () => Promise<void>): Promise<any> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return log.mock.calls.length ? JSON.parse(String(log.mock.calls[log.mock.calls.length - 1][0])) : undefined;
  } finally {
    log.mockRestore();
  }
}

beforeEach(() => {
  adminMock.apps.length = 0;
  adminMock.initializeApp.mockClear();
  adminMock.getApps.mockClear();
  adminMock.getFirestore.mockReset();
});

afterEach(() => {
  while (tmpDirs.length) fs.rmSync(tmpDirs.pop() as string, { recursive: true, force: true });
});

function expectBoundToProject(projectId: string) {
  expect(adminMock.initializeApp).toHaveBeenCalledTimes(1);
  expect(adminMock.initializeApp).toHaveBeenCalledWith(
    { projectId },
    expect.stringContaining(projectId)
  );
  expect(adminMock.getFirestore).toHaveBeenCalledTimes(1);
  expect(adminMock.getFirestore).toHaveBeenCalledWith(
    expect.objectContaining({ options: expect.objectContaining({ projectId }) })
  );
  const appArg = adminMock.getFirestore.mock.calls[0][0];
  expect(appArg).toBe(adminMock.apps[0]);
}

function expectNoFirebaseInit() {
  expect(adminMock.initializeApp).not.toHaveBeenCalled();
  expect(adminMock.getFirestore).not.toHaveBeenCalled();
}

describe("settlementEffectiveAt CLI safety", () => {
  const stagingEnv = { BACKFIRE_PROJECT: STAGING, STAGING_BACKFILL_CONFIRM: "yes" };

  it("defaults to dry-run with zero writes and binds Firestore to the validated project app", async () => {
    const fake = makeFakeDb({
      "orders/o1": { paymentChannel: "cash", createdAt: "2026-11-20T10:00:00.000Z" },
    });
    adminMock.getFirestore.mockReturnValue(fake.db);

    const out = await captureJson(() => effectiveAt.cli({ ...stagingEnv }, []));
    expect(out).toMatchObject({ mode: "plan", projectId: STAGING, written: 0, planned: 1, scanned: 1 });
    expect(fake.writes).toHaveLength(0);
    expect(fake.docs["orders/o1"].settlementEffectiveAtMs).toBeUndefined();
    expectBoundToProject(STAGING);
  });

  it("reuses the existing named app across repeated CLI invocations without collision", async () => {
    const fake = makeFakeDb({ "orders/o1": { paymentChannel: "cash", createdAt: "2026-11-20T10:00:00.000Z" } });
    adminMock.getFirestore.mockReturnValue(fake.db);
    await captureJson(() => effectiveAt.cli({ ...stagingEnv }, []));
    await captureJson(() => effectiveAt.cli({ ...stagingEnv }, []));
    expect(adminMock.initializeApp).toHaveBeenCalledTimes(1);
    expect(adminMock.getFirestore).toHaveBeenCalledTimes(2);
  });

  it("refuses --apply without BACKFILL_RECEIPT_PATH before any app or write", async () => {
    const fake = makeFakeDb({ "orders/o1": { paymentChannel: "cash", createdAt: "2026-11-20T10:00:00.000Z" } });
    adminMock.getFirestore.mockReturnValue(fake.db);
    await expect(effectiveAt.cli({ ...stagingEnv }, ["--apply"])).rejects.toThrow(/BACKFILL_RECEIPT_PATH/);
    await expect(
      effectiveAt.cli({ ...stagingEnv, BACKFILL_MODE: "apply", BACKFILL_RECEIPT_PATH: " " }, [])
    ).rejects.toThrow(/BACKFILL_RECEIPT_PATH/);
    expectNoFirebaseInit();
    expect(fake.writes).toHaveLength(0);
  });

  it("refuses a mismatched GCLOUD_PROJECT or GOOGLE_CLOUD_PROJECT before app init", async () => {
    for (const extra of [{ GCLOUD_PROJECT: PROD }, { GOOGLE_CLOUD_PROJECT: "other-proj" }]) {
      adminMock.initializeApp.mockClear();
      await expect(
        effectiveAt.cli({ ...stagingEnv, ...extra, BACKFILL_RECEIPT_PATH: tempFile("r.json") }, ["--apply"])
      ).rejects.toThrow(/conflicts with target project/);
      await expect(effectiveAt.cli({ ...stagingEnv, ...extra }, [])).rejects.toThrow(
        /conflicts with target project/
      );
      expectNoFirebaseInit();
    }
  });

  it("applies with --apply and receipt path through the project-bound Firestore client", async () => {
    const fake = makeFakeDb({ "orders/o1": { paymentChannel: "cash", createdAt: "2026-11-20T10:00:00.000Z" } });
    adminMock.getFirestore.mockReturnValue(fake.db);
    const receiptPath = tempFile("receipt.json");
    const out = await captureJson(() =>
      effectiveAt.cli({ ...stagingEnv, BACKFILL_RECEIPT_PATH: receiptPath, GCLOUD_PROJECT: STAGING }, ["--apply"])
    );
    expect(out).toMatchObject({ mode: "apply", written: 1 });
    expect(fake.docs["orders/o1"].settlementEffectiveAtMs).toBe(Date.parse("2026-11-20T10:00:00.000Z"));
    expect(fs.existsSync(receiptPath)).toBe(true);
    expectBoundToProject(STAGING);
  });
});

describe("settlementPaymentReferences CLI and app binding", () => {
  const stagingEnv = { BACKFIRE_PROJECT: STAGING, STAGING_BACKFILL_CONFIRM: "yes" };

  it("dry-run is default and uses named app + getFirestore(app)", async () => {
    const fake = makeFakeDb({
      "settlement_payments/br1_2026-11": {
        branchId: "br1",
        monthKey: "2026-11",
        payments: [{ reference: "UTR1", paidAtMs: 1000, settledNetPaise: 5000 }],
      },
    });
    adminMock.getFirestore.mockReturnValue(fake.db);
    const out = await captureJson(() => paymentRefs.cli({ ...stagingEnv }, []));
    expect(out).toMatchObject({ mode: "plan", written: 0, plannedClaims: 1 });
    expect(fake.writes).toHaveLength(0);
    expectBoundToProject(STAGING);
  });

  it("requires receipt on staging apply too and fails on ambient project mismatch", async () => {
    await expect(paymentRefs.cli({ ...stagingEnv, BACKFILL_MODE: "apply" }, [])).rejects.toThrow(
      /BACKFILL_RECEIPT_PATH/
    );
    await expect(
      paymentRefs.cli(
        { ...stagingEnv, BACKFILL_MODE: "apply", GCLOUD_PROJECT: PROD, BACKFILL_RECEIPT_PATH: tempFile("r.json") },
        []
      )
    ).rejects.toThrow(/GCLOUD_PROJECT/);
    await expect(
      paymentRefs.cli({ ...stagingEnv, GCLOUD_PROJECT: PROD }, [])
    ).rejects.toThrow(/GCLOUD_PROJECT/);
    expectNoFirebaseInit();
  });

  it("refuses a pre-existing named app whose projectId does not match target", () => {
    adminMock.apps.push({
      name: paymentRefs.backfillAppName(STAGING),
      options: { projectId: PROD },
    });
    expect(() => paymentRefs.initialiseBackfillApp(STAGING, stagingEnv)).toThrow(/does not match/);
    expect(adminMock.initializeApp).not.toHaveBeenCalled();
  });
});

describe("retireRefundedCaptureOps CLI and app binding", () => {
  const stagingEnv = { BACKFIRE_PROJECT: STAGING, STAGING_BACKFILL_CONFIRM: "yes" };
  const seed = {
    "orders/ord_1": {
      captureFulfillmentState: "refunded",
      captureFulfillment: { state: "refunded", paymentId: "pay_1" },
      captureStall: { paymentId: "pay_1", failedAttempts: 1 },
    },
    "unmatched_payments/ump_gate_pay_1": { status: "needs_review", alertDelivery: { state: "pending" } },
  };

  it("defaults to plan with zero writes and binds Firestore to target app", async () => {
    const fake = makeFakeDb(seed);
    adminMock.getFirestore.mockReturnValue(fake.db);
    const out = await captureJson(() => retireOps.cli({ ...stagingEnv }, []));
    expect(out).toMatchObject({ mode: "plan", projectId: STAGING, ordersWritten: 0, casesWritten: 0 });
    expect(fake.writes).toHaveLength(0);
    expectBoundToProject(STAGING);
  });

  it("refuses apply without receipt and refuses mismatched ambient project", async () => {
    await expect(retireOps.cli({ ...stagingEnv }, ["--apply"])).rejects.toThrow(/BACKFILL_RECEIPT_PATH/);
    await expect(
      retireOps.cli({ ...stagingEnv, BACKFILL_RECEIPT_PATH: tempFile("r.json"), GOOGLE_CLOUD_PROJECT: PROD }, ["--apply"])
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    expectNoFirebaseInit();
  });
});

describe("deliveryOtpBackfill CLI project, prod and receipt guards", () => {
  const secretEnv = { OTP_HMAC_SECRET: "hermetic_secret", BACKFIRE_PROJECT: STAGING };

  it("dry-run prints intended counts without deleting anything and binds named app", async () => {
    const fake = makeFakeDb({ "orders/o1": { deliveryOtp: "1357" } });
    adminMock.getFirestore.mockReturnValue(fake.db);
    const out = await captureJson(() => otpBackfill.cli({ ...secretEnv }, []));
    expect(out).toMatchObject({ mode: "plan", scanned: 1, hashed: 1 });
    expect(fake.writes).toHaveLength(0);
    expect(fake.docs["orders/o1"].deliveryOtp).toBe("1357");
    expect(JSON.stringify(out)).not.toContain(fake.docs["orders/o1"].deliveryOtpHash);
    expectBoundToProject(STAGING);
  });

  it("refuses --apply without explicit project, without receipt, or with GCLOUD mismatch", async () => {
    await expect(
      otpBackfill.cli({ OTP_HMAC_SECRET: "s" }, ["--apply"])
    ).rejects.toThrow(/explicit target project/);
    await expect(
      otpBackfill.cli({ OTP_HMAC_SECRET: "s", BACKFIRE_PROJECT: STAGING }, ["--apply"])
    ).rejects.toThrow(/receipt/i);
    await expect(
      otpBackfill.cli(
        { ...secretEnv, GCLOUD_PROJECT: PROD, BACKFILL_RECEIPT_PATH: tempFile("r.json") },
        ["--apply"]
      )
    ).rejects.toThrow(/GCLOUD_PROJECT/);
    expectNoFirebaseInit();
  });

  it("refuses production unless ALLOW_PROD_OTP_SCRUB=true AND --project burgonomics-prod both match", async () => {
    // Env alone (even with ALLOW_PROD_OTP_SCRUB=true) is not enough: needs --project flag.
    await expect(
      otpBackfill.cli(
        {
          OTP_HMAC_SECRET: "s",
          BACKFIRE_PROJECT: PROD,
          ALLOW_PROD_OTP_SCRUB: "true",
          BACKFILL_RECEIPT_PATH: tempFile("r.json"),
        },
        ["--apply"]
      )
    ).rejects.toThrow(/ALLOW_PROD_OTP_SCRUB=true/);

    // --project prod without ALLOW_PROD_OTP_SCRUB=true is refused too.
    await expect(
      otpBackfill.cli(
        { OTP_HMAC_SECRET: "s", BACKFILL_RECEIPT_PATH: tempFile("r.json") },
        ["--apply", "--project", PROD]
      )
    ).rejects.toThrow(/ALLOW_PROD_OTP_SCRUB=true/);

    expectNoFirebaseInit();
  });

  it("permits explicitly double-confirmed prod scrub and removes plaintext with receipt", async () => {
    const fake = makeFakeDb({ "orders/o1": { deliveryOtp: "4242" } });
    adminMock.getFirestore.mockReturnValue(fake.db);
    const receiptPath = tempFile("otp-receipt.json");
    const out = await captureJson(() =>
      otpBackfill.cli(
        { OTP_HMAC_SECRET: "s", ALLOW_PROD_OTP_SCRUB: "true", BACKFILL_RECEIPT_PATH: receiptPath },
        ["--apply", "--project", PROD]
      )
    );
    expect(out).toMatchObject({ mode: "apply", projectId: PROD, hashed: 1 });
    expect("deliveryOtp" in fake.docs["orders/o1"]).toBe(false);
    expect(fake.docs["orders/o1"].deliveryOtpHash).toEqual(expect.any(String));
    expect(fs.existsSync(receiptPath)).toBe(true);
    expectBoundToProject(PROD);
  });
});

describe("productsCostPriceMigration / adminStoresPrivatePiiMigration project binding", () => {
  it("products CLI fails on GCLOUD mismatch before app creation and binds named app in plan", async () => {
    await expect(
      costPrice.cli({ BACKFIRE_PROJECT: STAGING, STAGING_BACKFILL_CONFIRM: "yes", GCLOUD_PROJECT: PROD })
    ).rejects.toThrow(/GCLOUD_PROJECT/);
    expectNoFirebaseInit();

    const fake = makeFakeDb({ "products/p1": { name: "Burger", costPrice: 64 } });
    adminMock.getFirestore.mockReturnValue(fake.db);
    const out = await captureJson(() =>
      costPrice.cli({ BACKFIRE_PROJECT: STAGING, STAGING_BACKFILL_CONFIRM: "yes" })
    );
    expect(out).toMatchObject({ mode: "plan", planned: 1, writes: 0 });
    expect(fake.writes).toHaveLength(0);
    expectBoundToProject(STAGING);
  });

  it("adminStores PII CLI fails on GOOGLE_CLOUD_PROJECT mismatch before app creation", async () => {
    await expect(
      storePii.cli({ BACKFIRE_PROJECT: STAGING, STAGING_BACKFILL_CONFIRM: "yes", GOOGLE_CLOUD_PROJECT: "prod" })
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    expectNoFirebaseInit();
  });
});

describe("Phase-1 -> Phase-2 concurrent-edit strip fence", () => {
  it("products: concurrent costPrice edit survives strip, skips whole doc, then re-run migrates cleanly", async () => {
    const fake = makeFakeDb({ "products/p1": { name: "Burger", price: 180, costPrice: 64 } });
    const receiptPath = tempFile("cost-receipt.json");
    const planned = await costPrice.planProductsCostPriceMigration(fake.db);
    expect(planned.entries).toHaveLength(1);

    // Simulate an admin editing costPrice AFTER Phase 1 snapshot but before Phase 2 strip.
    let edited = false;
    fake.beforeTx = () => {
      if (!edited) {
        edited = true;
        fake.docs["products/p1"].costPrice = 99;
      }
    };

    const applied = await costPrice.applyProductsCostPriceMigration(fake.db, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.skippedConcurrentEdit).toBe(1);
    expect(applied.receipt[0]).toMatchObject({ concurrentEdit: true, copiedFields: [] });
    expect(applied.receipt[0].applied).not.toBe(true);
    // Newer public value survived and no stale Phase-1 value was copied over private.
    expect(fake.docs["products/p1"]).toEqual({ name: "Burger", price: 180, costPrice: 99 });
    expect(fake.docs["products_private/p1"]).toBeUndefined();
    expect(fake.writes).toHaveLength(0);

    const onDisk = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    expect(onDisk.receipt[0].concurrentEdit).toBe(true);

    // Operator re-runs cleanly: no concurrent writer now -> newer value moves safely.
    const replanned = await costPrice.planProductsCostPriceMigration(fake.db);
    const reapplied = await costPrice.applyProductsCostPriceMigration(fake.db, replanned.entries, receiptPath);
    expect(reapplied).toMatchObject({ written: 1, skippedConcurrentEdit: 0 });
    expect(fake.docs["products_private/p1"].costPrice).toBe(99);
    expect("costPrice" in fake.docs["products/p1"]).toBe(false);
    expect(fake.docs["products/p1"].name).toBe("Burger");
  });

  it("products: field absent in Phase 1 is never deleted if it appears before Phase 2", async () => {
    const fake = makeFakeDb({ "products/p1": { name: "Burger", costPrice: 64 } });
    const receiptPath = tempFile("cost-receipt.json");
    const planned = await costPrice.planProductsCostPriceMigration(fake.db);
    // Concurrent writer already stripped costPrice itself; doc now only has clean fields.
    fake.beforeTx = (_i, docs) => {
      delete docs["products/p1"].costPrice;
    };
    const applied = await costPrice.applyProductsCostPriceMigration(fake.db, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.skippedConcurrentEdit).toBe(1);
    expect(fake.docs["products/p1"]).toEqual({ name: "Burger" });
    expect(fake.writes).toHaveLength(0);
  });

  it("adminStores PII: concurrent edit to one private field aborts whole-doc strip and re-run migrates cleanly", async () => {
    const initial = {
      title: "Surat Adajan",
      isOpen: true,
      email: "manager@example.com",
      managerPhone: "+919999999999",
    };
    const fake = makeFakeDb({ "admin_stores/s1": initial });
    const receiptPath = tempFile("pii-receipt.json");
    const planned = await storePii.planAdminStoresPrivatePiiMigration(fake.db);
    expect(planned.entries).toHaveLength(1);

    let edited = false;
    fake.beforeTx = () => {
      if (!edited) {
        edited = true;
        fake.docs["admin_stores/s1"].managerPhone = "+918888888888";
        // Also add a private key that was ABSENT in Phase 1: must never be deleted.
        fake.docs["admin_stores/s1"].webhookUrl = "https://new-hook.example";
      }
    };

    const applied = await storePii.applyAdminStoresPrivatePiiMigration(fake.db, planned.entries, receiptPath);
    expect(applied.written).toBe(0);
    expect(applied.skippedConcurrentEdit).toBe(1);
    expect(applied.receipt[0].concurrentEdit).toBe(true);
    expect(applied.receipt[0].copiedFields).toEqual([]);
    expect(fake.writes).toHaveLength(0);
    expect(fake.docs["admin_stores/s1"]).toEqual({
      ...initial,
      managerPhone: "+918888888888",
      webhookUrl: "https://new-hook.example",
    });
    expect(fake.docs["admin_stores_private/s1"]).toBeUndefined();

    // Clean operator re-run migrates the newer values, leaves the newly added field
    // (now in Phase 1 of the re-run) migrated too, and keeps public keys untouched.
    fake.beforeTx = undefined;
    const replanned = await storePii.planAdminStoresPrivatePiiMigration(fake.db);
    const reapplied = await storePii.applyAdminStoresPrivatePiiMigration(fake.db, replanned.entries, receiptPath);
    expect(reapplied).toMatchObject({ written: 1, skippedConcurrentEdit: 0 });
    expect(fake.docs["admin_stores_private/s1"]).toMatchObject({
      email: "manager@example.com",
      managerPhone: "+918888888888",
      webhookUrl: "https://new-hook.example",
    });
    expect(fake.docs["admin_stores/s1"]).toEqual({ title: "Surat Adajan", isOpen: true });
  });
});
