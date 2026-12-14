import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Scheduler wiring contracts for the ops/money jobs:
 *  - the guest-session cleanup must declare its own 540s timeout like every
 *    other long ops job instead of dying at the 60s v2 default;
 *  - the two top-level money schedulers must take the STRICT scheduler lock, so
 *    a missing lease skips the tick instead of running money unguarded.
 */
const src = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");

function optionsBlockOf(exportName: string): string {
  const anchor = `export const ${exportName} = onSchedule(`;
  const start = src.indexOf(anchor);
  expect(start, `${exportName} is registered`).toBeGreaterThan(-1);
  const open = src.indexOf("{", start);
  expect(open).toBeGreaterThan(start);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced options object for ${exportName}`);
}

function handlerBlockOf(exportName: string, length = 2200): string {
  const anchor = `export const ${exportName} = onSchedule(`;
  const start = src.indexOf(anchor);
  expect(start, `${exportName} is registered`).toBeGreaterThan(-1);
  return src.slice(start, start + length);
}

describe("ops scheduler wiring", () => {
  it("gives cleanupExpiredGuestSessions the shared 540s timeout", () => {
    const options = optionsBlockOf("cleanupExpiredGuestSessions");
    expect(options).toContain('schedule: "0 3 * * *"');
    expect(options).toMatch(/timeoutSeconds:\s*540/);
  });

  it("runs the two money schedulers under the strict lock", () => {
    for (const name of ["monthlyBranchSettlements", "monthlyBranchPayouts"]) {
      const handler = handlerBlockOf(name);
      expect(handler, `${name} uses withSchedulerLock`).toContain("withSchedulerLock(");
      expect(handler, `${name} is strict`).toContain('"strict-operation"');
    }
  });

  it("keeps the audit archive scheduler awaiting the worker (its failures are not swallowed)", () => {
    const handler = handlerBlockOf("archiveAdminAuditLogs");
    expect(handler).toContain("archiveAdminAuditLogsWorker()");
    expect(handler).not.toMatch(/catch\s*\(/);
  });
});
