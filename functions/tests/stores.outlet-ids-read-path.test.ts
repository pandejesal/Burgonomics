import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Static contract: no listed server reader may take an outlet id straight from
 * a public document. Every one routes through the private-first helper (or, for
 * orderRating, through middleware's already-private-first resolver), and every
 * listed server writer stages the private copies alongside its public write.
 */
function source(relative: string): string {
  return readFileSync(resolve(__dirname, "..", relative), "utf8");
}

const PRIVATE_FIRST_READERS: Array<[string, RegExp]> = [
  ["src/modules/payments/branchResolver.ts", /await resolveStoreOutletIds\(/],
  ["src/core/middleware.ts", /await resolveStoreOutletIds\(/],
  ["src/modules/payments/outletStatus.ts", /await resolveStoreOutletIds\(/],
  ["src/modules/orders/createOnlineDraft.ts", /await resolveStoreOutletIds\(/],
  ["src/modules/orders/createCashOrder.ts", /await resolveStoreOutletIds\(/],
  ["src/modules/orders/orderRating.ts", /await resolveOrderBranchId\(order, tx\)/],
  ["src/modules/stores/storeStatus.ts", /await findStoreIdsByPrivateOutletId\(/],
  ["src/modules/petpooja/testRunner.ts", /await findStoreIdsByPrivateOutletId\(/],
  ["src/modules/stores/resolveStoreWrite.ts", /await resolveStoreOutletIds\(/],
];

const PRIVATE_MIRROR_WRITERS = [
  "src/modules/stores/resolveStoreWrite.ts",
  "src/modules/stores/storeStatus.ts",
  "src/modules/petpooja/item86ingSync.ts",
  "src/modules/stores/directoryStatusGuard.ts",
  "src/modules/stores/outletIdMirror.ts",
];

describe("private-first read path (source audit)", () => {
  it.each(PRIVATE_FIRST_READERS)("%s uses a private-first resolver", (file, pattern) => {
    expect(source(file)).toMatch(pattern);
  });

  it.each(PRIVATE_MIRROR_WRITERS)("%s mirrors both outlet ids", (file) => {
    expect(source(file)).toContain("mirrorStoreOutletIds(");
  });

  it("keeps the two public field names inside the single dual-read helper", () => {
    const helper = source("src/modules/stores/privateOutletIds.ts");
    expect(helper).toContain('export const BRANCH_LINK_FIELD = "partnerBranchId"');
    expect(helper).toContain('export const REST_ID_FIELD = "petpoojaRestId"');
    expect(helper).toMatch(/privateIds\.branchId \?\? publicIds\.branchId/);

    const routes = source("src/modules/stores/outletLinkRoutes.ts");
    expect(routes).not.toMatch(/storefront\.data\?\.partnerBranchId/);
    expect(routes).not.toMatch(/storefront\.data\?\.petpoojaRestId/);
    expect(routes).toMatch(/await resolveStoreOutletIds\(/);
  });

  it("registers the four endpoints and the two mirror triggers in index.ts", () => {
    const index = source("src/index.ts");
    expect(index).toContain("registerOutletLinkRoutes(app)");
    expect(index).toContain("onStoreOutletIdMirror");
    expect(index).toContain("onAdminStoreOutletIdMirror");
  });
});
