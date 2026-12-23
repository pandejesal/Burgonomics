import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * F06 — `users/{uid}.active` is an AUTHORIZATION input, and it is SERVER-OWNED.
 *
 * Source pin over the canonical rules copy in this worktree. Behavioural proof
 * (assertFails/assertSucceeds under the emulator) lives in the customer worktree
 * rules suite, which is the only tree with a rules-emulator lane.
 *
 * Before F06: `hasRole` read only `admins/{uid}` + token claims, so a suspended
 * operator kept every branch read/write; and the brand `users/{uid}` update arm
 * was `isBrandOwner() && fcmTokensRemovalOnly()`, which admits ANY non-fcmTokens
 * key — including `active`. That is how the partner "Suspend" button wrote the
 * flag the rules then ignored.
 */

const source = readFileSync(
  resolve(__dirname, "../../firestore.rules"),
  "utf8",
);

describe("F06 — suspension is an authorization input, and is server-owned", () => {
  it("defines a single activation predicate reading users/{uid}.active", () => {
    expect(source).toContain("function staffProfile()");
    expect(source).toContain("function staffActive()");
    expect(source).toContain("documents/users/$(request.auth.uid)");
    expect(source).toMatch(
      /get\('active', false\)|data\.get\('active', false\)/,
    );
  });

  it("hasRole is registry-only, so a stale token claim cannot survive a demotion", () => {
    const hasRole = source.slice(
      source.indexOf("function hasRole"),
      source.indexOf("function isAdmin"),
    );
    // The admins/{uid} registry is the sole role authority. The token-claim
    // fallback was removed: rules cannot see refresh-token revocation, so
    // trusting `request.auth.token.role` kept a demoted operator's writes
    // alive until their ID token expired.
    expect(hasRole).toContain("getAdminDoc().data.role in roles");
    expect(hasRole).not.toContain("request.auth.token.role");
    expect(
      (hasRole.match(/staffActive\(\)/g) ?? []).length,
    ).toBeGreaterThanOrEqual(1);
    // `staffActive()` is the LAST conjunct: a caller whose role test already
    // fails performs no extra document read.
    expect(hasRole).toMatch(
      /exists\([^;]*getAdminDoc\(\)\.data\.role in roles[^;]*staffActive\(\)\s*\)\s*;/s,
    );
  });

  it("orders: privileged writes are gated, the customer arm is not", () => {
    const orders = source.slice(
      source.indexOf("match /orders/{orderId}"),
      source.indexOf("match /branches/{branchId}"),
    );
    // Gate reaches orders through isBrandOwner()/isBranchOwner()/hasRole().
    expect(orders).toContain("isBrandOwner()");
    expect(orders).toContain("isBranchOwner()");
    // The customer arm stays claim-free (no staff-profile prerequisite). Slice
    // from its own comment so the preceding ownsBranch() arm is excluded.
    const customerArm = orders.slice(
      orders.indexOf("// F24: customers may NOT write"),
    );
    expect(customerArm).toContain("orderBelongsToCaller(resource.data)");
    expect(customerArm).not.toContain("staffActive()");
    expect(customerArm).not.toContain("hasRole(");
    // The canonical ownership helper is the only place the caller uid enters
    // the customer arm (W22-R5-F3); a disagreeing userId alias never grants it.
    const ownershipHelper = source.slice(
      source.indexOf("function orderBelongsToCaller"),
      source.indexOf(
        "allow read: if (isAuthenticated()",
        source.indexOf("function orderBelongsToCaller"),
      ),
    );
    expect(ownershipHelper).toContain("request.auth.uid");
    expect(ownershipHelper).toContain("data.keys().hasAny(['customerId'])");
  });

  it("users/{uid}.active is server-owned for every client path", () => {
    const users = source.slice(
      source.indexOf("match /users/{userId}"),
      source.indexOf("// SALES: ORDERS"),
    );
    // No client allow-arm may carry `active` in an allowlist.
    expect(users).not.toMatch(/allow[^;]*hasOnly\([^)]*active[^)]*\)/);
    // Both existing denylists keep naming it on create + self-update.
    const activeDenials = users.match(/'active'/g) ?? [];
    expect(activeDenials.length).toBeGreaterThanOrEqual(2);
    // The brand update arm names the suspension fields in its hasAny diff guard.
    const brandArm = users.slice(
      users.indexOf("allow update: if (isBrandOwner()"),
    );
    expect(brandArm).toContain("suspendedAt");
    expect(brandArm).toContain("suspendedBy");
  });

  it("customer profile paths do not require a staff profile (no customer lockout)", () => {
    // `match /customers/{customerId}` and self-profile reads stay on isUser().
    const customers = source.slice(
      source.indexOf("match /customers/{customerId}"),
      source.indexOf("match /users/{userId}"),
    );
    expect(customers).toContain("isUser(customerId)");
    expect(customers).not.toContain("staffActive()");
  });
});

/**
 * PIN state is server-owned: no route sets or verifies a POS PIN, so a
 * client-asserted `pinSet`/`hashedPin` must be denied on BOTH the create and
 * both update arms. Before this, the fields were not denied at all and the
 * partner console could hash a 4-digit PIN in the browser and stamp it.
 */
describe("PIN state is server-owned in users/{uid}", () => {
  const usersBlock = () => {
    const start = source.indexOf("match /users/{userId}");
    // The FIRST `/addresses` match belongs to a different path, so locate the
    // nested one AFTER the users block starts.
    const end = source.indexOf("match /addresses/{addressId}", start);
    return source.slice(start, end);
  };

  it("denies PIN fields on create", () => {
    const block = usersBlock();
    const create = block.slice(block.indexOf("allow create"), block.indexOf("allow update"));
    expect(create).toContain("'pinSet'");
    expect(create).toContain("'hashedPin'");
    expect(create).toContain("'pin'");
  });

  it("denies PIN fields on the brand arm and the owner arm of update", () => {
    const block = usersBlock();
    const update = block.slice(block.indexOf("allow update"));
    expect((update.match(/['"]hashedPin['"]/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((update.match(/['"]pinSet['"]/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
