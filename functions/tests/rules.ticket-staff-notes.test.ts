import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * W9-R5-F1 rules pins for `support_tickets/{ticketId}/staff_notes/{noteId}`.
 *
 * Textual, like the sibling rules suites: the behavioural matrix lives in
 * `rules.ticket-staff-reads.emulator.test.ts` and needs a real Firestore
 * emulator (Java 21+). This suite is the credential-free half — it fails in
 * plain CI if the brand-wide `isStaff()` arm ever comes back, even on a machine
 * that cannot start the emulator.
 *
 * The defect: `allow read: if isStaff()` on a subcollection whose documents
 * carried no branch let a branch_owner / branch_staff of ANY outlet read every
 * branch's internal notes. The note now stamps `branchId` (tickets.service) and
 * the arms are scoped exactly like the parent ticket.
 */
const source = readFileSync(resolve(__dirname, "../../firestore.rules"), "utf8");

function matchBlock(path: string): string {
  const start = source.indexOf(`match /${path}`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("match /", start + 10);
  return source.slice(start, end === -1 ? source.length : end);
}

describe("W9-R5-F1 staff_notes read scope", () => {
  it("is branch-scoped, not the brand-wide isStaff() arm", () => {
    const block = matchBlock("staff_notes/{noteId}");
    // No blanket staff role set: that is the exact shape of the defect.
    expect(block).not.toContain("isStaff()");
    // Brand: whole estate (they run the brand).
    expect(block).toContain("isBrandOwner()");
    // Branch: OWNER-only, and only for a note stamped with a branch it owns.
    // W10-R5-F1: expressed through the dedicated owner-only scope helper —
    // `ownsBranch()` ALSO admits branch_staff, so it was the wrong vocabulary
    // for a note whose text must never reach a non-owner.
    expect(block).toContain("ownsBranchAsOwner(resource.data.branchId)");
    expect(block).not.toContain("ownsBranch(resource.data.branchId)");
    // The roles that already read every parent ticket regardless of branch.
    expect(block).toContain("hasRole(['support'])");
    expect(block).toContain("regionalOrderRead(resource.data.branchId)");
    // branch_staff keeps NO arm: reading internal notes is an owner decision.
    expect(block).not.toContain("isBranchOwner()");
  });

  it("documents the constrained-LIST contract the Partner thread reader uses", () => {
    // W10-R5-F1: rules are not filters. Every branch-scoped arm reads
    // `resource.data.branchId`, so a branch_owner/regional LIST is only provable
    // when the query constrains branchId; the comment above the match must state
    // that contract and point at the emulator proof matrix.
    // W11: the reader chunks its scope into `in` queries (a single branch is a
    // one-element chunk); an `==` constraint on one branch is equally provable.
    const at = source.indexOf("match /staff_notes/{noteId}");
    expect(at).toBeGreaterThan(-1);
    const precedingComment = source.slice(Math.max(0, at - 2000), at);
    expect(precedingComment).toContain("where('branchId', 'in', <held-branch chunk>)");
    expect(precedingComment).toContain("where('branchId', '==', <branch>)");
    // The old wording described an equality query the reader never sends.
    expect(precedingComment).not.toContain("where('branchId', '==', <the ticket's branch>)");
    expect(precedingComment).toContain("rules are not filters");
    expect(precedingComment).toContain("rules.ticket-staff-reads.emulator.test.ts");
  });

  it("keeps every client write denied (the Admin SDK writes the note)", () => {
    const block = matchBlock("staff_notes/{noteId}");
    expect(block).toContain("allow create, update, delete: if false;");
    expect(block).not.toMatch(/allow (create|update|delete)[^\n]*\bif\b(?!\s*false)/);
  });

  it("leaves the parent ticket arms untouched", () => {
    // Positive control: the parent still admits its own branch's staff — the
    // narrowing above is about the NOTE text, not about who sees a ticket.
    const parent = matchBlock("support_tickets/{ticketId}");
    expect(parent).toContain("isBranchOwner() && ownsBranch(resource.data.branchId)");
    expect(parent).toContain("regionalOrderRead(resource.data.branchId)");
    expect(parent).toContain("resource.data.customerId == request.auth.uid");
  });
});
