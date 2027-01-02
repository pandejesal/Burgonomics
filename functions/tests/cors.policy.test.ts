import { afterEach, describe, it, expect } from "vitest";
import {
  APP_ALLOWED_ORIGINS,
  corsOriginError,
  extraAllowedOrigins,
  isCorsOriginAllowed,
} from "../src/core/cors";

describe("CORS origin policy (OPS-01)", () => {
  const prod = "production";

  it.each([
    "https://localhost",
    "https://burgonomics-7faa8.web.app",
    "https://burgonomics-7faa8.firebaseapp.com",
    "https://burgonomics-partner.web.app",
    "https://burgonomics-partner.firebaseapp.com",
    "https://burgonomics.web.app",
    "https://burgonomics.firebaseapp.com",
    "https://burgonomics-partner-prod.web.app",
    "https://burgonomics-partner-prod.firebaseapp.com",
    "capacitor://localhost",
    "https://burgonomics.com",
    "https://www.burgonomics.com",
    "https://partner.burgonomics.com",
  ])("allows %s", (origin) => {
    expect(isCorsOriginAllowed(origin, prod)).toBe(true);
    expect(corsOriginError(origin, prod)).toBeNull();
  });

  // Netlify is retired (ledger P-85): the dead static host must never be a
  // trusted API origin in production or development.
  it("rejects the retired Netlify origin with 403 and keeps it out of APP_ALLOWED_ORIGINS", () => {
    expect(APP_ALLOWED_ORIGINS.some((o) => o.includes("netlify.app"))).toBe(false);
    for (const mode of [prod, "development"]) {
      expect(isCorsOriginAllowed("https://burgonomics.netlify.app", mode)).toBe(false);
      expect(corsOriginError("https://burgonomics.netlify.app", mode)?.status).toBe(403);
      expect(corsOriginError("https://burgonomics.netlify.app", mode)?.statusCode).toBe(403);
    }
  });

  it("allows a request with no Origin header", () => {
    expect(isCorsOriginAllowed(undefined, prod)).toBe(true);
    expect(corsOriginError(undefined, prod)).toBeNull();
  });

  it("rejects an unknown origin with a 403 error", () => {
    const err = corsOriginError("https://evil.example", prod);
    expect(err).not.toBeNull();
    expect(err?.status).toBe(403);
    expect(err?.statusCode).toBe(403);
  });

  it("rejects a look-alike origin instead of suffix-matching localhost", () => {
    expect(isCorsOriginAllowed("https://localhost.evil.example", prod)).toBe(false);
    expect(corsOriginError("https://localhost.evil.example", prod)?.status).toBe(403);
  });

  it("keeps every existing production entry and adds no wildcard/http localhost", () => {
    expect(APP_ALLOWED_ORIGINS).toEqual(
      expect.arrayContaining([
        "https://burgonomics.com",
        // The customer app's Android manifest verifies www, so the API must
        // accept it as a first-class origin (exact host, never a wildcard).
        "https://www.burgonomics.com",
        "https://partner.burgonomics.com",
        "capacitor://localhost",
      ])
    );
    expect(APP_ALLOWED_ORIGINS).not.toContain("*");
    expect(APP_ALLOWED_ORIGINS.some((o) => o.startsWith("http://"))).toBe(false);
    expect(isCorsOriginAllowed("http://localhost", prod)).toBe(false);
    // Adding www must not become suffix matching: look-alikes stay refused.
    expect(isCorsOriginAllowed("https://www.burgonomics.com.evil.example", prod)).toBe(false);
  });

  it("keeps plain-http dev origins out of production and available elsewhere", () => {
    expect(isCorsOriginAllowed("http://localhost:5173", prod)).toBe(false);
    expect(isCorsOriginAllowed("http://localhost:5173", "development")).toBe(true);
  });

  describe("APP_EXTRA_ALLOWED_ORIGINS exact operator allowlist", () => {
    const previous = process.env.APP_EXTRA_ALLOWED_ORIGINS;
    afterEach(() => {
      if (previous === undefined) delete process.env.APP_EXTRA_ALLOWED_ORIGINS;
      else process.env.APP_EXTRA_ALLOWED_ORIGINS = previous;
    });

    it("allows exactly the configured https preview origin in production", () => {
      process.env.APP_EXTRA_ALLOWED_ORIGINS =
        "https://burgonomics--petpooja-test-5tu507q2.web.app";
      expect(extraAllowedOrigins()).toEqual([
        "https://burgonomics--petpooja-test-5tu507q2.web.app",
      ]);
      expect(isCorsOriginAllowed("https://burgonomics--petpooja-test-5tu507q2.web.app", prod)).toBe(
        true
      );
      expect(
        corsOriginError("https://burgonomics--petpooja-test-5tu507q2.web.app", prod)
      ).toBeNull();
      // Never turns into suffix or wildcard matching for another preview host.
      expect(isCorsOriginAllowed("https://burgonomics--evil-123.web.app", prod)).toBe(false);
    });

    it("ignores wildcard, non-https, path-bearing and malformed entries", () => {
      process.env.APP_EXTRA_ALLOWED_ORIGINS = [
        "*",
        "https://*.web.app",
        "http://preview.web.app",
        "https://preview.web.app/path",
        "https://preview.web.app?x=1",
        "https://user@preview.web.app",
        "https://preview.web.app:99999",
        "https://preview.web.app:443",
      ].join(",");
      expect(extraAllowedOrigins()).toEqual(["https://preview.web.app:443"]);
      expect(isCorsOriginAllowed("https://preview.web.app", prod)).toBe(false);
      expect(isCorsOriginAllowed("https://preview.web.app:443", prod)).toBe(true);
      expect(isCorsOriginAllowed("https://evil.preview.web.app:443", prod)).toBe(false);
    });

    it("does nothing when the variable is unset or empty", () => {
      delete process.env.APP_EXTRA_ALLOWED_ORIGINS;
      expect(extraAllowedOrigins()).toEqual([]);
      expect(isCorsOriginAllowed("https://burgonomics--petpooja-test-5tu507q2.web.app", prod)).toBe(
        false
      );
      process.env.APP_EXTRA_ALLOWED_ORIGINS = "";
      expect(extraAllowedOrigins()).toEqual([]);
    });
  });
});
