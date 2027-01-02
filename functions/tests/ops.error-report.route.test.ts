import { readFileSync } from "node:fs";
import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Wave B2 (P-67): `POST /api/error-report` redacted browser-error beacon.
 *
 * Drives the REAL Express app from `src/index.ts` so the test exercises the
 * full middleware chain: baseline headers, `Cache-Control: no-store, private`,
 * App Check non-enrolment, isolated IP-keyed rate limiter, bypass of the global
 * 2 MB JSON parser, 2 KiB body cap, JSON + `text/plain` beacon media types,
 * strict PII-free validation, route re-templating, and opaque 4xx/413/415/429
 * responses.
 */

vi.hoisted(() => {
  process.env.BURGONOMICS_ENV = "dev";
  process.env.APP_CHECK_ENFORCEMENT = "";
});

const h = vi.hoisted(() => {
  const verifyIdToken = vi.fn(async (token: string) => {
    if (token.startsWith("er-user-")) return { uid: `uid_${token}`, role: "customer" };
    throw new Error("invalid token");
  });

  const db = {
    collection: () => {
      throw new Error("POST /api/error-report must never touch Firestore");
    },
  };

  return { verifyIdToken, db };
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
import express from "express";
import {
  ERROR_REPORT_MAX_BODY_BYTES,
  ERROR_REPORT_RATE_LIMIT_MAX,
  errorReportSchema,
  registerErrorReportRoute,
  templateServerRoutePath,
} from "../src/modules/ops/errorReportRoute";

const ROOT = resolve(__dirname, "../..");
const SAMPLE_TS = "2026-12-26T12:30:00.000Z";

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    type: "browser_error",
    code: "APP_RENDER_ERR",
    route: "/orders/:id",
    ts: SAMPLE_TS,
    ...overrides,
  };
}

/** Sends an HTTP POST with raw chunked transfer encoding (no Content-Length header). */
function postChunked(
  port: number,
  path: string,
  contentType: string,
  chunks: string[],
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": contentType,
          "transfer-encoding": "chunked",
          ...extraHeaders,
        },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("end", () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            body: Buffer.concat(parts).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectPromise);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

describe("errorReportSchema & templateServerRoutePath", () => {
  it("accepts all curated classifier codes and normalizes offset timestamps to UTC ISO", () => {
    const codes = [
      "APP_RENDER_ERR",
      "NET_OFFLINE",
      "FIREBASE_NET_ERR",
      "FIREBASE_PERM_ERR",
      "API_NET_ERR",
      "HTTP_5XX",
      "auth/network-request-failed",
      "auth/requires-recent-login",
      "firestore/unavailable",
      "appCheck/throttled",
      "app-check/fetch-status-error",
      "messaging/permission-blocked",
      "installations/request-failed",
      "analytics/invalid-config",
      "remote-config/fetch-client-network",
      "permission-denied",
      "PERMISSION_DENIED",
      "deadline-exceeded",
      "HTTP 500",
      "HTTP 503",
      "HTTP 404",
    ];
    for (const code of codes) {
      const parsed = errorReportSchema.safeParse(validPayload({ code }));
      expect(parsed.success, `expected code ${code} to pass`).toBe(true);
    }

    const withOffset = errorReportSchema.safeParse(
      validPayload({ ts: "2026-12-26T18:00:00+05:30" }),
    );
    expect(withOffset.success).toBe(true);
    if (withOffset.success) {
      expect(withOffset.data.ts).toBe("2026-12-26T12:30:00.000Z");
    }
  });

  it("rejects extra fields, PII codes, bad routes, and non-ISO timestamps", () => {
    expect(
      errorReportSchema.safeParse(validPayload({ message: "not-found users/u1" })).success,
    ).toBe(false);
    expect(errorReportSchema.safeParse(validPayload({ stack: "at App.tsx:10" })).success).toBe(
      false,
    );
    expect(errorReportSchema.safeParse(validPayload({ email: "a@b.com" })).success).toBe(false);
    expect(errorReportSchema.safeParse(validPayload({ phone: "+919876543210" })).success).toBe(
      false,
    );

    const badCodes = [
      "",
      "9876543210",
      "alice@example.com",
      "users/u1",
      "ord_abc123",
      "ord_123456",
      "pay_xyz999",
      "cust_alice",
      "not-found users/u1",
      "auth/9876543210",
      "foo/bar",
      "HTTP 999",
      "A".repeat(65),
    ];
    for (const code of badCodes) {
      expect(
        errorReportSchema.safeParse(validPayload({ code })).success,
        `expected code ${JSON.stringify(code)} to fail`,
      ).toBe(false);
    }

    const badRoutes = [
      "",
      "orders/1",
      "/orders/ord_1?token=secret",
      "/orders/ord_1#section",
      "/profile/alice@example.com",
      "//evil.example/path",
      "/orders/../admin",
      "/orders/line\nbreak",
      "/orders\\secret",
      `/${"a".repeat(200)}`,
    ];
    for (const route of badRoutes) {
      expect(
        errorReportSchema.safeParse(validPayload({ route })).success,
        `expected route ${JSON.stringify(route)} to fail`,
      ).toBe(false);
    }

    const badTs = ["", "yesterday", "2026-12-26", "2026-13-45T99:99:99Z", `${SAMPLE_TS} extra`];
    for (const ts of badTs) {
      expect(
        errorReportSchema.safeParse(validPayload({ ts })).success,
        `expected ts ${JSON.stringify(ts)} to fail`,
      ).toBe(false);
    }
  });

  it("re-templates identifier-like segments and collapses overly long results to /", () => {
    expect(
      templateServerRoutePath(
        "/orders/ord_abc123/users/u1/550e8400-e29b-41d4-a716-446655440000/507f1f77bcf86cd799439011/AbCdEfGhIjKlMnOpQrSt/12345/A1B2C3/:secret",
      ),
    ).toBe("/orders/:id/users/:id/:id/:id/:id/:id/:id/:id");
    expect(templateServerRoutePath("/orders/:id/track")).toBe("/orders/:id/track");
    expect(templateServerRoutePath("/profile/pay_secret/cust_alice")).toBe("/profile/:id/:id");
    expect(templateServerRoutePath(`/${"a".repeat(250)}`)).toBe("/:id");
    expect(templateServerRoutePath("/segment".repeat(30))).toBe("/");
  });
});

describe("POST /api/error-report route (real Express app)", () => {
  let server: Server;
  let port: number;
  let baseUrl: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("listening", () => resolveListen());
      server.once("error", rejectListen);
    });
    port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  beforeEach(() => {
    h.verifyIdToken.mockClear();
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  it("accepts text/plain sendBeacon payload, returns 202 JSON with security headers, and logs 6 fixed PII-free keys", async () => {
    const res = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "text/plain;charset=UTF-8",
        "x-forwarded-for": "198.51.100.1",
        authorization: "Bearer er-user-should-not-be-logged",
        cookie: "session=supersecretcookie",
        "user-agent": "SecretBrowser/9.9",
        referer: "https://burgonomics.web.app/orders/ord_referrer_leak?token=tok123",
      },
      body: JSON.stringify(
        validPayload({
          route: "/orders/ord_abc123/users/u1",
          code: "auth/network-request-failed",
        }),
      ),
    });

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get("cache-control")).toBe("no-store, private");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("x-powered-by")).toBeNull();
    // Never wastes an Admin SDK token verification on the anonymous beacon route.
    expect(h.verifyIdToken).not.toHaveBeenCalled();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    const rawLine = String(warnSpy.mock.calls[0]?.[0] ?? "");
    expect(rawLine).not.toContain("\n");
    const logged = JSON.parse(rawLine) as Record<string, unknown>;
    expect(Object.keys(logged).sort()).toEqual([
      "code",
      "event",
      "receivedAt",
      "route",
      "ts",
      "type",
    ]);
    expect(logged).toMatchObject({
      event: "client.browser_error",
      type: "browser_error",
      code: "auth/network-request-failed",
      route: "/orders/:id/users/:id",
      ts: SAMPLE_TS,
    });
    for (const secret of [
      "ord_abc123",
      "u1",
      "198.51.100.1",
      "er-user-should-not-be-logged",
      "supersecretcookie",
      "SecretBrowser",
      "ord_referrer_leak",
      "tok123",
    ]) {
      expect(rawLine).not.toContain(secret);
    }
  });

  it("accepts application/json, duplicated application/json, and uppercase/trailing-slash paths", async () => {
    const jsonRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.2",
      },
      body: JSON.stringify(validPayload({ code: "HTTP 503" })),
    });
    expect(jsonRes.status).toBe(202);
    await jsonRes.text();

    const dupRes = await fetch(`${baseUrl}/API/ERROR-REPORT/`, {
      method: "POST",
      headers: {
        "content-type": "application/json, application/json",
        "x-forwarded-for": "198.51.100.2",
      },
      body: JSON.stringify(validPayload()),
    });
    expect(dupRes.status).toBe(202);
    await dupRes.text();
  });

  it("rejects GET with JSON 404 and unsupported/mixed Content-Types with 415", async () => {
    const getRes = await fetch(`${baseUrl}/api/error-report`, {
      headers: { "x-forwarded-for": "198.51.100.3", accept: "text/html" },
    });
    expect(getRes.status).toBe(404);
    expect(await getRes.json()).toMatchObject({ code: "NOT_FOUND" });

    const mixedRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json, text/plain",
        "x-forwarded-for": "198.51.100.3",
      },
      body: JSON.stringify(validPayload()),
    });
    expect(mixedRes.status).toBe(415);
    expect(await mixedRes.json()).toMatchObject({ code: "INVALID_CONTENT_TYPE" });

    for (const contentType of ["text/html", "multipart/form-data; boundary=x", ""]) {
      const headers: Record<string, string> = { "x-forwarded-for": "198.51.100.3" };
      if (contentType) headers["content-type"] = contentType;
      const res = await fetch(`${baseUrl}/api/error-report`, {
        method: "POST",
        headers,
        body: contentType ? JSON.stringify(validPayload()) : undefined,
      });
      expect(res.status, `content-type=${contentType || "(missing)"}`).toBe(415);
      expect(await res.json()).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });
    }
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("rejects extra fields, __proto__, malformed/empty JSON, and non-object JSON without logging", async () => {
    const extraRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.4",
      },
      body: JSON.stringify(validPayload({ message: "SECRET_RAW_MESSAGE users/u9" })),
    });
    expect(extraRes.status).toBe(400);
    const extraBody = await extraRes.text();
    expect(extraBody).toContain("INVALID_ERROR_REPORT");
    expect(extraBody).not.toContain("SECRET_RAW_MESSAGE");

    const protoRaw =
      '{"__proto__":{"polluted":true},"type":"browser_error","code":"APP_RENDER_ERR","route":"/home","ts":"2026-12-26T12:30:00.000Z"}';
    const protoRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.4",
      },
      body: protoRaw,
    });
    expect(protoRes.status).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    await protoRes.text();

    for (const badBody of ["{not-json", ""]) {
      const res = await fetch(`${baseUrl}/api/error-report`, {
        method: "POST",
        headers: {
          "content-type": "text/plain;charset=UTF-8",
          "x-forwarded-for": "198.51.100.4",
        },
        body: badBody,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_JSON" });
    }

    for (const badJson of ["[]", '"hello"', "null", "123"]) {
      const res = await fetch(`${baseUrl}/api/error-report`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "198.51.100.4",
        },
        body: badJson,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_ERROR_REPORT" });
    }

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("enforces the 2 KiB body bound for Content-Length and chunked streams (bypasses 2 MB parser)", async () => {
    const baseJson = JSON.stringify(validPayload());
    const exactMaxBody = `${baseJson}${" ".repeat(ERROR_REPORT_MAX_BODY_BYTES - Buffer.byteLength(baseJson))}`;
    expect(Buffer.byteLength(exactMaxBody)).toBe(ERROR_REPORT_MAX_BODY_BYTES);

    const okRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.5",
      },
      body: exactMaxBody,
    });
    expect(okRes.status).toBe(202);
    await okRes.text();

    const tooLargeBody = `${exactMaxBody} `;
    expect(Buffer.byteLength(tooLargeBody)).toBe(ERROR_REPORT_MAX_BODY_BYTES + 1);
    const largeJsonRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.5",
      },
      body: tooLargeBody,
    });
    expect(largeJsonRes.status).toBe(413);
    expect(await largeJsonRes.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

    // Chunked stream with no Content-Length must still hit the 2 KiB parser cap.
    const chunkedRes = await postChunked(
      port,
      "/api/error-report",
      "text/plain;charset=UTF-8",
      [baseJson, " ".repeat(ERROR_REPORT_MAX_BODY_BYTES)],
      { "x-forwarded-for": "198.51.100.5" },
    );
    expect(chunkedRes.status).toBe(413);
    expect(JSON.parse(chunkedRes.body)).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("rate-limits per IP independently of spoofed leading XFF, Bearer tokens, and the general budget", async () => {
    const attackerIp = "198.51.100.60";

    // General budget remaining before beacon flood.
    const beforeGeneral = await fetch(`${baseUrl}/__er-general-probe`, {
      headers: { "x-forwarded-for": attackerIp },
    });
    await beforeGeneral.text();
    const generalRemainingBefore = Number(beforeGeneral.headers.get("ratelimit-remaining"));
    expect(generalRemainingBefore).toBe(99);

    for (let i = 0; i < ERROR_REPORT_RATE_LIMIT_MAX; i += 1) {
      const res = await fetch(`${baseUrl}/api/error-report`, {
        method: "POST",
        headers: {
          "content-type": "text/plain;charset=UTF-8",
          "x-forwarded-for": `10.0.0.${i}, ${attackerIp}`,
          authorization: `Bearer er-user-${i}`,
        },
        body: JSON.stringify(validPayload()),
      });
      expect(res.status, `request ${i + 1}`).toBe(202);
      await res.text();
    }

    // 21st request is stopped at 429 BEFORE body parsing (even with an oversized body).
    const blocked = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": `10.0.9.9, ${attackerIp}`,
        authorization: "Bearer er-user-new-account",
      },
      body: "x".repeat(ERROR_REPORT_MAX_BODY_BYTES + 100),
    });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: "RATE_LIMITED" });

    // A different IP still succeeds.
    const otherIp = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.61",
      },
      body: JSON.stringify(validPayload()),
    });
    expect(otherIp.status).toBe(202);
    await otherIp.text();

    // General limiter budget on the same IP was NOT consumed by the 21 beacons.
    const afterGeneral = await fetch(`${baseUrl}/__er-general-probe`, {
      headers: { "x-forwarded-for": attackerIp },
    });
    await afterGeneral.text();
    expect(Number(afterGeneral.headers.get("ratelimit-remaining"))).toBe(
      generalRemainingBefore - 1,
    );
    expect(h.verifyIdToken).not.toHaveBeenCalled();
  });

  it("wires hosting rewrites identically in prod/staging for burgonomics-app only and stays out of App Check", () => {
    for (const file of ["firebase.json", "firebase.staging.json"]) {
      const cfg = JSON.parse(readFileSync(resolve(ROOT, file), "utf8")) as {
        hosting: Array<{
          target: string;
          rewrites: Array<{
            source: string;
            destination?: string;
            function?: { functionId: string; region: string };
          }>;
        }>;
      };
      const customer = cfg.hosting.find((h) => h.target === "burgonomics-app");
      const partner = cfg.hosting.find((h) => h.target === "burgonomics-partner");
      expect(customer?.rewrites[0], `${file} customer rewrite[0]`).toEqual({
        source: "/api/error-report",
        function: { functionId: "api", region: "asia-south1" },
      });
      expect(customer?.rewrites[1], `${file} customer rewrite[1]`).toEqual({
        source: "**",
        destination: "/index.html",
      });
      expect(partner?.rewrites).toEqual([{ source: "**", destination: "/index.html" }]);
    }

    const indexSrc = readFileSync(resolve(ROOT, "functions/src/index.ts"), "utf8");
    const appCheckStart = indexSrc.indexOf("app.use(\n  [");
    const appCheckEnd = indexSrc.indexOf("requireAppCheck", appCheckStart);
    expect(appCheckStart).toBeGreaterThan(-1);
    expect(indexSrc.slice(appCheckStart, appCheckEnd)).not.toContain('"/api/error-report"');
    expect(indexSrc).toContain("registerErrorReportRoute(app);");
  });
});

describe("POST /api/error-report under Cloud Functions v2 functions-framework pre-parsing", () => {
  let server: Server;
  let baseUrl: string;
  let mode: "raw_and_string" | "string_only" | "object_and_raw" = "raw_and_string";
  let overrideBody: unknown = null;
  let overrideRawBody: Buffer | undefined = undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    const ffApp = express();
    ffApp.use((req, _res, next) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        const asReq = req as express.Request & { _body?: boolean; rawBody?: Buffer };
        asReq._body = true;
        if (mode === "raw_and_string") {
          asReq.rawBody = overrideRawBody ?? raw;
          asReq.body = overrideBody ?? raw.toString("utf8");
        } else if (mode === "string_only") {
          asReq.rawBody = undefined;
          asReq.body = overrideBody ?? raw.toString("utf8");
        } else {
          asReq.rawBody = overrideRawBody ?? raw;
          asReq.body = overrideBody ?? JSON.parse(raw.toString("utf8"));
        }
        next();
      });
    });
    registerErrorReportRoute(ffApp);
    server = ffApp.listen(0, "127.0.0.1");
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("listening", () => resolveListen());
      server.once("error", rejectListen);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    mode = "raw_and_string";
    overrideBody = null;
    overrideRawBody = undefined;
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  afterAll(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });

  it("accepts pre-parsed text/plain sendBeacon string with req.rawBody and req._body=true", async () => {
    const payload = JSON.stringify(validPayload({ code: "app-check/fetch-status-error" }));
    const res = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: payload,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warnSpy.mock.calls[0]?.[0]))).toMatchObject({
      event: "client.browser_error",
      code: "app-check/fetch-status-error",
    });
  });

  it("accepts pre-parsed JSON string even when req.rawBody is absent", async () => {
    mode = "string_only";
    const res = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify(validPayload({ code: "messaging/permission-blocked" })),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("enforces ERROR_REPORT_MAX_BODY_BYTES on pre-parsed string and rawBody (including multibyte UTF-8)", async () => {
    mode = "string_only";
    // Simulate a pre-parsed string exceeding 2048 UTF-8 bytes even with no Content-Length mismatch.
    overrideBody = JSON.stringify(validPayload({ code: "é".repeat(1025) }));
    const strRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: "{}",
    });
    expect(strRes.status).toBe(413);
    expect(await strRes.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

    mode = "object_and_raw";
    overrideRawBody = Buffer.alloc(ERROR_REPORT_MAX_BODY_BYTES + 1, 0x20);
    overrideBody = validPayload();
    const rawRes = await fetch(`${baseUrl}/api/error-report`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(rawRes.status).toBe(413);
    expect(await rawRes.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });

  it("rejects empty and malformed pre-parsed strings with 400 INVALID_JSON", async () => {
    mode = "string_only";
    for (const bad of ["", "{broken"]) {
      overrideBody = bad;
      const res = await fetch(`${baseUrl}/api/error-report`, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: "{}",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "INVALID_JSON" });
    }
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
