import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P2 security regression: raw error text must not reach unauthenticated
 * callers or logs. The boot guard, the branch_secrets read, and the
 * customer payment screen each used to emit it verbatim.
 */
const read = (relative: string) => readFileSync(resolve(process.cwd(), relative), "utf8");

describe("error disclosure fixes", () => {
  it("index.ts answers the boot-guard 503 with a static message only", () => {
    const source = read("src/index.ts");
    expect(source).toContain('res.status(503).json({ error: "Service unavailable" })');
    expect(source).not.toContain("Production keys not configured");
    expect(source).not.toMatch(/res\.status\(503\)\.json\(\{ error: err/);
  });

  it("menuSyncWebhook logs only the branch_secrets error code", () => {
    const source = read("src/modules/petpooja/menuSyncWebhook.ts");
    expect(source).toContain("branch_secrets read failed for ${branchId} (code=${code})");
    expect(source).not.toContain("branch_secrets read failed for ${branchId}:`, err?.message");
  });

  it("payment.tsx uses the sanitizing logger with a code, never console.error", () => {
    const source = read("../burgonomics-foundation-core/src/routes/payment.tsx");
    expect(source).not.toContain("console.error");
    expect(source).toContain("logger.error");
    expect(source).toMatch(/logger\.error\([^)]*\{[^}]*code:/s);
    expect(source).toContain('"PAYMENT_INIT_ERROR"');
  });
});
