import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/firebase", () => ({ db: { collection: vi.fn() } }));
vi.mock("../src/modules/audit/auditLog", () => ({ writeAuditLog: vi.fn(async () => {}) }));
vi.mock("../src/modules/auth/evidenceStorage", () => ({
  deleteEvidenceForUser: vi.fn(async () => ({ ok: true, filesDeleted: 0, reason: null })),
}));
vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TS",
    delete: () => "__DELETE__",
  };
  const firestoreFn: any = vi.fn(() => ({ collection: vi.fn() }));
  firestoreFn.FieldValue = FieldValue;
  return { default: { firestore: firestoreFn, FieldValue }, firestore: firestoreFn, FieldValue };
});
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

import {
  ANONYMISED_NAME,
  REDACTED_TEXT,
  chatThreadAnonymisationPatch,
} from "../src/modules/auth/accountAnonymisation";

const UID = "u_ada";
const chat = (title: string) => ({
  participantNames: { [UID]: "Ada", u_adam: "Adam" },
  title,
});

describe("chatThreadAnonymisationPatch — DM title + participantNames (P2)", () => {
  it("replaces only the exact segment: 'Ada & Adam' keeps Adam intact", () => {
    const patch = chatThreadAnonymisationPatch(chat("Ada & Adam"), UID);
    expect(patch.title).toBe(`${ANONYMISED_NAME} & Adam`);
  });

  it("replaces only the exact segment in second position: 'Adam & Ada'", () => {
    const patch = chatThreadAnonymisationPatch(chat("Adam & Ada"), UID);
    expect(patch.title).toBe(`Adam & ${ANONYMISED_NAME}`);
  });

  it("does not rewrite a title that merely contains the name as substring", () => {
    const patch = chatThreadAnonymisationPatch(chat("Adam"), UID);
    expect(patch).not.toHaveProperty("title");
    // participantNames leaf is still scrubbed, so the patch is non-empty.
    expect(patch.participantNames).toEqual({ [UID]: ANONYMISED_NAME });
  });

  it("replaces a lone exact-segment title", () => {
    const patch = chatThreadAnonymisationPatch(chat("Ada"), UID);
    expect(patch.title).toBe(ANONYMISED_NAME);
  });

  it("does not leave the deleted name unreachable when two display names collide", () => {
    const both = chatThreadAnonymisationPatch(chat("Ada & Ada"), UID);
    expect(both.title).toBe(`${ANONYMISED_NAME} & ${ANONYMISED_NAME}`);
    const prose = chatThreadAnonymisationPatch(chat("Chat with Ada about Ada"), UID);
    expect(prose.title).toBe(`Chat with ${ANONYMISED_NAME} about ${ANONYMISED_NAME}`);
  });

  it("merge-sets only participantNames[uid] as a nested map, never the whole snapshot map", () => {
    const patch = chatThreadAnonymisationPatch(chat("Ada & Adam"), UID);
    // A dotted `participantNames.<uid>` key is literal under set-merge and
    // would leave the real nested map untouched. The nested map merges only
    // this uid's entry and preserves the other participant.
    expect(patch.participantNames).toEqual({ [UID]: ANONYMISED_NAME });
    expect(patch.participantNames).not.toHaveProperty("u_adam");
    expect(Object.keys(patch).some((k) => k.includes("."))).toBe(false);
  });

  it("still redacts own last-message preview and sender", () => {
    const patch = chatThreadAnonymisationPatch(
      { ...chat("Ada & Adam"), lastMessageSender: "Ada", lastMessageText: "hi" },
      UID
    );
    expect(patch.lastMessageSender).toBe(ANONYMISED_NAME);
    expect(patch.lastMessageText).toBe(REDACTED_TEXT);
  });
});
