import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PROVIDER-ORIGIN MARKER — the HTTPS refund wrapper.
 *
 * `postRefundWithIdempotency` answers a non-2xx Razorpay response with an error
 * whose `message` is the GATEWAY's own description and whose `statusCode` is the
 * GATEWAY's HTTP status. Routes used to forward any `statusCode`-bearing message
 * verbatim, so a provider refusal ("Authentication failed", "Bad request") was
 * echoed to the client.
 *
 * Required: such an error is MARKED as provider-origin (`providerOrigin:
 * "razorpay"`), so `respondRouteError` can answer a fixed provider surface
 * instead of the provider's text. The marker is additive: `statusCode` and
 * `gatewayStatus` keep the exact values `classifyRefundFailure` and every
 * claim-release decision already read, and the description stays on the error
 * for the server log.
 */

const http = vi.hoisted(() => ({
  status: 200,
  body: "",
  requests: [] as Array<{ options: any; body: string }>,
}));

vi.mock("https", async (io) => {
  const actual = await io<any>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    request: (options: any, callback: (res: any) => void) => {
      const req: any = new EventEmitter();
      let written = "";
      req.write = (chunk: any) => {
        written += String(chunk);
      };
      req.setTimeout = () => undefined;
      req.destroy = (err: any) => req.emit("error", err);
      req.end = () => {
        http.requests.push({ options, body: written });
        const res: any = new EventEmitter();
        res.statusCode = http.status;
        callback(res);
        if (http.body.length > 0) res.emit("data", Buffer.from(http.body, "utf8"));
        res.emit("end");
      };
      return req;
    },
  };
});

vi.mock("firebase-admin", () => {
  const firestoreFn: any = vi.fn(() => ({}));
  firestoreFn.FieldValue = {
    serverTimestamp: () => "UNIT_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (v: unknown) => v,
    arrayRemove: (v: unknown) => v,
    delete: () => "DELETE",
  };
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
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

vi.mock("../src/core/firebase", () => ({
  db: { collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) },
  auth: {},
  messaging: {},
}));

import {
  classifyRefundFailure,
  postRefundWithIdempotency,
} from "../src/modules/payments/razorpay.service";

describe("Razorpay HTTPS wrapper marks provider-origin errors", () => {
  beforeEach(() => {
    http.status = 200;
    http.body = "";
    http.requests = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([401, 400, 500])(
    "a gateway %i produces providerOrigin=razorpay with the gateway statuses intact",
    async (status) => {
      http.status = status;
      http.body = JSON.stringify({ error: { description: "Authentication failed" } });

      const err: any = await postRefundWithIdempotency(
        "pay_marker_1",
        { amount: 1000 },
        "marker-key-1"
      ).then(
        (value) => ({ unexpectedSuccess: value }),
        (error) => error
      );

      expect(err.unexpectedSuccess).toBeUndefined();
      expect(err).toBeInstanceOf(Error);
      // The marker the route helper keys on.
      expect(err.providerOrigin).toBe("razorpay");
      // Semantics unchanged: the SAME numbers classifyRefundFailure already reads.
      expect(err.statusCode).toBe(status);
      expect(err.gatewayStatus).toBe(status);
      // The provider text is retained for the server log.
      expect(err.message).toBe("Authentication failed");
    }
  );

  it("retains a non-JSON gateway body as the logged description", async () => {
    http.status = 502;
    http.body = "upstream connect error";

    const err: any = await postRefundWithIdempotency(
      "pay_marker_2",
      { amount: 1000 },
      "marker-key-2"
    ).catch((error) => error);

    expect(err.providerOrigin).toBe("razorpay");
    expect(err.statusCode).toBe(502);
    expect(err.gatewayStatus).toBe(502);
    expect(err.message).toBe("upstream connect error");
  });

  it("still resolves a 2xx gateway body without an error", async () => {
    http.status = 200;
    http.body = JSON.stringify({ id: "rfnd_marker_ok", status: "processed" });

    const result: any = await postRefundWithIdempotency(
      "pay_marker_3",
      { amount: 1000 },
      "marker-key-3"
    );

    expect(result).toEqual({ id: "rfnd_marker_ok", status: "processed" });
  });
});

describe("classifyRefundFailure reads the same statuses on a marked error", () => {
  const marked = (status: number) =>
    Object.assign(new Error("provider text"), {
      statusCode: status,
      gatewayStatus: status,
      providerOrigin: "razorpay",
    });

  it("a marked 4xx still releases the claim (definite rejection)", () => {
    expect(classifyRefundFailure(marked(400))).toEqual({
      claimReleased: true,
      reason: "gateway_rejected_400",
    });
    expect(classifyRefundFailure(marked(401))).toEqual({
      claimReleased: true,
      reason: "gateway_rejected_401",
    });
  });

  it("a marked 409 still keeps the claim (unresolved conflict)", () => {
    expect(classifyRefundFailure(marked(409))).toEqual({
      claimReleased: false,
      reason: "gateway_conflict_unresolved_409",
    });
  });

  it("a marked 5xx is still an uncertain outcome", () => {
    expect(classifyRefundFailure(marked(500))).toEqual({
      claimReleased: false,
      reason: "uncertain_outcome",
    });
  });
});
