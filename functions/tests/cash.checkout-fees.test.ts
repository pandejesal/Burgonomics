import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * CASH-FLOWS: the checkout screen must not offer a cash lane the server will
 * refuse. `POST /checkout/fees` already resolves the branch's money config, so
 * it also returns the branch's COD switch + ceiling. Advisory only — the
 * create route re-reads and enforces the same branch document.
 */
const { docs, db } = vi.hoisted(() => {
  const docs: Record<string, any> = {};
  const db: any = {
    collection: (name: string) => ({
      doc: (id: string) => ({
        id,
        path: `${name}/${id}`,
        get: async () => ({ exists: Object.hasOwn(docs, `${name}/${id}`), data: () => docs[`${name}/${id}`] }),
      }),
      // The canonical storefront resolver finds a branch's storefront by
      // querying the collection, exactly as production reads it.
      where: (field: string, _op: string, value: any) => ({
        limit: () => ({
          get: async () => {
            const found = Object.keys(docs)
              .filter((path) => path.startsWith(`${name}/`))
              .filter((path) => docs[path]?.[field] === value)
              .map((path) => {
                const id = path.slice(name.length + 1);
                return { id, data: () => docs[path] };
              });
            return { empty: found.length === 0, docs: found };
          },
        }),
      }),
    }),
  };
  return { docs, db };
});

vi.mock("../src/core/firebase", () => ({ db }));
vi.mock("firebase-admin", () => ({
  firestore: { FieldValue: { serverTimestamp: () => "ts" } },
  default: { firestore: { FieldValue: { serverTimestamp: () => "ts" } } },
}));

// The source now imports the modular subpath entrypoints, so project the
// legacy root-namespace double above onto each of them.
// See tests/helpers/firebaseAdminMock.ts for the pass-through rules.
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

import { resolveCheckoutFees } from "../src/modules/payments/checkoutFees";
import { clearBranchPricingCache } from "../src/modules/payments/branchPricing";
import { openStorefront } from "./helpers/storefronts";

const ask = (branchId = "branch_a") =>
  resolveCheckoutFees({ branchId, orderType: "takeaway", customerId: "customer_a" });

beforeEach(() => {
  for (const key of Object.keys(docs)) delete docs[key];
  clearBranchPricingCache();
  docs["branches/branch_a"] = { name: "Surat Adajan", packagingFee: 15 };
  // The live customer storefront for this branch (A4): a branch with no
  // storefront is not orderable, so the fixture carries the document.
  docs["stores/store_a"] = openStorefront("branch_a");
});

describe("checkout fees carry the branch's cash-on-delivery config", () => {
  it("fails closed to COD off when the branch is silent", async () => {
    await expect(ask()).resolves.toMatchObject({
      serviceable: true,
      packagingFee: 15,
      cashOnDelivery: {
        enabled: false,
        maxOrderValuePaise: 500000,
        reason: expect.stringMatching(/not available at this outlet/i),
      },
    });
  });

  it("reports a branch that has switched COD off", async () => {
    docs["branches/branch_a"] = {
      name: "Surat Adajan",
      packagingFee: 15,
      cashOnDelivery: { enabled: false },
    };
    clearBranchPricingCache();
    await expect(ask()).resolves.toMatchObject({
      cashOnDelivery: { enabled: false, maxOrderValuePaise: 500000 },
    });
  });

  it("reports a branch's own ceiling", async () => {
    docs["branches/branch_a"] = {
      name: "Surat Adajan",
      packagingFee: 15,
      cashOnDelivery: { enabled: true, maxOrderValuePaise: 25000 },
    };
    clearBranchPricingCache();
    await expect(ask()).resolves.toMatchObject({
      cashOnDelivery: { enabled: true, maxOrderValuePaise: 25000 },
    });
  });

  it("fails closed when the stored switch is malformed", async () => {
    docs["branches/branch_a"] = {
      name: "Surat Adajan",
      packagingFee: 15,
      cashOnDelivery: { enabled: "no" },
    };
    clearBranchPricingCache();
    await expect(ask()).rejects.toMatchObject({ statusCode: 503 });
  });
});
