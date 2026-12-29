import { describe, expect, it } from "vitest";
import { createHmac } from "crypto";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { FieldValue } from "firebase-admin/firestore";
import {
  applyDeliveryOtpBackfill,
  assertOtpHmacSecret,
  parseBackfillMode,
  planDeliveryOtpBackfill,
  planDeliveryOtpBackfillAll,
  runDeliveryOtpBackfill,
} from "../../scripts/backfill/deliveryOtpBackfill";

/**
 * Hermetic tests for the ops-only delivery OTP backfill. The script is NOT run
 * here against a real project; these pin the pure plan, the dry-run default,
 * the secret gate, and the exact write shape (hash + plaintext deletion).
 */
const SECRET = "backfill_hermetic_secret";
const hashOf = (otp: string) => createHmac("sha256", SECRET).update(otp).digest("hex");

function fakeDb(orders: Record<string, Record<string, unknown>>) {
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const docs = Object.entries(orders).map(([id, data]) => ({ id, data: () => data }));
  const query: any = {
    orderBy: () => query,
    limit: () => query,
    startAfter: () => query,
    get: async () => ({ docs }),
  };
  return {
    updates,
    collection: () => ({
      ...query,
      doc: (id: string) => ({
        get: async () => ({ exists: id in orders, data: () => orders[id] }),
        update: async (patch: Record<string, unknown>) => {
          updates.push({ id, patch });
          orders[id] = { ...orders[id], ...patch };
        },
      }),
    }),
  };
}

describe("delivery OTP backfill plan (pure)", () => {
  it("hashes a plain 4-digit legacy code and drops the plaintext field", () => {
    const plan = planDeliveryOtpBackfill("order_1", { deliveryOtp: "1357" }, SECRET);
    expect(plan.action).toBe("hash");
    expect(plan.hash).toBe(hashOf("1357"));
    expect(plan.reason).not.toContain("1357");
  });

  it.each([
    ["no plaintext", {}],
    ["malformed plaintext", { deliveryOtp: "12ab" }],
    ["empty plaintext", { deliveryOtp: "   " }],
  ])("skips an order with %s", (_label, data) => {
    expect(planDeliveryOtpBackfill("order_2", data, SECRET).action).toBe("skip");
  });

  it("scrubs (never replaces) a verifier that already exists", () => {
    const withHash = planDeliveryOtpBackfill("order_3", {
      deliveryOtp: "1357", deliveryOtpHash: hashOf("2468"),
    }, SECRET);
    expect(withHash.action).toBe("scrub");
    expect("hash" in withHash).toBe(false);
    expect(planDeliveryOtpBackfill("order_4", {
      deliveryOtp: "1357", deliveryOtpVersion: 2,
    }, SECRET).action).toBe("scrub");
  });

  it("scrubs a consumed order without minting a new verifier", () => {
    const consumed = planDeliveryOtpBackfill("order_5", {
      deliveryOtp: "1357", deliveryOtpConsumedAt: "already_handed_over",
    }, SECRET);
    expect(consumed.action).toBe("scrub");
    expect("hash" in consumed).toBe(false);
  });

  it("requires the dedicated HMAC secret even for a read-only plan", () => {
    expect(() => assertOtpHmacSecret(undefined)).toThrow(/OTP_HMAC_SECRET/);
    expect(() => planDeliveryOtpBackfill("order_6", {}, "")).toThrow(/OTP_HMAC_SECRET/);
  });
});

describe("delivery OTP backfill CLI contract", () => {
  it("treats no arguments as a dry run and rejects unknown arguments", () => {
    expect(parseBackfillMode([])).toBe("plan");
    expect(parseBackfillMode(["--apply"])).toBe("apply");
    expect(() => parseBackfillMode(["--force"])).toThrow(/dry-run/);
  });

  it("scans without writing in the default dry-run mode", async () => {
    const db = fakeDb({ order_1: { deliveryOtp: "1357" }, order_2: { status: "placed" } });
    const summary = await runDeliveryOtpBackfill(db, [], SECRET);
    expect(summary).toMatchObject({ mode: "plan", scanned: 2, hashed: 1, skipped: 1 });
    expect(summary.plans.map((plan) => plan.hash)).toEqual([hashOf("1357"), undefined]);
    expect(db.updates).toEqual([]);
    await expect(runDeliveryOtpBackfill(db, [], undefined)).rejects.toThrow(/OTP_HMAC_SECRET/);
    expect(db.updates).toEqual([]);
  });

  it("writes only the hash and a plaintext deletion in apply mode with explicit target and receipt", async () => {
    // Operational-safety update: bare `["--apply"]` used to scrub against an
    // ambient default app with no project guard and no receipt. It now refuses;
    // apply needs an explicit target project AND a non-empty receipt path.
    const db = fakeDb({ order_1: { deliveryOtp: "1357", status: "out_for_delivery" } });
    await expect(runDeliveryOtpBackfill(db, ["--apply"], SECRET)).rejects.toThrow(
      /explicit target project/
    );
    expect(db.updates).toEqual([]);
    await expect(
      runDeliveryOtpBackfill(db, ["--apply"], SECRET, {
        projectId: "burgonomics-7faa8",
        env: {},
      })
    ).rejects.toThrow(/receipt path/);
    expect(db.updates).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "otp-backfill-test-"));
    try {
      const receiptPath = join(dir, "receipt.json");
      const summary = await runDeliveryOtpBackfill(db, ["--apply"], SECRET, {
        projectId: "burgonomics-7faa8",
        receiptPath,
        env: {},
      });
      expect(summary).toMatchObject({ mode: "apply", hashed: 1 });
      expect(db.updates).toHaveLength(1);
      const patch = db.updates[0].patch as Record<string, unknown>;
      expect(patch.deliveryOtpHash).toBe(hashOf("1357"));
      expect(patch.deliveryOtp).toBeInstanceOf(FieldValue);
      expect(existsSync(receiptPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-plans from a fresh snapshot before applying", async () => {
    const db = fakeDb({ order_1: { deliveryOtp: "1357", deliveryOtpHash: hashOf("9999") } });
    const planned = await planDeliveryOtpBackfillAll(db, SECRET);
    expect(planned.plans[0].action).toBe("scrub");
    const applied = await applyDeliveryOtpBackfill(db, planned.plans, SECRET);
    expect(applied).toMatchObject({ mode: "apply", scrubbed: 1 });
    expect((db.updates[0].patch as Record<string, unknown>).deliveryOtpHash).toBeUndefined();
  });
});
