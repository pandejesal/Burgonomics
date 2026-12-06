import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Review-5 finding 6: a fabricated "sent" result may exist only in a Vitest
 * worker. NODE_ENV=test or a bare VITEST variable must not suppress a real
 * transport call, and a declared production process must NEVER take the stub.
 */

const h = vi.hoisted(() => {
  const send = vi.fn(async (_message: any) => ({ messageId: "unit-fcm-id" }));
  const db: any = {
    collection: () => {
      throw new Error("unexpected Firestore access in this unit test");
    },
  };
  return { send, db };
});

vi.mock("../src/core/firebase", () => ({ db: h.db, messaging: { send: h.send } }));
vi.mock("firebase-admin", () => ({
  firestore: { FieldValue: { serverTimestamp: () => "UNIT_TIMESTAMP" } },
}));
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

import { sendFcmMessage } from "../src/modules/notifications/fcmClient";
import { TRUSTED_SERVER_ACTOR } from "../src/modules/notifications/sendGate";

const KEYS = ["VITEST", "NODE_ENV", "BURGONOMICS_ENV"];
let saved: Record<string, string | undefined> = {};

const message: any = {
  topic: "branch_branch_1_orders",
  notification: { title: "unit", body: "unit" },
};
const opts = { purpose: "operational" as const, actor: TRUSTED_SERVER_ACTOR };

beforeEach(() => {
  saved = {};
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  h.send.mockClear();
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("FCM send stub boundary", () => {
  it("stubs the transport only for VITEST === 'true'", async () => {
    process.env.VITEST = "true";
    expect(await sendFcmMessage(message, opts)).toBe(true);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("does not stub on NODE_ENV=test alone", async () => {
    process.env.NODE_ENV = "test";
    await sendFcmMessage(message, opts);
    expect(h.send).toHaveBeenCalledOnce();
  });

  it("does not stub on a non-literal VITEST value", async () => {
    process.env.VITEST = "1";
    await sendFcmMessage(message, opts);
    expect(h.send).toHaveBeenCalledOnce();
  });

  it("never stubs a declared production process even with VITEST=true", async () => {
    process.env.VITEST = "true";
    process.env.BURGONOMICS_ENV = "production";
    await sendFcmMessage(message, opts);
    expect(h.send).toHaveBeenCalledOnce();
  });
});
