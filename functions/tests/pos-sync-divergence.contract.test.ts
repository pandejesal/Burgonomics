import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Deploy-artifact contract for the POS divergence ledger.
 *
 * The behaviour is covered against a real emulator
 * (rules.pos-sync-divergences.emulator.test.ts) and against real code
 * (pos-sync-divergence.test.ts). This suite guards the two artifacts a future
 * edit can quietly break WITHOUT any unit test going red:
 *
 *  1. `firestore.rules` — the read grant must stay staff-scoped and the write
 *     grant must stay absent. A widened arm here would let a client forge a row
 *     (aiming a staff "retry" at an arbitrary POS item) or delete the evidence
 *     that the POS is stale.
 *  2. `firestore.indexes.json` — the menu listener is
 *     where(branchId ==) + orderBy(updatedAt desc). Without the composite the
 *     listener raises FAILED_PRECONDITION and the sticky panel never appears,
 *     which looks exactly like "no divergences".
 *  3. `index.ts` — the two routes must keep their auth/RBAC/validation chain;
 *     they are the only writers, so losing a middleware is a security change.
 */

const rulesPath = resolve(__dirname, "../../firestore.rules");
const indexesPath = resolve(__dirname, "../../firestore.indexes.json");
const indexTsPath = resolve(__dirname, "../src/index.ts");

function divergenceRulesBlock(): string {
  const source = readFileSync(rulesPath, "utf8");
  const marker = "match /pos_sync_divergences/{docId} {";
  const start = source.indexOf(marker);
  expect(start, "firestore.rules has no pos_sync_divergences match").toBeGreaterThan(-1);
  // The block closes at the first 4-space-indented brace after the match header.
  const end = source.indexOf("\n    }", start + marker.length);
  expect(end, "pos_sync_divergences match is not closed").toBeGreaterThan(-1);
  return source.slice(start, end);
}

describe("firestore.rules — pos_sync_divergences", () => {
  it("grants reads only to staff scoped to the row's own branch", () => {
    const block = divergenceRulesBlock();
    expect(block).toMatch(/allow read:\s*if isAuthenticated\(\) && ownsBranch\(resource\.data\.branchId\)/);
  });

  it("denies every client create, update and delete", () => {
    const block = divergenceRulesBlock();
    expect(block).toMatch(/allow create, update, delete:\s*if false/);
    // No stray write grant of any shape (a role-scoped `allow write` would be
    // just as fatal as an open one).
    expect(block).not.toMatch(/allow (create|update|delete|write)[^:]*:\s*if (is|hasRole|true)/);
  });
});

describe("firestore.indexes.json — pos_sync_divergences", () => {
  const manifest = JSON.parse(readFileSync(indexesPath, "utf8")) as {
    indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order: string }> }>;
  };

  it("declares the (branchId, updatedAt DESC) composite the listener needs", () => {
    const serving = manifest.indexes.find(
      (idx) =>
        idx.collectionGroup === "pos_sync_divergences" &&
        idx.queryScope === "COLLECTION" &&
        idx.fields.length === 2 &&
        idx.fields[0].fieldPath === "branchId" &&
        // Equality filter first, then the sort field — the order Firestore
        // requires for where() + orderBy() on different fields.
        idx.fields[1].fieldPath === "updatedAt",
    );
    expect(serving).toBeDefined();
    expect(serving!.fields[0].order).toBe("ASCENDING");
    expect(serving!.fields[1].order).toBe("DESCENDING");
  });
});

describe("index.ts — the two routes that may write the collection", () => {
  const source = readFileSync(indexTsPath, "utf8");

  function routeBlock(path: string): string {
    const start = source.indexOf(`app.post(\n  "${path}"`);
    expect(start, `${path} is not wired`).toBeGreaterThan(-1);
    // The route declaration through the end of its handler.
    const end = source.indexOf("app.post(", start + 1);
    return source.slice(start, end === -1 ? source.length : end);
  }

  it("guards the report route with auth, RBAC and body validation", () => {
    const block = routeBlock("/pos-sync/divergences/report");
    expect(block).toContain("requireAuth");
    expect(block).toContain("requireRole([\"brand_owner\", \"developer\", \"branch_owner\", \"branch_staff\"])");
    expect(block).toContain("validateBody(reportPosSyncDivergenceSchema)");
    expect(block).toContain("reportPosSyncDivergence(req.body, req.user)");
  });

  it("guards the resolve route the same way", () => {
    const block = routeBlock("/pos-sync/divergences/resolve");
    expect(block).toContain("requireAuth");
    expect(block).toContain("requireRole([\"brand_owner\", \"developer\", \"branch_owner\", \"branch_staff\"])");
    expect(block).toContain("validateBody(resolvePosSyncDivergenceSchema)");
    expect(block).toContain("resolvePosSyncDivergence(req.body, req.user)");
  });

  it("maps a refusal through staffErrorStatus, never to a 200", () => {
    const block = routeBlock("/pos-sync/divergences/report");
    expect(block).toContain("staffErrorStatus(err, 500)");
  });
});
