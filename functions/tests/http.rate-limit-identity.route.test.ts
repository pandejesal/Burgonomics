import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * HTTP surface hardening, findings 1 and 2.
 *
 * (1) The general limiter was IP-only. Because the service runs up to
 *     `maxInstances: 20` and the counter lives in each instance's memory, ONE
 *     egress IP (a carrier NAT, a school, a shared office) could spend the
 *     100/15-min budget twenty times over. An authenticated caller now gets a
 *     per-uid budget, so two accounts behind the same NAT never share one.
 *     Anonymous callers keep the rightmost-XFF IP key, and a client-supplied
 *     leading XFF entry still cannot move them into another bucket.
 *
 * (2) Expensive/guessable routes get their own, much smaller budget ahead of
 *     the handler: the delivery-OTP attempt (keyed IP + orderId) and the three
 *     quote surfaces (keyed identity + path, so the routes never share a
 *     counter). The global budget stays in place behind them.
 *
 * Everything here drives the REAL Express app from src/index.ts; only the
 * datastore and the token verifier are doubles. The counters are read from the
 * limiter's own `RateLimit-Remaining` header instead of spending 100 requests.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    const known: Record<string, Record<string, unknown>> = {
      "rl-user-a": { uid: "uid_rl_a", role: "customer" },
      "rl-user-b": { uid: "uid_rl_b", role: "customer" },
      "rl-user-c": { uid: "uid_rl_c", role: "customer" },
      "rl-user-d": { uid: "uid_rl_d", role: "customer" },
      "rl-staff": { uid: "uid_rl_staff", role: "brand_owner", email: "staff@burgonomics.test" },
      "rl-staff-otp": { uid: "uid_rl_staff_otp", role: "brand_owner", email: "staff_otp@burgonomics.test" },
      "rl-staff-otp-other": { uid: "uid_rl_staff_otp_other", role: "brand_owner", email: "staff_otp2@burgonomics.test" },
      "rl-staff-sameip": { uid: "uid_rl_staff_sameip", role: "brand_owner", email: "staff_sameip@burgonomics.test" },
      "rl-staff-other-ip": { uid: "uid_rl_staff_other_ip", role: "brand_owner", email: "staff_other_ip@burgonomics.test" },
      "rl-staff-single": { uid: "uid_rl_staff_single", role: "brand_owner", email: "staff_single@burgonomics.test" },
    };
    if (token.startsWith("rl-rot-")) {
      return { uid: `uid_${token}`, role: "customer" };
    }
    const decoded = known[token];
    if (!decoded) throw new Error("invalid token");
    return decoded;
  });

  // Only what these routes touch: an ACTIVE staff profile (requireRole reads
  // it) and empty reads everywhere else.
  const reads: string[] = [];
  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    get: async () => {
      reads.push(path);
      if (path.startsWith("users/") && !path.includes("/device_prefs/")) {
        return { exists: true, data: () => ({ active: true }) };
      }
      // Review-5 finding 1: the admins registry decides the role. Staff
      // fixtures are the `uid_rl_staff*` uids; every other fixture is a
      // customer and has no registry row (so it still denies).
      if (path.startsWith("admins/")) {
        const uid = path.slice("admins/".length);
        return uid.startsWith("uid_rl_staff")
          ? { exists: true, data: () => ({ role: "brand_owner" }) }
          : { exists: false, data: () => undefined };
      }
      return { exists: false, data: () => undefined };
    },
    set: async () => undefined,
    collection: (name: string) => collection(`${path}/${name}`),
  });

  const collection = (path: string): any => {
    const query: any = {
      doc: (id?: string) => docRef(`${path}/${id ?? "auto"}`),
      where: () => query,
      limit: () => query,
      orderBy: () => query,
      get: async () => ({ empty: true, size: 0, docs: [] }),
    };
    return query;
  };

  return { verifyIdToken, reads, db: { collection } };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "UNIT_TIMESTAMP",
    arrayUnion: (value: unknown) => ({ union: value }),
    arrayRemove: (...values: unknown[]) => ({ remove: values }),
    delete: () => "DELETE",
  };
  const firestoreFn: any = vi.fn(() => h.db);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
      messaging: vi.fn(() => ({})),
      appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({ verifyIdToken: h.verifyIdToken })),
    messaging: vi.fn(() => ({})),
    appCheck: vi.fn(() => ({ verifyToken: vi.fn(async () => ({})) })),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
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

import { app } from "../src/index";

/** Must match GENERAL_RATE_LIMIT_MAX in src/index.ts. */
const GENERAL_BUDGET = 100;
/** Must match ROUTE_RATE_LIMIT_MAX in src/index.ts (OTP + quote budgets). */
const ROUTE_BUDGET = 20;

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/**
 * One request through the GENERAL limiter only. The probe path has no route
 * (a 404), which keeps the counter measurement independent of any handler,
 * datastore read or provider call.
 */
async function generalRemaining(headers: Record<string, string>): Promise<number> {
  const res = await fetch(`${baseUrl}/__rate-limit-probe`, { headers });
  await res.text();
  expect(res.status).toBe(404);
  const header = res.headers.get("ratelimit-remaining");
  expect(header).not.toBeNull();
  return Number(header);
}

describe("general limiter identity (finding 1)", () => {
  it("gives each authenticated caller on the SAME IP its own budget", async () => {
    const sharedIp = "203.0.113.31";
    const asUserA = { "x-forwarded-for": sharedIp, authorization: "Bearer rl-user-a" };
    const asUserB = { "x-forwarded-for": sharedIp, authorization: "Bearer rl-user-b" };

    const aFirst = await generalRemaining(asUserA);
    const aSecond = await generalRemaining(asUserA);
    // A second ACCOUNT behind the same NAT starts from a full budget: pre-fix
    // this read 97 (it inherited user A's IP bucket).
    const bFirst = await generalRemaining(asUserB);

    expect(aFirst).toBe(GENERAL_BUDGET - 1);
    expect(aSecond).toBe(GENERAL_BUDGET - 2);
    expect(bFirst).toBe(GENERAL_BUDGET - 1);
  });

  it("keeps anonymous callers on the IP key and ignores a spoofed leading XFF entry", async () => {
    const realIp = "203.0.113.32";
    const spoofedLeftmost = { "x-forwarded-for": `9.9.9.9, ${realIp}` };
    const differentSpoof = { "x-forwarded-for": `198.18.0.1, ${realIp}` };

    expect(await generalRemaining(spoofedLeftmost)).toBe(GENERAL_BUDGET - 1);
    // A different client-controlled leftmost entry must NOT buy a fresh budget:
    // the rightmost (Cloud Run appended) address is the identity.
    expect(await generalRemaining(differentSpoof)).toBe(GENERAL_BUDGET - 2);
  });

  it("keys an authenticated caller on the uid alone, so a new IP does not reset the budget", async () => {
    // Same account, two different source addresses: one budget, because the
    // identity is the verified uid — a NAT rebind or a mobile handover must not
    // hand the caller a fresh 100.
    const fromOffice = await generalRemaining({
      "x-forwarded-for": "203.0.113.34",
      authorization: "Bearer rl-user-c",
    });
    const fromMobile = await generalRemaining({
      "x-forwarded-for": "203.0.113.35",
      authorization: "Bearer rl-user-c",
    });
    // ...while a different account on that second address still starts full.
    const otherAccount = await generalRemaining({
      "x-forwarded-for": "203.0.113.35",
      authorization: "Bearer rl-user-d",
    });

    expect(fromOffice).toBe(GENERAL_BUDGET - 1);
    expect(fromMobile).toBe(GENERAL_BUDGET - 2);
    expect(otherAccount).toBe(GENERAL_BUDGET - 1);
  });
});

describe("route-scoped budgets (finding 2)", () => {
  const otpAttempt = (originIp: string, orderId: string, token = "rl-staff-otp") =>
    fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": originIp,
        authorization: `Bearer ${token}`,
      },
      // Deliberately invalid (`otp` must be 4 digits): the budget is charged
      // BEFORE validation, so a flood of malformed attempts cannot dodge it and
      // this test never reaches the OTP service or Firestore.
      body: JSON.stringify({ orderId, otp: "12" }),
    });

  it("429s the 21st delivery-OTP attempt for one uid even when every attempt names a different order or changes IP", async () => {
    const originIp = "203.0.113.41";

    // The budget belongs to the authenticated UID (`otp:uid:<uid>`). Folding
    // the body's orderId into the key let one caller reset it with every fresh
    // random id; 30 distinct ids must therefore still stop at 20. Per-ORDER
    // protection is the service's own lockout.
    const statuses: number[] = [];
    for (let index = 0; index < 30; index += 1) {
      const res = await otpAttempt(originIp, `ord_otp_probe_${index}`);
      statuses.push(res.status);
      await res.text();
    }

    expect(statuses.slice(0, ROUTE_BUDGET)).toEqual(Array(ROUTE_BUDGET).fill(400));
    expect(statuses.slice(ROUTE_BUDGET)).toEqual(Array(30 - ROUTE_BUDGET).fill(429));

    const refused = await otpAttempt(originIp, "ord_otp_probe_final");
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: "OTP_RATE_LIMITED" });

    // Moving to a DIFFERENT source address with the SAME uid keeps the same bucket (429)...
    const sameUidOtherIp = await otpAttempt("203.0.113.99", "ord_otp_probe_other");
    expect(sameUidOtherIp.status).toBe(429);
    await sameUidOtherIp.text();

    // ...while a DIFFERENT authenticated caller has its own budget even from the same IP.
    const otherUser = await otpAttempt(originIp, "ord_otp_probe_other_uid", "rl-staff-otp-other");
    expect(otherUser.status).toBe(400);
    await otherUser.text();
  });

  it("throttles each quote surface on its own budget", async () => {
    const cases: Array<{ path: string; body: unknown; ip: string }> = [
      { path: "/coupons/quote", body: {}, ip: "203.0.113.42" },
      { path: "/porter/quote", body: { dropLat: 999, dropLng: 999 }, ip: "203.0.113.43" },
      { path: "/dispatch/quote", body: {}, ip: "203.0.113.44" },
    ];

    for (const c of cases) {
      const post = () =>
        fetch(`${baseUrl}${c.path}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": c.ip },
          body: JSON.stringify(c.body),
        });

      const statuses: number[] = [];
      for (let i = 0; i < ROUTE_BUDGET; i += 1) {
        const res = await post();
        statuses.push(res.status);
        await res.text();
      }
      // Every attempt failed validation (400) and none of them reached a
      // provider, branch lookup or pricing engine.
      expect({ path: c.path, statuses }).toEqual({
        path: c.path,
        statuses: Array(ROUTE_BUDGET).fill(400),
      });

      const refused = await post();
      expect({ path: c.path, status: refused.status }).toEqual({ path: c.path, status: 429 });
      await refused.text();
    }

    // Route-scoped counters are per ROUTE: exhausting /coupons/quote above did
    // not touch the dispatch budget of this probe.
    const dispatchProbe = await fetch(`${baseUrl}/dispatch/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.45" },
      body: JSON.stringify({}),
    });
    expect(dispatchProbe.status).toBe(400);
    await dispatchProbe.text();
  });

  it("FIX 6: throttles a valid non-staff token on /orders/verifyDeliveryOtp at 429 after 20 requests instead of unlimited 403s, while staff still succeeds", async () => {
    const attackerIp = "203.0.113.150";
    h.reads.length = 0;

    const statuses: number[] = [];
    for (let i = 0; i < 25; i += 1) {
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": attackerIp,
          authorization: "Bearer rl-user-a",
        },
        body: JSON.stringify({ orderId: `ord_nonstaff_${i}`, otp: "12" }),
      });
      statuses.push(res.status);
      await res.text();
    }

    // First 20 reach requireRole (403); requests 21..25 are stopped at 429 BEFORE requireRole.
    expect(statuses.slice(0, ROUTE_BUDGET)).toEqual(Array(ROUTE_BUDGET).fill(403));
    expect(statuses.slice(ROUTE_BUDGET)).toEqual(Array(5).fill(429));
    // requireRole only spent 20 Firestore reads, not 25.
    const roleReads = h.reads.filter(
      (p) => p === "admins/uid_rl_a" || p === "users/uid_rl_a"
    );
    expect(roleReads).toHaveLength(ROUTE_BUDGET);

    // Staff token on a non-exhausted IP still passes requireRole and reaches validation (400).
    const staffRes = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.151",
        authorization: "Bearer rl-staff",
      },
      body: JSON.stringify({ orderId: "ord_staff_ok", otp: "12" }),
    });
    expect(staffRes.status).toBe(400);
    await staffRes.text();
  });

  it("MEDIUM 2: from the SAME IP, a non-staff token exhausting 20 OTP attempts does not block a staff token (or another caller) behind that NAT", async () => {
    const sharedNatIp = "203.0.113.152";

    for (let i = 0; i < ROUTE_BUDGET; i += 1) {
      const res = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": sharedNatIp,
          authorization: "Bearer rl-user-c",
        },
        body: JSON.stringify({ orderId: `ord_nat_nonstaff_${i}`, otp: "12" }),
      });
      expect(res.status).toBe(403);
      await res.text();
    }

    const throttledNonStaff = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": sharedNatIp,
        authorization: "Bearer rl-user-c",
      },
      body: JSON.stringify({ orderId: "ord_nat_nonstaff_over", otp: "12" }),
    });
    expect(throttledNonStaff.status).toBe(429);
    await throttledNonStaff.text();

    // Staff token from the SAME IP still reaches the handler/validation (400, not 429).
    const staffSameIp = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": sharedNatIp,
        authorization: "Bearer rl-staff-sameip",
      },
      body: JSON.stringify({ orderId: "ord_nat_staff_ok", otp: "12" }),
    });
    expect(staffSameIp.status).toBe(400);
    await staffSameIp.text();

    // Another non-staff token from the SAME IP reaches requireRole (403, not 429).
    const otherUserSameIp = await fetch(`${baseUrl}/orders/verifyDeliveryOtp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": sharedNatIp,
        authorization: "Bearer rl-user-d",
      },
      body: JSON.stringify({ orderId: "ord_nat_other_nonstaff", otp: "12" }),
    });
    expect(otherUserSameIp.status).toBe(403);
    await otherUserSameIp.text();
  });

  it("caps cross-account OTP flood per IP at 100/15min BEFORE uid-keyed limiters & users/{uid} reads, while other IP and single-uid 20-cap hold", async () => {
    const rotatingIp = "203.0.113.170";
    h.reads.length = 0;

    // 100 requests cycling through 21 distinct uids (<=5 attempts each, well below 20/uid):
    // all 100 pass the per-IP ceiling and reach requireRole (403).
    for (let i = 0; i < GENERAL_BUDGET; i += 1) {
      const uidIndex = i % 21;
      const res = await otpAttempt(rotatingIp, `ord_rot_${i}`, `rl-rot-${uidIndex}`);
      expect(res.status).toBe(403);
      await res.text();
    }

    const readsBefore101 = h.reads.filter(
      (p) => p.startsWith("admins/uid_rl-rot-") || p.startsWith("users/uid_rl-rot-")
    ).length;
    expect(readsBefore101).toBeGreaterThan(0);

    // 101st request from the SAME IP (21st uid, only its 5th attempt) is stopped at 429 BEFORE requireRole.
    const blocked101 = await otpAttempt(rotatingIp, "ord_rot_100", "rl-rot-20");
    expect(blocked101.status).toBe(429);
    expect(await blocked101.json()).toMatchObject({ code: "OTP_RATE_LIMITED" });

    const readsAfter101 = h.reads.filter(
      (p) => p.startsWith("admins/uid_rl-rot-") || p.startsWith("users/uid_rl-rot-")
    ).length;
    expect(readsAfter101).toBe(readsBefore101);

    // A DIFFERENT IP still reaches the handler/validation (400 for staff, or 403 for uid from rotating set).
    const otherIpStaff = await otpAttempt("203.0.113.171", "ord_rot_other_ip", "rl-staff-other-ip");
    expect(otherIpStaff.status).toBe(400);
    await otherIpStaff.text();

    // A single account from a fresh IP still caps at 20 (strict uid budget).
    const singleAccountIp = "203.0.113.172";
    const singleStatuses: number[] = [];
    for (let i = 0; i < ROUTE_BUDGET + 1; i += 1) {
      const res = await otpAttempt(singleAccountIp, `ord_single_${i}`, "rl-staff-single");
      singleStatuses.push(res.status);
      await res.text();
    }
    expect(singleStatuses.slice(0, ROUTE_BUDGET)).toEqual(Array(ROUTE_BUDGET).fill(400));
    expect(singleStatuses[ROUTE_BUDGET]).toBe(429);
  });
});

/**
 * W10-R5-F3 — the public offers list (`GET /coupons/available`) is anonymously
 * callable and every accepted call reads a page of the `coupons` collection
 * (plus per-coupon usage counters), so the general 100/15min budget alone still
 * allowed one address to buy a very large number of document reads. It now has
 * its own small budget, keyed exactly like the other route budgets.
 */
describe("public offers-list budget (W10-R5-F3)", () => {
  /** Must match COUPON_AVAILABLE_MAX in src/index.ts. */
  const OFFERS_BUDGET = 30;

  const listOffers = (ip: string, token?: string) =>
    fetch(`${baseUrl}/coupons/available`, {
      headers: {
        "x-forwarded-for": ip,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });

  it("429s past the per-caller budget with the retryable RATE_LIMITED code", async () => {
    const ip = "203.0.113.201";
    const statuses: number[] = [];
    for (let i = 0; i < OFFERS_BUDGET; i += 1) {
      const res = await listOffers(ip);
      statuses.push(res.status);
      const body: any = await res.json();
      // The empty datastore fixture still produces the documented 200 shape, so
      // the limiter is proven to sit in front of the handler, not to replace it.
      // W11-R6-F3: the body states truncation explicitly (false here).
      expect(body).toEqual({ coupons: [], truncated: false });
    }
    expect(statuses).toEqual(Array(OFFERS_BUDGET).fill(200));

    const refused = await listOffers(ip);
    expect(refused.status).toBe(429);
    // The customer app (offersService.list) reads payload.code and treats 429
    // as retryable — the refusal must carry both.
    expect(await refused.json()).toMatchObject({ code: "RATE_LIMITED" });
  });

  it("gives a DIFFERENT caller behind the same address its own budget", async () => {
    const sharedIp = "203.0.113.202";
    for (let i = 0; i < OFFERS_BUDGET; i += 1) {
      const res = await listOffers(sharedIp, "rl-user-a");
      expect(res.status).toBe(200);
      await res.text();
    }
    const exhausted = await listOffers(sharedIp, "rl-user-a");
    expect(exhausted.status).toBe(429);
    await exhausted.text();
    // Authenticated callers are keyed by uid (rateLimitClientKey), so a second
    // account on the same NAT is not starved by the first.
    const otherAccount = await listOffers(sharedIp, "rl-user-b");
    expect(otherAccount.status).toBe(200);
    await otherAccount.text();
  });
});
