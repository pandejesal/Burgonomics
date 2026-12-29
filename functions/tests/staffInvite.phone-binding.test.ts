import { describe, it, expect, vi, beforeEach } from "vitest";

// Security regression: unverified E.164 `input.phone` must never be attached
// to Firebase Auth as `phoneNumber` (neither on createUser nor updateUser),
// because Phone Auth OTP would then sign into the staff-privileged uid (or
// fail with auth/phone-number-already-exists). Contact phone stays on the
// Firestore staff profile (`users/{uid}.phone`) only.
const { mockDb, savedDocs, mockAuth } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: vi.fn(async () => ({
      exists: !!savedDocs[`${colName}/${docId}`],
      data: () => savedDocs[`${colName}/${docId}`] || {},
    })),
    set: vi.fn(async (data: any, options?: any) => {
      const p = `${colName}/${docId}`;
      savedDocs[p] =
        options?.merge && savedDocs[p] ? { ...savedDocs[p], ...data } : data;
    }),
    create: vi.fn(async (data: any) => {
      const p = `${colName}/${docId}`;
      savedDocs[p] = data;
    }),
  });
  const mockDb: any = {
    collection: (colName: string) => ({
      doc: (docId: string) => docRef(colName, docId),
      where: (field: string, op: string, value: any) => {
        const values = Array.isArray(value) ? value : [value];
        return {
          get: vi.fn(async () => {
            const prefix = `${colName}/`;
            const docs = Object.keys(savedDocs)
              .filter((path) => path.startsWith(prefix))
              .filter((path) => !path.slice(prefix.length).includes("/"))
              .filter((path) => {
                const data = savedDocs[path] || {};
                return op === "in" ? values.includes(data[field]) : data[field] === values[0];
              })
              .map((path) => {
                const id = path.slice(prefix.length);
                return { id, data: () => savedDocs[path] };
              });
            return { docs, empty: docs.length === 0, size: docs.length };
          }),
        };
      },
    }),
  };
  const mockAuth: any = {
    getUserByEmail: vi.fn(),
    createUser: vi.fn(),
    updateUser: vi.fn(),
    setCustomUserClaims: vi.fn(async () => undefined),
    revokeRefreshTokens: vi.fn(async () => undefined),
    generatePasswordResetLink: vi.fn(async (email: string) => `https://reset.example/${email}`),
  };
  return { mockDb, savedDocs, mockAuth };
});

vi.mock("firebase-admin", () => {
  const FieldValue = {
    serverTimestamp: () => "MOCK_TIMESTAMP",
    increment: (n: number) => n,
    arrayUnion: (item: any) => [item],
    delete: () => "MOCK_DELETE",
  };
  const firestoreFn: any = vi.fn(() => mockDb);
  firestoreFn.FieldValue = FieldValue;
  return {
    default: {
      firestore: firestoreFn,
      auth: vi.fn(() => mockAuth),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    auth: vi.fn(() => mockAuth),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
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

import { inviteStaffMember } from "../src/modules/auth/staffInvite";

const BRAND_CALLER: any = { uid: "brand_1", role: "brand_owner" };

describe("staffInvite: unverified phone never bound to Firebase Auth", () => {
  beforeEach(() => {
    for (const key of Object.keys(savedDocs)) delete savedDocs[key];
    vi.clearAllMocks();
  });

  it("createUser omits phoneNumber even with a valid E.164 phone, and keeps phone on the Firestore profile", async () => {
    mockAuth.getUserByEmail.mockRejectedValueOnce({ code: "auth/user-not-found" });
    // Simulate the real Firebase constraint: passing a phoneNumber already
    // owned by another (e.g. customer) Auth account throws.
    mockAuth.createUser.mockImplementationOnce(async (params: any) => {
      if (params.phoneNumber) {
        const err: any = new Error("phone number already exists");
        err.code = "auth/phone-number-already-exists";
        throw err;
      }
      return { uid: "uid_staff_no_phone_auth" };
    });

    const res = await inviteStaffMember(
      {
        name: "Phone Contact Staff",
        email: "contact.phone@burgonomics.in",
        phone: "+919876543210",
        role: "branch_staff",
        branchIds: ["branch_surat_01"],
      },
      BRAND_CALLER
    );

    expect(res).toMatchObject({ success: true, uid: "uid_staff_no_phone_auth", invited: true });
    expect(mockAuth.createUser).toHaveBeenCalledTimes(1);
    expect(mockAuth.createUser).toHaveBeenCalledWith({
      email: "contact.phone@burgonomics.in",
      displayName: "Phone Contact Staff",
    });
    expect(mockAuth.createUser.mock.calls[0][0]).not.toHaveProperty("phoneNumber");
    expect(mockAuth.updateUser).not.toHaveBeenCalled();
    expect(mockAuth.generatePasswordResetLink).toHaveBeenCalledWith("contact.phone@burgonomics.in");

    // Contact phone is still persisted on the staff profile document.
    expect(savedDocs["users/uid_staff_no_phone_auth"]).toMatchObject({
      email: "contact.phone@burgonomics.in",
      phone: "+919876543210",
      role: "branch_staff",
    });
  });

  it("omits phoneNumber and stores phone: null when no phone is supplied", async () => {
    mockAuth.getUserByEmail.mockRejectedValueOnce({ code: "auth/user-not-found" });
    mockAuth.createUser.mockResolvedValueOnce({ uid: "uid_staff_no_phone" });

    await inviteStaffMember(
      {
        name: "No Phone Staff",
        email: "nophone@burgonomics.in",
        role: "branch_staff",
        branchIds: ["branch_surat_01"],
      },
      BRAND_CALLER
    );

    expect(mockAuth.createUser.mock.calls[0][0]).toEqual({
      email: "nophone@burgonomics.in",
      displayName: "No Phone Staff",
    });
    expect(savedDocs["users/uid_staff_no_phone"].phone).toBeNull();
  });

  it("re-invite reusing an existing brand-issued account never binds phone via updateUser", async () => {
    mockAuth.getUserByEmail.mockResolvedValueOnce({
      uid: "uid_brand_reuse",
      emailVerified: false,
      providerData: [],
    });

    const res = await inviteStaffMember(
      {
        name: "Reused Staff",
        email: "reuse@burgonomics.in",
        phone: "+919812345678",
        role: "branch_staff",
        branchIds: ["branch_surat_01"],
      },
      BRAND_CALLER
    );

    expect(res.invited).toBe(false);
    expect(mockAuth.createUser).not.toHaveBeenCalled();
    expect(mockAuth.updateUser).not.toHaveBeenCalled();
    expect(savedDocs["users/uid_brand_reuse"].phone).toBe("+919812345678");
  });
});
