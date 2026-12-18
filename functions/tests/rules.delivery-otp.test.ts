import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const rules = readFileSync(resolve(__dirname, "../../firestore.rules"), "utf8");
const functionBody = (name: string) => rules.split(`function ${name}()`)[1]?.split("\n    }")[0] ?? "";
/** The top-level orders block (the last `match /orders/{orderId}`). */
const topLevelOrdersBlock = () => {
  const start = rules.lastIndexOf("match /orders/{orderId}");
  const end = rules.indexOf("match /", start + 10);
  return rules.slice(start, end === -1 ? rules.length : end);
};

describe("delivery OTP metadata is server only (canonical source contract)", () => {
  it.each(["deliveryOtpVersion", "deliveryOtpConsumedAt"])("protects %s at update", (field) => {
    expect(functionBody("orderServerOwnedKeys")).toContain(`'${field}'`);
  });

  it("orders are server-created, so client create is a flat denial", () => {
    const orders = topLevelOrdersBlock();
    expect(orders).toContain("allow create: if false;");
    // No create-time field mask can be re-wired behind the denial.
    expect(orders).not.toMatch(/orderCreate\w*\(/);
  });

  it("retains both brand and branch update guards", () => {
    expect(rules.match(/affectedKeys\(\)\.hasAny\(orderServerOwnedKeys\(\)\)/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
