import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * PROVIDER REFUSALS NEVER REACH THE CLIENT (residual 12).
 *
 * `respondRouteError` forwarded `err.message` for any error carrying a
 * `statusCode`, and the Razorpay HTTPS wrapper builds such errors from the
 * GATEWAY's response (gateway status in `statusCode`, gateway
 * `error.description` in `message`). A provider refusal was therefore echoed
 * verbatim.
 *
 * The fix marks provider-origin errors at the wrapper (`providerOrigin`) and
 * has the shared helper answer a FIXED provider surface: the provider status and
 * description go to the server log, never to the body. Deliberate service
 * refusals (our own 4xx text) keep the existing pass-through.
 *
 * Drives the real app from src/index.ts. The datastore, the token verifier,
 * `autoRefund` and `createPaymentOrder` are doubles; the routes, their
 * middleware and their mappings are real.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token === "provider-staff") {
      return { uid: "uid_provider_staff", role: "support", email: "ops@example.com" };
    }
    throw new Error("invalid token");
  });

  const docRef = (path: string): any => ({
    id: path.split("/").pop(),
    get: async () =>
      path.startsWith("users/")
        ? { exists: true, data: () => ({ active: true }) }
        : // Review-5 finding 1: the admins registry decides the role; seed the
          // matching `support` row the token claims.
          path.startsWith("admins/")
          ? { exists: true, data: () => ({ role: "support" }) }
          : { exists: false, data: () => undefined },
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

  return { verifyIdToken, db: { collection } };
});

vi.mock("../src/core/firebase", () => ({
  db: h.db,
  auth: { verifyIdToken: h.verifyIdToken },
  messaging: {},
}));

/** The throw `autoRefund` is made to produce for each case. */
const refundStub = vi.hoisted(() => ({ error: null as any }));
/** The throw `createPaymentOrder` is made to produce for each case. */
const orderStub = vi.hoisted(() => ({ error: null as any }));

vi.mock("../src/modules/payments/razorpay.service", async () => {
  const actual = await vi.importActual<any>("../src/modules/payments/razorpay.service");
  return {
    ...actual,
    autoRefund: async () => {
      throw refundStub.error;
    },
    createPaymentOrder: async () => {
      throw orderStub.error;
    },
  };
});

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

const PROVIDER_DETAIL = "Authentication failed";
const ORDER_DETAIL = "Bad request";

/**
 * The shape `autoRefund` ACTUALLY throws: it re-wraps the gateway error as
 * `Refund failed: <description>` with statusCode 502 and propagates the marker
 * and the gateway status from the provider error. A hand-built 401 with raw
 * gateway text was never a production shape and could pass for the wrong
 * reason.
 */
function markedRefundFailure(): Error {
  return Object.assign(new Error(`Refund failed: ${PROVIDER_DETAIL}`), {
    statusCode: 502,
    gatewayStatus: 401,
    providerOrigin: "razorpay",
    code: "REFUND_GATEWAY_FAILED",
  });
}

/**
 * The marked error `createPaymentOrder` throws when the SDK order call fails:
 * `gatewayStatus`/`providerOrigin` are copied, `statusCode` deliberately is not.
 */
function markedOrderFailure(): Error {
  return Object.assign(new Error(`Payment gateway order creation failed: ${ORDER_DETAIL}`), {
    gatewayStatus: 401,
    providerOrigin: "razorpay",
  });
}

/** The fixed body a provider-origin refund failure answers with. */
const PROVIDER_SURFACE = {
  error:
    "Refund was refused by the payment provider and no money was moved. Retry or reconcile before issuing another refund.",
  code: "REFUND_GATEWAY_FAILED",
};

/** The fixed body a provider-origin order-create failure answers with (503). */
const ORDER_PROVIDER_SURFACE = {
  error: "Payment gateway is temporarily unavailable — please retry checkout (you will not be charged twice).",
  code: "PAYMENT_ORDER_FAILED",
};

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

afterEach(() => {
  vi.restoreAllMocks();
  refundStub.error = null;
  orderStub.error = null;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function postRefund(): Promise<Response> {
  return fetch(`${baseUrl}/payments/refund`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer provider-staff",
    },
    body: JSON.stringify({
      orderId: "ord_provider_marker_1",
      razorpayPaymentId: "pay_provider_marker_1",
      reason: "provider marker route test",
    }),
  });
}

async function postCreateOrder(): Promise<Response> {
  return fetch(`${baseUrl}/payments/createPaymentOrder`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer provider-staff",
    },
    body: JSON.stringify({
      orderId: "ord_provider_marker_2",
      storeId: "store_provider_marker",
      orderType: "takeaway",
      // The customer retries a 503 with the SAME idempotencyKey: a fresh key
      // would mint a second gateway order for an order that may already exist.
      idempotencyKey: "marker_order_route_key_1",
      items: [{ productId: "prod_provider_marker", price: 199, quantity: 1 }],
    }),
  });
}

describe("a marked provider refusal is answered with a fixed surface", () => {
  it("answers 502 with the fixed body, not the provider message or status text", async () => {
    refundStub.error = markedRefundFailure();

    const res = await postRefund();
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body).toEqual(PROVIDER_SURFACE);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(PROVIDER_DETAIL);
    expect(serialized).not.toContain("401");
    expect(serialized).not.toContain("Authentication");
  });

  it("logs the provider status and description server-side", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    refundStub.error = markedRefundFailure();

    await postRefund().then((res) => res.text());

    const loggedText = logged.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
    expect(loggedText).toContain(PROVIDER_DETAIL);
    expect(loggedText).toContain("401");
    expect(loggedText).toContain("razorpay");
  });
});

describe("a marked provider refusal at order create is answered with the documented 503", () => {
  it("returns the exact fixed body/code, never the provider text, and logs the detail", async () => {
    const logged: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    orderStub.error = markedOrderFailure();

    const res = await postCreateOrder();
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body).toEqual(ORDER_PROVIDER_SURFACE);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(ORDER_DETAIL);
    expect(serialized).not.toContain("401");
    expect(serialized).not.toContain("gateway order creation failed");
    // Mirrors the refund route: the operator still sees the provider status,
    // origin and description in the server log only.
    const loggedText = logged.map((args) => args.map((a) => String(a)).join(" ")).join("\n");
    expect(loggedText).toContain(ORDER_DETAIL);
    expect(loggedText).toContain("401");
    expect(loggedText).toContain("razorpay");
  });
});

describe("a deliberate service refusal is unchanged", () => {
  it("still returns 409 with the service's own message (no marker)", async () => {
    refundStub.error = Object.assign(new Error("Refund already in progress"), {
      statusCode: 409,
    });

    const res = await postRefund();
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.error).toBe("Refund already in progress");
  });
});
