import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  authorizeHttpTopicPublish,
  filterReleasableTopics,
  filterSubscribableTopics,
  normalizeBranchScope,
  topicCallerFromClaims,
  topicsForStaffScope,
} from "../src/modules/notifications/topics";

const { docs, control } = vi.hoisted(() => ({
  docs: {} as Record<string, any>,
  control: { failColumns: [] as string[], reads: [] as string[] },
}));

vi.mock("../src/core/firebase", () => ({
  db: {
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          control.reads.push(`${name}/${id}`);
          if (control.failColumns.includes(name)) throw new Error("read unavailable");
          const key = `${name}/${id}`;
          return { exists: key in docs, data: () => docs[key] };
        },
      }),
    }),
  },
}));
vi.mock("firebase-functions/logger", () => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
}));

import * as logger from "firebase-functions/logger";
import { resolveTopicCaller } from "../src/modules/notifications/topicCaller";

// Loop 4/120: branch operational topics are staff-only — customers must never
// attach a branch's KOT/ticket pushes to their own token. SEC-01: staff are
// additionally scoped to their assigned branch ids.
describe("filterSubscribableTopics", () => {
  const branch = ["branch_branch_01_orders", "branch_branch_01_tickets"];

  it("customer role gets NO branch topics", () => {
    expect(filterSubscribableTopics(branch, { role: "customer", branchIds: ["branch_01"] })).toEqual([]);
  });

  it("anonymous (no role) gets NO branch topics", () => {
    expect(filterSubscribableTopics(branch, {})).toEqual([]);
  });

  it("branch_staff keeps only their own branch topics", () => {
    expect(
      filterSubscribableTopics(branch, { role: "branch_staff", branchIds: ["branch_01"] })
    ).toEqual(branch);
  });

  it("refuses another branch's topics to branch staff (SEC-01)", () => {
    const topics = ["branch_branch_A_orders", "branch_branch_B_orders", "branch_branch_A_tickets"];
    expect(
      filterSubscribableTopics(topics, { role: "branch_staff", branchIds: ["branch_A"] })
    ).toEqual(["branch_branch_A_orders", "branch_branch_A_tickets"]);
  });

  it("lets brand admins and support observe every branch (SEC-01)", () => {
    const topics = ["branch_branch_A_orders", "branch_branch_B_orders"];
    expect(
      filterSubscribableTopics(topics, { role: "brand_owner", isBrandAdmin: true })
    ).toEqual(topics);
    expect(filterSubscribableTopics(topics, { role: "support" })).toEqual(topics);
  });

  it("brand_owner keeps branch topics + superadmins", () => {
    expect(
      filterSubscribableTopics([...branch, "superadmins"], {
        role: "brand_owner",
        isBrandAdmin: true,
      })
    ).toEqual([...branch, "superadmins"]);
  });

  it("regional_manager keeps regional_managers but not superadmins", () => {
    expect(
      filterSubscribableTopics(["regional_managers", "superadmins"], { role: "regional_manager" })
    ).toEqual(["regional_managers"]);
  });

  it("rejects garbage topics, non-strings, and caps at 12", () => {
    const many = Array.from({ length: 20 }, (_, i) => `branch_b${i}_orders`);
    const out = filterSubscribableTopics(
      ["../../etc", 42 as any, "branch_!_orders", ...many],
      { role: "support" }
    );
    expect(out).toHaveLength(12);
    expect(out.every((t) => /^branch_b\d+_orders$/.test(t))).toBe(true);
  });

  it("tickets_escalated is brand/support/regional-only (cross-branch fan-out)", () => {
    expect(filterSubscribableTopics(["tickets_escalated"], { role: "customer" })).toEqual([]);
    // Branch-scoped staff no longer receive EVERY branch's escalations: they
    // are paged on their own branch_<id>_tickets topic instead.
    expect(
      filterSubscribableTopics(["tickets_escalated"], { role: "branch_staff", branchIds: ["b1"] })
    ).toEqual([]);
    expect(
      filterSubscribableTopics(["tickets_escalated"], { role: "branch_owner", branchIds: ["b1"] })
    ).toEqual([]);
    expect(
      filterSubscribableTopics(["tickets_escalated"], { role: "regional_manager" })
    ).toEqual(["tickets_escalated"]);
    expect(filterSubscribableTopics(["tickets_escalated"], { role: "support" })).toEqual([
      "tickets_escalated",
    ]);
    expect(
      filterSubscribableTopics(["tickets_escalated"], { role: "brand_owner", isBrandAdmin: true })
    ).toEqual(["tickets_escalated"]);
  });

  it("topicsForStaffScope mirrors the subscribe gate (no tickets_escalated for branch roles)", () => {
    const branchStaff = topicsForStaffScope({ role: "branch_staff", branchIds: ["b1"] });
    expect(branchStaff).toEqual(["branch_b1_orders", "branch_b1_tickets"]);
    expect(branchStaff).not.toContain("tickets_escalated");

    const regional = topicsForStaffScope({ role: "regional_manager", branchIds: ["b1"] });
    expect(regional).toContain("tickets_escalated");
    expect(regional).toContain("regional_managers");

    const brand = topicsForStaffScope({ role: "brand_owner", isBrandAdmin: true, branchIds: [] });
    expect(brand).toEqual(expect.arrayContaining(["superadmins", "tickets_escalated"]));
    expect(brand).not.toContain("branch_b1_orders");
  });

  it("builds the caller from existing claims only (SEC-01)", () => {
    expect(
      topicCallerFromClaims({ role: "branch_staff", branchIds: ["b1", 42], isBrandAdmin: false })
    ).toEqual({ role: "branch_staff", isBrandAdmin: false, branchIds: ["b1"] });
    expect(topicCallerFromClaims({ role: "developer" }).isBrandAdmin).toBe(true);
    expect(topicCallerFromClaims({ role: "customer" }).branchIds).toEqual([]);
    // Contradictory claims veto rather than granting brand authority.
    expect(
      topicCallerFromClaims({ role: "branch_staff", isBrandAdmin: true, branchIds: ["b1"] })
        .isBrandAdmin
    ).toBe(false);
    expect(
      topicCallerFromClaims({ role: "brand_owner", isBrandAdmin: false }).isBrandAdmin
    ).toBe(false);
    expect(
      topicsForStaffScope({ role: "branch_staff", isBrandAdmin: true, branchIds: ["b1"] })
    ).not.toContain("superadmins");
    expect(
      authorizeHttpTopicPublish(
        { role: "branch_staff", isBrandAdmin: true, branchIds: ["b1"] },
        "superadmins"
      ).allowed
    ).toBe(false);
    expect(
      authorizeHttpTopicPublish(
        { role: "brand_owner", isBrandAdmin: false, branchIds: [] },
        "superadmins"
      ).allowed
    ).toBe(false);
  });
});

// Release (unsubscribe) is authorized by token ownership + staff role, NOT by
// the caller's current branch scope: after a branch switch the stale topics
// belong to the previous branch and must still be releasable.
describe("filterReleasableTopics", () => {
  it("allows a staff caller to release topics outside its CURRENT branch scope", () => {
    expect(
      filterReleasableTopics(
        ["branch_branch_old_orders", "branch_branch_old_tickets", "tickets_escalated"],
        { role: "branch_staff", branchIds: ["branch_new"] }
      )
    ).toEqual([
      "branch_branch_old_orders",
      "branch_branch_old_tickets",
      "tickets_escalated",
    ]);
  });

  it("refuses customers and anonymous callers", () => {
    expect(filterReleasableTopics(["branch_b1_orders"], { role: "customer" })).toEqual([]);
    expect(filterReleasableTopics(["branch_b1_orders"], {})).toEqual([]);
  });

  it("keeps the published-topic allowlist: garbage and unknown fan-outs are dropped", () => {
    expect(
      filterReleasableTopics(
        ["branch_b1_orders", "../../etc", "branch_!_orders", "not_a_topic", 42 as any],
        { role: "branch_staff" }
      )
    ).toEqual(["branch_b1_orders"]);
  });

  it("dedupes and caps at 12", () => {
    const many = Array.from({ length: 20 }, (_, i) => `branch_b${i}_orders`);
    const out = filterReleasableTopics([...many, "branch_b0_orders"], { role: "support" });
    expect(out).toHaveLength(12);
  });
});

describe("legacy scope shapes and doc fallback (SEC-01b)", () => {  const topicsFor = (branch: string) => [
    `branch_${branch}_orders`,
    "branch_branch_B_orders",
  ];
  const ownBranchTopics = (caller: any) =>
    filterSubscribableTopics(topicsFor("branch_A"), caller);

  beforeEach(() => {
    for (const key of Object.keys(docs)) delete docs[key];
    control.failColumns = [];
    control.reads = [];
    vi.mocked(logger.warn).mockClear();
  });

  it("normalizes array, string-shaped plural and singular claims, deduped and trimmed", () => {
    expect(normalizeBranchScope(["a", " b ", "", "a"])).toEqual(["a", "b"]);
    expect(normalizeBranchScope("branch_A")).toEqual(["branch_A"]);
    expect(normalizeBranchScope(undefined, "branch_A", null)).toEqual(["branch_A"]);
  });

  it.each([
    ["array plural", { branchIds: ["branch_A"] }],
    ["string plural", { branchIds: "branch_A" }],
    ["singular", { branchId: "branch_A" }],
  ])("keeps the caller's own branch and refuses another (%s)", (_label, claims) => {
    const caller = topicCallerFromClaims({ role: "branch_staff", ...(claims as any) });
    expect(caller.branchIds).toEqual(["branch_A"]);
    expect(ownBranchTopics(caller)).toEqual(["branch_branch_A_orders"]);
  });

  it("never reads or trusts a client-writable users/{uid} branch (SEC-01c)", async () => {
    // firestore.rules does not mask branchId on users/{uid}, so a staffer can
    // write their own branchId. Topic scope must never be read from there.
    docs["users/u1"] = { branchId: "branch_B" };
    const caller = await resolveTopicCaller({ uid: "u1", role: "branch_staff" });
    expect(caller.branchIds).toEqual([]);
    expect(ownBranchTopics(caller)).toEqual([]);
    expect(control.reads).not.toContain("users/u1");
  });

  it("falls back to admins/{uid} when the claims carry no scope", async () => {
    docs["users/u2"] = { role: "branch_staff" };
    docs["admins/u2"] = { branchIds: "branch_A" };
    const caller = await resolveTopicCaller({ uid: "u2", role: "branch_staff" });
    expect(caller.branchIds).toEqual(["branch_A"]);
    expect(ownBranchTopics(caller)).toEqual(["branch_branch_A_orders"]);
  });

  it("fails closed (no branch topics) when the fallback read fails", async () => {
    control.failColumns = ["users", "admins"];
    const caller = await resolveTopicCaller({ uid: "u3", role: "branch_staff" });
    expect(caller.branchIds).toEqual([]);
    expect(ownBranchTopics(caller)).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("never widens scope for customers or when claims already have it", async () => {
    docs["users/u4"] = { branchId: "branch_A" };
    const customer = await resolveTopicCaller({ uid: "u4", role: "customer" });
    expect(customer.branchIds).toEqual([]);
    const scoped = await resolveTopicCaller({
      uid: "u5",
      role: "branch_staff",
      branchIds: ["branch_B"],
    });
    expect(scoped.branchIds).toEqual(["branch_B"]);
  });
});

// HTTP PUBLISH (POST /notifications/dispatch topic path) is a stricter
// authority than subscribe: receiving a topic never implied sending to it.
describe("authorizeHttpTopicPublish", () => {
  const support = { role: "support" };
  const brand = { role: "brand_owner", isBrandAdmin: true };
  const regional = { role: "regional_manager", branchIds: ["b1"] };
  const branchStaff = { role: "branch_staff", branchIds: ["b1"] };
  const branchOwner = { role: "branch_owner", branchIds: ["b1"] };
  const customer = { role: "customer", branchIds: ["b1"] };

  it("global fan-out topics publish ONLY as brand/support", () => {
    for (const topic of ["tickets_escalated", "regional_managers", "superadmins"]) {
      expect(authorizeHttpTopicPublish(support, topic).allowed).toBe(true);
      expect(authorizeHttpTopicPublish(brand, topic).allowed).toBe(true);
      // Low-privilege roles are removed from global escalation publishing
      // even when the topic is inside their subscribe scope (regional).
      expect(authorizeHttpTopicPublish(branchStaff, topic).allowed).toBe(false);
      expect(authorizeHttpTopicPublish(branchOwner, topic).allowed).toBe(false);
      expect(authorizeHttpTopicPublish(regional, topic).allowed).toBe(false);
      expect(authorizeHttpTopicPublish(customer, topic).allowed).toBe(false);
    }
  });

  it("branch topics publish as brand/support anywhere, else own-branch only", () => {
    expect(authorizeHttpTopicPublish(support, "branch_b2_orders")).toMatchObject({
      allowed: true,
      branchId: "b2",
    });
    expect(authorizeHttpTopicPublish(brand, "branch_b2_tickets").allowed).toBe(true);
    expect(authorizeHttpTopicPublish(branchStaff, "branch_b1_orders")).toMatchObject({
      allowed: true,
      branchId: "b1",
    });
    expect(authorizeHttpTopicPublish(branchStaff, "branch_b2_orders")).toMatchObject({
      allowed: false,
      reason: "branch_outside_scope",
    });
    expect(authorizeHttpTopicPublish(branchStaff, "branch_b1_orders")!.allowed).toBe(true);
    expect(
      authorizeHttpTopicPublish({ role: "branch_staff", branchIds: [] }, "branch_b1_orders")
        .allowed
    ).toBe(false);
  });

  it("confines HTTP data to the server-template key vocabulary", () => {
    const ok = { type: "NEW_KOT", orderId: "o1", orderNumber: "BG-1", branchId: "b1" };
    expect(authorizeHttpTopicPublish(branchStaff, "branch_b1_orders", ok).allowed).toBe(true);
    expect(authorizeHttpTopicPublish(support, "branch_b1_orders", ok).allowed).toBe(true);
    // No data at all is fine (copy-only brand announcements).
    expect(authorizeHttpTopicPublish(support, "branch_b1_orders").allowed).toBe(true);
    // Rogue keys (click_action smuggling, arbitrary payloads) refuse for
    // EVERY HTTP caller, brand included; trusted server sends bypass HTTP.
    for (const rogue of [
      { click_action: "https://evil.example" },
      { url: "https://evil.example" },
      { type: "NEW_KOT", secret: "x" },
    ]) {
      expect(authorizeHttpTopicPublish(branchStaff, "branch_b1_orders", rogue)).toMatchObject({
        allowed: false,
        reason: "data_keys_forbidden",
      });
      expect(authorizeHttpTopicPublish(brand, "branch_b1_orders", rogue).allowed).toBe(false);
    }
    // A branchId naming a DIFFERENT branch than the topic is smuggling.
    expect(
      authorizeHttpTopicPublish(branchStaff, "branch_b1_orders", { branchId: "b2" })
    ).toMatchObject({ allowed: false, reason: "data_keys_forbidden" });
  });

  it("refuses unknown topic shapes and non-staff callers fail-closed", () => {
    for (const topic of ["upcoming_b1", "all_devices", "branch_b1", "B1", "", 42]) {
      expect(authorizeHttpTopicPublish(brand, topic as any).allowed).toBe(false);
    }
    expect(authorizeHttpTopicPublish({} as any, "branch_b1_orders").allowed).toBe(false);
    expect(authorizeHttpTopicPublish(customer, "branch_b1_orders").allowed).toBe(false);
  });
});
