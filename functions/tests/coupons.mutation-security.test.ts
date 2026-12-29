import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "http";
import type { AddressInfo } from "net";

/**
 * Coupon mutation security fixes:
 *  1. `createCoupon` existence check + COUPON_CODE_TAKEN guard + merge write run
 *     inside ONE `db.runTransaction` (two concurrent regional mints of one new
 *     code cannot both pass and have the loser overwrite the winner); a thrown
 *     `COUPON_CODE_TAKEN` keeps its 409 + code.
 *  2. `createCoupon` (`coupon.create` / `coupon.update`), `setCouponActive`
 *     (`coupon.active`) and `issueCouponToCustomer` (`coupon.issue`) write an
 *     `admin_audit_logs` row post-commit via the shared `writeAuditLog`, with
 *     actor uid + authoritative role, target code, before/after summary and no
 *     customer PII beyond uid; re-issues carry `reissued: true` and a refused
 *     write never emits an audit row.
 *  3. `listCouponUsage` never gives regional staff the coupon's global
 *     committed/reserved counters alongside branch-filtered rows — non-brand
 *     callers get branch-scoped sums over their visible rows; brand staff still
 *     get the real stored counters.
 *  4. HTTP `/coupons/create`, `/coupons/active`, `/coupons/issue` mount
 *     `couponMutateLimiter` (20 per 15 min per caller+route, after `requireRole`).
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const store = new Map<string, any>();
  const tokens: Record<string, Record<string, unknown>> = {};
  const flags = { auditAddFails: false };

  const verifyIdToken = vi.fn(async (token: string) => {
    const decoded = tokens[token];
    if (!decoded) throw new Error("invalid token");
    return { ...decoded };
  });

  const clone = (v: any) => JSON.parse(JSON.stringify(v));
  const applySet = (path: string, data: any, opts?: any) => {
    const existing = store.get(path);
    store.set(
      path,
      opts?.merge && existing && typeof existing === "object"
        ? { ...existing, ...data }
        : { ...data }
    );
  };
  const applyUpdate = (path: string, data: any) => {
    store.set(path, { ...(store.get(path) || {}), ...data });
  };

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    path,
    get: async () => ({
      exists: store.has(path),
      id: path.split("/").pop(),
      data: () => (store.has(path) ? clone(store.get(path)) : undefined),
    }),
    set: async (data: any, opts?: any) => applySet(path, data, opts),
    update: async (data: any) => applyUpdate(path, data),
    create: async (data: any) => applySet(path, data),
    delete: async () => void store.delete(path),
    collection: (sub: string) => colRef(`${path}/${sub}`),
  });

  const query = (path: string) => {
    const filters: Array<[string, string, unknown]> = [];
    const orders: Array<[string, string]> = [];
    let limitCount: number | null = null;
    const q: any = {
      where: (field: string, op: string, value: unknown) => {
        filters.push([field, op, value]);
        return q;
      },
      orderBy: (field: string, dir?: string) => {
        orders.push([field, dir || "asc"]);
        return q;
      },
      limit: (n: number) => {
        limitCount = n;
        return q;
      },
      startAfter: () => q,
      get: async () => {
        const prefix = `${path}/`;
        let matched = [...store.entries()]
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
          .map(([key, value]) => ({
            id: key.slice(prefix.length),
            ref: docRef(key),
            data: () => clone(value),
          }))
          .filter((entry) =>
            filters.every(([field, op, expected]) => {
              const actual = (entry.data() as any)?.[field];
              if (op === "==") return actual === expected;
              if (op === "in") return Array.isArray(expected) && expected.includes(actual);
              return true;
            })
          );
        for (const [field, dir] of [...orders].reverse()) {
          matched = matched.sort((a, b) => {
            const av = (a.data() as any)?.[field];
            const bv = (b.data() as any)?.[field];
            const cmp = av > bv ? 1 : av < bv ? -1 : 0;
            return dir === "desc" ? -cmp : cmp;
          });
        }
        if (limitCount !== null) matched = matched.slice(0, limitCount);
        return { docs: matched, size: matched.length, empty: matched.length === 0 };
      },
    };
    return q;
  };

  const colRef = (name: string): any => {
    const q = query(name);
    return {
      doc: (id?: string) => docRef(`${name}/${id ?? `auto_${store.size}`}`),
      where: q.where,
      orderBy: q.orderBy,
      limit: q.limit,
      get: q.get,
      add: async (data: any) => {
        if (name === "admin_audit_logs" && flags.auditAddFails) {
          throw new Error("audit datastore unavailable");
        }
        const id = `audit_${store.size}_${Math.random().toString(36).slice(2, 8)}`;
        store.set(`${name}/${id}`, clone(data));
        return { id, path: `${name}/${id}` };
      },
    };
  };

  // Serializing transaction double: writes apply only on callback success, and
  // a delayed tx.get widens the read-check-write window so a non-transactional
  // implementation reliably loses the race.
  let txQueue: Promise<unknown> = Promise.resolve();
  const db: any = {
    collection: colRef,
    runTransaction: (fn: any) => {
      const run = txQueue.then(async () => {
        const writes: Array<() => void> = [];
        const tx = {
          get: async (ref: any) => {
            await new Promise((r) => setTimeout(r, 5));
            return ref.get();
          },
          set: (ref: any, data: any, opts?: any) => {
            writes.push(() => applySet(ref.path, data, opts));
          },
          update: (ref: any, data: any) => {
            writes.push(() => applyUpdate(ref.path, data));
          },
        };
        const result = await fn(tx);
        for (const apply of writes) apply();
        return result;
      });
      txQueue = run.catch(() => undefined);
      return run;
    },
    getAll: async (...refs: any[]) =>
      refs.map((ref) => ({ id: ref.id, exists: store.has(ref.path), data: () => store.get(ref.path) })),
  };

  const firestoreFn: any = vi.fn(() => db);
  firestoreFn.FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    delete: () => ({ __deleted: true }),
  };

  return { store, tokens, flags, verifyIdToken, db, firestoreFn };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_SERVER_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: unknown) => ({ __arrayUnion: item }),
    delete: () => ({ __deleted: true }),
  };
  h.firestoreFn.FieldValue = FieldValue;
  const namespace = {
    default: {
      firestore: h.firestoreFn,
      auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
      messaging: vi.fn(() => ({})),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: h.firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => ({})),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
  return namespace;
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
  createCoupon,
  setCouponActive,
  issueCouponToCustomer,
  listCouponUsage,
} from "../src/modules/coupons/couponService";
import { app } from "../src/index";

let server: Server;
let baseUrl: string;
const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const BRAND = { uid: "brand_mut", role: "brand_owner" };
const REGIONAL_A = { uid: "reg_a", role: "regional_manager" };

function auditRows() {
  return [...h.store.entries()]
    .filter(([path]) => path.startsWith("admin_audit_logs/"))
    .map(([, data]) => data as Record<string, any>);
}

beforeEach(() => {
  h.store.clear();
  h.flags.auditAddFails = false;
  for (const key of Object.keys(h.tokens)) delete h.tokens[key];
  h.store.set(`admins/${BRAND.uid}`, { role: "brand_owner", active: true, branchIds: [] });
  h.store.set(`admins/${REGIONAL_A.uid}`, {
    role: "regional_manager",
    active: true,
    branchIds: ["BRANCH_A"],
  });
});

describe("coupon admin audit logs", () => {
  it("records coupon.create with actor uid/role, targetId and before/after summary (and survives audit outage)", async () => {
    const summary = await createCoupon(
      { code: "SAVE15", title: "Fifteen off", discountType: "percent", value: 15, maxDiscount: 100, branchScope: "all" },
      BRAND
    );
    expect(summary.value).toBe(15);

    let rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUid: BRAND.uid,
      action: "coupon.create",
      targetType: "coupon",
      targetId: "SAVE15",
    });
    expect(rows[0].metadata).toMatchObject({
      actorRole: "brand_owner",
      before: null,
      after: { discountType: "percent", value: 15, maxDiscount: 100, branchScope: "all", active: true },
    });
    expect(rows[0].expiresAt).toBeDefined();

    // Brand update of an existing code logs coupon.update with before + after.
    await createCoupon(
      { code: "SAVE15", discountType: "percent", value: 20, branchScope: "all" },
      BRAND
    );
    rows = auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ action: "coupon.update", targetId: "SAVE15" });
    expect(rows[1].metadata.before).toMatchObject({ value: 15 });
    expect(rows[1].metadata.after).toMatchObject({ value: 20 });

    // An audit-store outage never fails or rolls back an already committed write.
    h.flags.auditAddFails = true;
    const stillOk = await createCoupon(
      { code: "AUDOUT", discountType: "flat", value: 40 },
      BRAND
    );
    expect(stillOk.code).toBe("AUDOUT");
    expect(h.store.get("coupons/AUDOUT").value).toBe(40);
    expect(auditRows()).toHaveLength(2);
  });

  it("never writes an audit row when createCoupon is refused (COUPON_CODE_TAKEN keeps 409 + code)", async () => {
    await createCoupon({ code: "TAKEN10", discountType: "flat", value: 50 }, BRAND);
    const beforeAudits = auditRows().length;
    // Regional caller tries to mint (merge-overwrite) the already existing code.
    await expect(
      createCoupon(
        { code: "TAKEN10", discountType: "flat", value: 1, branchScope: ["BRANCH_A"] },
        REGIONAL_A
      )
    ).rejects.toMatchObject({ code: "COUPON_CODE_TAKEN", statusCode: 409 });
    expect(h.store.get("coupons/TAKEN10").value).toBe(50);
    expect(auditRows()).toHaveLength(beforeAudits);
  });

  it("records coupon.active with before/after active flags and authoritative actor role", async () => {
    await createCoupon({ code: "SWITCH1", discountType: "flat", value: 30 }, BRAND);
    const res = await setCouponActive({ code: "SWITCH1", active: false }, BRAND);
    expect(res).toEqual({ code: "SWITCH1", active: false });
    const rows = auditRows();
    expect(rows.at(-1)).toMatchObject({
      actorUid: BRAND.uid,
      action: "coupon.active",
      targetType: "coupon",
      targetId: "SWITCH1",
    });
    expect(rows.at(-1)!.metadata).toMatchObject({
      actorRole: "brand_owner",
      before: { active: true },
      after: { active: false },
    });
  });

  it("records coupon.issue on first issue and marks re-issue distinctly (no customer PII beyond uid)", async () => {
    const first = await issueCouponToCustomer(
      { code: "GIFT10", customerId: "cust_uid_only", discountType: "flat", value: 50 },
      BRAND
    );
    expect(first.value).toBe(50);
    await issueCouponToCustomer(
      { code: "GIFT10", customerId: "cust_uid_only", discountType: "flat", value: 75 },
      BRAND
    );

    const rows = auditRows().filter((r) => r.action === "coupon.issue");
    expect(rows).toHaveLength(2);
    expect(rows[0].targetId).toBe("GIFT10");
    expect(rows[0].metadata).toMatchObject({
      actorRole: "brand_owner",
      reissued: false,
      customerId: "cust_uid_only",
      before: null,
      after: { value: 50, customerScope: "cust_uid_only" },
    });
    expect(rows[1].metadata).toMatchObject({
      reissued: true,
      customerId: "cust_uid_only",
      before: { value: 50 },
      after: { value: 75 },
    });
    const serialized = JSON.stringify(rows.map((r) => r.metadata));
    for (const piiKey of ["customerName", "customerEmail", "customerPhone", "email", "phone"]) {
      expect(serialized).not.toContain(piiKey);
    }
  });
});

describe("createCoupon — atomic check-then-write (race fix)", () => {
  it("two concurrent regional mints of the SAME new code: exactly one succeeds, loser gets 409, no overwrite", async () => {
    const mk = (value: number) =>
      createCoupon(
        { code: "RACEMINT", discountType: "flat", value, branchScope: ["BRANCH_A"] },
        REGIONAL_A
      );
    const results = await Promise.allSettled([mk(100), mk(900)]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const bad = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect((bad[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "COUPON_CODE_TAKEN",
      statusCode: 409,
    });
    const winnerValue = (ok[0] as PromiseFulfilledResult<any>).value.value;
    expect(h.store.get("coupons/RACEMINT").value).toBe(winnerValue);
    // Exactly one coupon.create audit row for the winning commit.
    expect(auditRows().filter((r) => r.targetId === "RACEMINT")).toHaveLength(1);
  });
});

describe("listCouponUsage — non-brand counters never leak global committed/reserved", () => {
  beforeEach(() => {
    const future = Date.now() + 60_000;
    h.store.set("coupons/BRANCH_CODE", {
      code: "BRANCH_CODE",
      active: true,
      discountType: "flat",
      value: 20,
      branchScope: ["BRANCH_A"],
    });
    const redemption = (id: string, branchId: string | null, status: string, extra: Record<string, any> = {}) =>
      h.store.set(`coupon_redemptions/${id}`, {
        code: "BRANCH_CODE",
        orderId: id,
        customerId: `cust_${id}`,
        branchId,
        discount: 20,
        status,
        reservedAtMs: 1000,
        ...extra,
      });
    redemption("ord_a_c1", "BRANCH_A", "committed");
    redemption("ord_a_c2", "BRANCH_A", "committed");
    redemption("ord_a_r1", "BRANCH_A", "reserved", { expiresAtMs: future });
    redemption("ord_b_c1", "BRANCH_B", "committed");
    redemption("ord_b_r1", "BRANCH_B", "reserved", { expiresAtMs: future });
    redemption("ord_null_c1", null, "committed");
    // Global stats: 4 committed + 2 reserved.
    h.store.set("coupon_stats/BRANCH_CODE", {
      committed: 4,
      reservations: {
        r1: { expiresAtMs: future },
        r2: { expiresAtMs: future },
      },
    });
  });

  it("gives a regional manager branch-scoped sums over visible rows only (no global counters)", async () => {
    // Note: BRANCH_CODE scope is [BRANCH_A], held fully by REGIONAL_A.
    const usage = await listCouponUsage("BRANCH_CODE", REGIONAL_A, 100);
    expect(usage.rows.map((r) => r.orderId).sort()).toEqual(["ord_a_c1", "ord_a_c2", "ord_a_r1"]);
    expect(usage.committed).toBe(2); // NOT global 4, and NOT including ord_b_c1 / ord_null_c1
    expect(usage.reserved).toBe(1); // NOT global 2
    expect(usage.countersScopedToBranch).toBe(true);
  });

  it("still gives brand staff the real stored global counters and full row set", async () => {
    const usage = await listCouponUsage("BRANCH_CODE", BRAND, 100);
    expect(usage.rows).toHaveLength(6);
    expect(usage.committed).toBe(4);
    expect(usage.reserved).toBe(2);
    expect(usage.countersScopedToBranch).toBeUndefined();
  });
});

describe("HTTP coupon mutate routes — couponMutateLimiter (20 / 15 min, after requireRole)", () => {
  async function postCoupon(path: string, token: string, body: Record<string, unknown>, ip: string) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "x-forwarded-for": ip,
      },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, any>,
      limit: res.headers.get("ratelimit-limit"),
      remaining: res.headers.get("ratelimit-remaining"),
    };
  }

  it("enforces 20/15min per route on all three mutation routes while keeping separate per-route budgets", async () => {
    const uid = "brand_rl_mut";
    h.store.set(`admins/${uid}`, { role: "brand_owner", active: true, branchIds: [] });
    h.store.set(`users/${uid}`, { uid, active: true });
    const token = `tok_${uid}`;
    h.tokens[token] = { uid, role: "brand_owner" };
    const ip = "203.0.113.201";

    // /coupons/create: first 20 pass limiter and reach body validation (400 COUPON_INVALID).
    for (let i = 0; i < 20; i++) {
      const res = await postCoupon("/coupons/create", token, {}, ip);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("COUPON_INVALID");
      if (i === 0) {
        expect(res.limit).toBe("20");
        expect(res.remaining).toBe("19");
      }
    }
    const exhausted = await postCoupon("/coupons/create", token, {}, ip);
    expect(exhausted.status).toBe(429);
    expect(exhausted.body.code).toBe("RATE_LIMITED");

    // Same caller, sibling mutation routes: independent counter — 20 pass, 21st 429s.
    for (const route of ["/coupons/active", "/coupons/issue"] as const) {
      for (let i = 0; i < 20; i++) {
        const res = await postCoupon(route, token, {}, ip);
        expect(res.status).toBe(400);
        if (i === 0) expect(res.remaining).toBe("19");
      }
      const over = await postCoupon(route, token, {}, ip);
      expect(over.status).toBe(429);
      expect(over.body.code).toBe("RATE_LIMITED");
    }
  });

  it("sits AFTER requireRole: an unauthorized customer gets 403 (never consumes/escalates to coupon 429)", async () => {
    const uid = "cust_not_coupon_staff";
    h.store.set(`users/${uid}`, { uid, active: true });
    const token = `tok_${uid}`;
    h.tokens[token] = { uid, role: "customer" };
    for (let i = 0; i < 22; i++) {
      const res = await postCoupon(
        "/coupons/create",
        token,
        { code: "NOPE10", discountType: "flat", value: 10 },
        "203.0.113.202"
      );
      expect(res.status).toBe(403);
    }
    expect(h.store.has("coupons/NOPE10")).toBe(false);
  });

  it("lets a brand staff mutation reach the real service (and writes its audit row)", async () => {
    const uid = "brand_rl_ok";
    h.store.set(`admins/${uid}`, { role: "brand_owner", active: true, branchIds: [] });
    h.store.set(`users/${uid}`, { uid, active: true });
    const token = `tok_${uid}`;
    h.tokens[token] = { uid, role: "brand_owner" };
    const res = await postCoupon(
      "/coupons/create",
      token,
      { code: "HTTPMUT1", discountType: "flat", value: 25 },
      "203.0.113.203"
    );
    expect(res.status).toBe(200);
    expect(res.remaining).toBe("19");
    expect(h.store.get("coupons/HTTPMUT1").value).toBe(25);
    expect(auditRows().some((r) => r.targetId === "HTTPMUT1" && r.action === "coupon.create")).toBe(true);
  });
});
