import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * F24 — route wiring pin. The customer cancellation path must be
 * `requireAuth` ONLY (ownership is proved inside the service transaction); the
 * staff status API must keep its staff-only role stack so customers never
 * inherit branch scope / OTP gates.
 */
const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");

describe("F24 route wiring", () => {
  it("registers /orders/customerCancel with requireAuth only (never requireRole)", () => {
    const start = src.indexOf('app.post(\n  "/orders/customerCancel"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 400);
    expect(block).toContain("requireAuth");
    expect(block).not.toContain("requireRole");
    expect(block).toContain("validateBody(customerCancelSchema)");
  });

  it("enrols /orders/customerCancel in the App Check route allowlist now that httpClient attaches the token", () => {
    const listStart = src.indexOf("app.use(\n  [");
    expect(listStart).toBeGreaterThan(-1);
    const listEnd = src.indexOf("],\n  requireAppCheck", listStart);
    expect(listEnd).toBeGreaterThan(listStart);
    const allowlist = src.slice(listStart, listEnd);
    // `ordersService.cancelOrder` posts through `httpClient`, and `authSetup`
    // attaches `X-Firebase-AppCheck` on allowed origins (including Functions).
    expect(allowlist).toContain('"/orders/customerCancel"');
    // Grouped with the other customer /orders entries, not appended after /auth.
    expect(allowlist.indexOf('"/orders/customerCancel"')).toBeLessThan(allowlist.indexOf('"/auth/setClaims"'));
    // The comment documents the enrolment and client header source.
    const header = src.slice(src.lastIndexOf("// App Check attestation"), listStart);
    expect(header).toContain("ENROLLED: `/orders/customerCancel`");
  });

  it("enrols /orders/deliveryOtp, whose client already sends the App Check header", () => {
    const listStart = src.indexOf("app.use(\n  [");
    const listEnd = src.indexOf("],\n  requireAppCheck", listStart);
    const allowlist = src.slice(listStart, listEnd);
    expect(allowlist).toContain('"/orders/deliveryOtp"');
    // Grouped with the other customer /orders entries, not appended after /auth.
    expect(allowlist.indexOf('"/orders/deliveryOtp"')).toBeLessThan(allowlist.indexOf('"/auth/setClaims"'));
    // The route itself stays requireAuth-only for a customer-owned read: check
    // the middleware stack (up to the handler body), so the explanatory comment
    // that merely names `requireRole` cannot mask a real role gate.
    const routeStart = src.indexOf('app.post("/orders/deliveryOtp"');
    expect(routeStart).toBeGreaterThan(-1);
    const stackEnd = src.indexOf("async (req", routeStart);
    expect(stackEnd).toBeGreaterThan(routeStart);
    const stack = src.slice(routeStart, stackEnd);
    expect(stack).toContain("requireAuth");
    expect(stack).not.toContain("requireRole(");
  });

  it("keeps the staff status API staff-only", () => {
    // The App Check allowlist also names the path, so anchor on the ROUTE
    // registration, not the first textual occurrence.
    const start = src.indexOf('app.post(\n  "/orders/bumpStatus"');
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 300);
    expect(block).toContain('requireRole(["brand_owner", "developer", "branch_owner", "branch_staff"])');
    expect(block).not.toContain('"customer"');
  });
});
