import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * Support-ticket photo evidence — URL binding.
 *
 * FOUND BY AUDIT: `createTicketSchema.attachments` was
 * `z.array(z.string().url().max(500))`, so ANY URL could be stored on a ticket.
 * The partner console renders those URLs with a HOST-only allowlist
 * (burgonomics-partner/src/components/tickets/TicketEvidence.tsx), which made
 * every staff screen an open oracle: a customer could point the ticket at a
 * slow or huge object in their OWN Firebase project — a permitted host — and
 * have staff fetch it. Two independent holes:
 *
 *   1. Scheme. `z.string().url()` accepts `javascript:`, `data:` and `ftp:` —
 *      `new URL("javascript:alert(1)")` parses fine (verified against zod
 *      4.6.7). The old schema never restricted the scheme at all.
 *   2. Destination. Nothing tied the URL to OUR bucket or to the CALLER'S own
 *      upload folder, so any project's storage and any other customer's
 *      evidence folder were acceptable targets.
 *
 * The suite proves the fixed rule end-to-end:
 *   schema (https only, <= 3) -> route middleware (400) -> writer (400, no write).
 */

const { mockDb, savedDocs } = vi.hoisted(() => {
  const savedDocs: Record<string, any> = {};
  const docRef = (col: string, id: string) => {
    const path = `${col}/${id}`;
    return {
      id,
      path,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(savedDocs, path),
        data: () => savedDocs[path],
      }),
      set: async (data: any, options?: any) => {
        savedDocs[path] =
          options?.merge && savedDocs[path] ? { ...savedDocs[path], ...data } : data;
      },
      update: async (data: any) => {
        savedDocs[path] = { ...(savedDocs[path] || {}), ...data };
      },
    };
  };
  const query = (col: string) => {
    const filters: Array<[string, string, any]> = [];
    const q: any = {
      where: (field: string, op: string, value: any) => {
        filters.push([field, op, value]);
        return q;
      },
      orderBy: () => q,
      limit: () => q,
      startAfter: () => q,
      get: async () => ({
        docs: Object.keys(savedDocs)
          .filter(
            (p) =>
              p.startsWith(`${col}/`) &&
              !p.slice(col.length + 1).includes("/") &&
              filters.every(([f, op, v]) => (op === "==" ? savedDocs[p]?.[f] === v : false))
          )
          .map((p) => ({ id: p.slice(col.length + 1), data: () => savedDocs[p] })),
      }),
    };
    return q;
  };
  const mockDb: any = {
    collection: (col: string) => ({
      doc: (id: string) => docRef(col, id),
      where: (f: string, op: string, v: any) => query(col).where(f, op, v),
    }),
  };
  return { mockDb, savedDocs };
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
      auth: vi.fn(() => ({})),
      messaging: vi.fn(() => ({})),
      initializeApp: vi.fn(),
      apps: [{ name: "mock" }],
    },
    firestore: firestoreFn,
    FieldValue,
    auth: vi.fn(() => ({})),
    messaging: vi.fn(() => ({})),
    initializeApp: vi.fn(),
    apps: [{ name: "mock" }],
  };
});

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

import { createTicketSchema } from "../src/core/validation";
import {
  parseEvidenceUrl,
  unboundEvidenceUrlIndices,
  requireCallerBoundEvidence,
  resolveEvidenceBuckets,
  evidenceUserPrefix,
  resetEvidenceBucketCache,
} from "../src/modules/tickets/evidenceUrls";
import { createTicket } from "../src/modules/tickets/tickets.service";

/** A demo bucket id — the rule must work for any project, so no prod literal. */
const BUCKET = "demo-burgonomics-storage-rules.firebasestorage.app";
const UID = "uid_customer_1";
const OTHER_UID = "uid_customer_2";

function downloadUrl(objectPath: string, bucket = BUCKET): string {
  const encoded = encodeURIComponent(objectPath);
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media&token=deadbeef`;
}

const OWN_URL = downloadUrl(`${evidenceUserPrefix(UID)}tkt_1/1700000000000_photo.jpg`);
const FOREIGN_PROJECT_URL = downloadUrl(
  `${evidenceUserPrefix(UID)}tkt_1/1700000000000_photo.jpg`,
  "someone-elses-project.firebasestorage.app"
);
const OTHER_CUSTOMER_URL = downloadUrl(
  `${evidenceUserPrefix(OTHER_UID)}tkt_1/1700000000000_photo.jpg`
);

const BASE_TICKET = {
  customerName: "Test Customer",
  branchId: "branch_ev_1",
  category: "food_quality" as const,
  subject: "Cold fries on arrival",
  description: "The fries were cold when the rider arrived.",
};

beforeEach(() => {
  for (const key of Object.keys(savedDocs)) delete savedDocs[key];
  // The bucket is resolved from config/env at RUNTIME; pin one for the suite so
  // the tests never depend on the developer's GCLOUD_PROJECT.
  process.env.FIREBASE_STORAGE_BUCKET = BUCKET;
  resetEvidenceBucketCache();
});

afterEach(() => {
  delete process.env.FIREBASE_STORAGE_BUCKET;
  resetEvidenceBucketCache();
});

describe("createTicketSchema — the scheme is actually restricted", () => {
  const body = (attachments: unknown) => ({ ...BASE_TICKET, attachments });

  it("rejects javascript: — z.string().url() accepted it before this change", () => {
    const parsed = createTicketSchema.safeParse(body(["javascript:alert(1)"]));
    expect(parsed.success).toBe(false);
  });

  it("rejects data:, http: and ftp:", () => {
    for (const url of ["data:text/html,<svg onload=alert(1)>", "http://x.example/a.png", "ftp://x.example/a.png"]) {
      expect(createTicketSchema.safeParse(body([url])).success, url).toBe(false);
    }
  });

  it("accepts an https URL (the host/bucket/uid binding is a later layer)", () => {
    expect(createTicketSchema.safeParse(body([OWN_URL])).success).toBe(true);
  });

  it("caps evidence at 3 URLs, the number the customer app can actually upload", () => {
    const three = [OWN_URL, OWN_URL, OWN_URL];
    expect(createTicketSchema.safeParse(body(three)).success).toBe(true);
    expect(createTicketSchema.safeParse(body([...three, OWN_URL])).success).toBe(false);
  });
});

describe("parseEvidenceUrl — host, bucket and scheme", () => {
  it("decodes the percent-encoded object path of a Firebase download URL", () => {
    expect(parseEvidenceUrl(OWN_URL, [BUCKET])).toEqual({
      bucket: BUCKET,
      objectPath: `${evidenceUserPrefix(UID)}tkt_1/1700000000000_photo.jpg`,
    });
  });

  it("accepts the GCS media endpoint for our bucket", () => {
    const url = `https://storage.googleapis.com/${BUCKET}/${evidenceUserPrefix(UID)}tkt_1/photo.jpg`;
    expect(parseEvidenceUrl(url, [BUCKET])?.objectPath).toBe(
      `${evidenceUserPrefix(UID)}tkt_1/photo.jpg`
    );
  });

  it("refuses another project's bucket, any other host and any non-https scheme", () => {
    expect(parseEvidenceUrl(FOREIGN_PROJECT_URL, [BUCKET])).toBeNull();
    expect(parseEvidenceUrl("https://evil.example/a.png", [BUCKET])).toBeNull();
    expect(parseEvidenceUrl(`https://storage.googleapis.com/other-project/x.jpg`, [BUCKET])).toBeNull();
    expect(parseEvidenceUrl("javascript:alert(1)", [BUCKET])).toBeNull();
    expect(parseEvidenceUrl("data:image/png;base64,AAAA", [BUCKET])).toBeNull();
    expect(parseEvidenceUrl(`http://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/x`, [BUCKET])).toBeNull();
  });

  it("fails closed when no bucket is resolvable", () => {
    // An empty bucket list means "we cannot prove this is ours" -> refuse.
    expect(parseEvidenceUrl(OWN_URL, [])).toBeNull();
    expect(unboundEvidenceUrlIndices([OWN_URL], UID, [])).toEqual([0]);
  });

  it("refuses an encoded traversal that would leave the caller's folder", () => {
    const traversal = downloadUrl(`support-evidence/${UID}/../${OTHER_UID}/tkt/x.jpg`);
    expect(unboundEvidenceUrlIndices([traversal], UID)).toEqual([0]);
  });

  it("refuses a path shallower than the upload contract's depth", () => {
    // support-evidence/{uid}/{ticketRef}/{file} is the only shape storage.rules
    // lets a client write; anything shallower cannot be our own object.
    const shallow = downloadUrl(`support-evidence/${UID}/photo.jpg`);
    expect(unboundEvidenceUrlIndices([shallow], UID)).toEqual([0]);
  });
});

describe("unboundEvidenceUrlIndices — the caller's own folder or nothing", () => {
  it("accepts the caller's own path", () => {
    expect(unboundEvidenceUrlIndices([OWN_URL], UID)).toEqual([]);
  });

  it("refuses another uid's path in our own bucket", () => {
    expect(unboundEvidenceUrlIndices([OTHER_CUSTOMER_URL], UID)).toEqual([0]);
  });

  it("refuses a uid whose value is not one safe path segment", () => {
    // A uid of "../other" must never be usable as a prefix.
    expect(unboundEvidenceUrlIndices([OWN_URL], `../${UID}`)).toEqual([0]);
    expect(unboundEvidenceUrlIndices([OWN_URL], "")).toEqual([0]);
  });

  it("reports every offending index, and only those", () => {
    expect(unboundEvidenceUrlIndices([OWN_URL, FOREIGN_PROJECT_URL, OTHER_CUSTOMER_URL], UID)).toEqual([
      1, 2,
    ]);
  });

  it("treats an absent/empty attachment list as nothing to check", () => {
    expect(unboundEvidenceUrlIndices(undefined, UID)).toEqual([]);
    expect(unboundEvidenceUrlIndices([], UID)).toEqual([]);
  });

  it("resolves the bucket from env at runtime (no hardcoded project)", () => {
    expect(resolveEvidenceBuckets()).toEqual([BUCKET]);
    // A foreign-project URL is judged against the SAME runtime bucket list.
    expect(parseEvidenceUrl(FOREIGN_PROJECT_URL)).toBeNull();
  });
});

describe("requireCallerBoundEvidence — HTTP 400 before any write", () => {
  function run(attachments: unknown, uid = UID) {
    const req: any = { body: { attachments }, user: { uid } };
    const res: any = {
      statusCode: 0,
      body: undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    };
    const next = vi.fn();
    requireCallerBoundEvidence(req, res, next);
    return { res, next };
  }

  it("answers 400 for a foreign-project URL and never calls next()", () => {
    const { res, next } = run([FOREIGN_PROJECT_URL]);
    expect(res.statusCode).toBe(400);
    expect(res.body.details[0]).toContain("attachments.0");
    // The URL is a bearer credential: it must not be echoed back.
    expect(JSON.stringify(res.body)).not.toContain("token=");
    expect(next).not.toHaveBeenCalled();
  });

  it("answers 400 for another uid's path", () => {
    const { res, next } = run([OTHER_CUSTOMER_URL]);
    expect(res.statusCode).toBe(400);
    expect(next).not.toHaveBeenCalled();
  });

  it("lets the caller's own path through", () => {
    const { res, next } = run([OWN_URL]);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(0);
  });
});

describe("createTicket — the writer refuses regardless of the route", () => {
  it("refuses a foreign-project URL with a 400 and writes NOTHING", async () => {
    await expect(
      createTicket({ ...BASE_TICKET, customerId: UID, attachments: [FOREIGN_PROJECT_URL] })
    ).rejects.toMatchObject({ code: "TICKET_INVALID_INPUT", statusCode: 400 });
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("support_tickets/"))).toEqual([]);
  });

  it("refuses javascript: with a 400", async () => {
    await expect(
      createTicket({ ...BASE_TICKET, customerId: UID, attachments: ["javascript:alert(1)"] })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("support_tickets/"))).toEqual([]);
  });

  it("refuses another uid's path with a 400", async () => {
    await expect(
      createTicket({ ...BASE_TICKET, customerId: UID, attachments: [OTHER_CUSTOMER_URL] })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(Object.keys(savedDocs).filter((p) => p.startsWith("support_tickets/"))).toEqual([]);
  });

  it("creates the ticket for the caller's own path and stores it verbatim", async () => {
    const created: any = await createTicket({
      ...BASE_TICKET,
      customerId: UID,
      attachments: [OWN_URL],
    });
    expect(created.id).toMatch(/^tkt_/);
    const stored = savedDocs[`support_tickets/${created.id}`];
    expect(stored.attachments).toEqual([OWN_URL]);
    expect(stored.customerId).toBe(UID);
  });
});
