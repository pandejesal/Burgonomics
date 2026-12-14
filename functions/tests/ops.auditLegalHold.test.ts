import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Legal hold is the flag the audit archive honours, and nothing could write it
 * before this route existed. These tests pin:
 *  - the route is brand-only (branch roles can never reach it);
 *  - a hold extends the hot expiry, a release restores createdAt + 730d;
 *  - the hold/release is audited (who, when, case id) in the same transaction;
 *  - an existing archive copy is updated too.
 */

const { placeholderDb } = vi.hoisted(() => ({ placeholderDb: { collection: () => ({}) } }));
vi.mock("../src/core/firebase", () => ({
  db: placeholderDb,
  auth: {},
  messaging: {},
}));

import {
  AUDIT_LEGAL_HOLD_ACTION_RELEASE,
  AUDIT_LEGAL_HOLD_ACTION_SET,
  setAuditLegalHold,
} from "../src/modules/ops/auditLegalHold";
import {
  AUDIT_ARCHIVE_COLLECTION,
  AUDIT_AUDIT_LOG_COLLECTION,
  AUDIT_LEGAL_HOLD_EXTENSION_DAYS,
} from "../src/modules/ops/auditArchive";
import { ADMIN_AUDIT_LOG_RETENTION_DAYS } from "../src/modules/ops/retention";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 15, 5, 0, 0);

function applyMerge(target: any, patch: Record<string, any>): any {
  return { ...(target ?? {}), ...patch };
}

function createHoldDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
  let seq = 0;

  const ref = (name: string, id: string) => ({
    path: `${name}/${id}`,
    id,
    get: async () => ({ exists: store.has(`${name}/${id}`), data: () => store.get(`${name}/${id}`) }),
  });

  const db: any = {
    collection: (name: string) => ({
      doc: (id?: string) => ref(name, id ?? `auto_${++seq}`),
    }),
    runTransaction: async (fn: any) =>
      fn({
        get: async (target: any) => target.get(),
        set: (target: any, data: Record<string, any>, options?: { merge?: boolean }) => {
          store.set(
            target.path,
            options?.merge ? applyMerge(store.get(target.path), data) : { ...data }
          );
        },
      }),
  };
  return { db, store };
}

function seedHotRow(overrides: Record<string, any> = {}) {
  const createdAt = NOW - 100 * DAY;
  return {
    path: `${AUDIT_AUDIT_LOG_COLLECTION}/aud_1`,
    data: {
      action: "refund_processed",
      createdAt: new Date(createdAt),
      expiresAt: new Date(createdAt + ADMIN_AUDIT_LOG_RETENTION_DAYS * DAY),
      ...overrides,
    },
    createdAt,
  };
}

const CALLER = { uid: "brand_1", email: "brand@example.com" };

describe("audit legal hold service", () => {
  beforeEach(() => {
    // Nothing shared between cases: each builds its own store.
  });

  it("sets a hold, extends expiry, updates the archive and writes the audit row", async () => {
    const hot = seedHotRow();
    const { db, store } = createHoldDb({
      [hot.path]: hot.data,
      [`${AUDIT_ARCHIVE_COLLECTION}/aud_1`]: { archivedAt: new Date(NOW - DAY), action: "refund_processed" },
    });

    const result = await setAuditLegalHold(
      { auditLogId: "aud_1", hold: true, caseId: "CASE-42", reason: "tax dispute" },
      CALLER,
      { db, now: () => NOW }
    );

    expect(result).toMatchObject({
      auditLogId: "aud_1",
      legalHold: true,
      expiresAtMs: NOW + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY,
      archiveUpdated: true,
      auditAction: AUDIT_LEGAL_HOLD_ACTION_SET,
    });
    const hotRow = store.get(hot.path);
    expect(hotRow.legalHold).toBe(true);
    expect(hotRow.legalHoldCaseId).toBe("CASE-42");
    expect(hotRow.legalHoldSetBy).toBe("brand_1");
    expect(hotRow.expiresAt.getTime()).toBe(NOW + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY);
    expect(store.get(`${AUDIT_ARCHIVE_COLLECTION}/aud_1`).legalHold).toBe(true);

    const auditRows = [...store.entries()].filter(
      ([path, row]) => path.startsWith(`${AUDIT_AUDIT_LOG_COLLECTION}/`) && row?.action === AUDIT_LEGAL_HOLD_ACTION_SET
    );
    expect(auditRows).toHaveLength(1);
    const [auditPath, auditRow] = auditRows[0];
    expect(auditPath).not.toBe(hot.path);
    expect(auditRow).toMatchObject({
      actorUid: "brand_1",
      actorEmail: "brand@example.com",
      targetType: "admin_audit_log",
      targetId: "aud_1",
      metadata: { caseId: "CASE-42", reason: "tax dispute" },
    });
    expect(auditRow.createdAt).toBeInstanceOf(Date);
    expect(auditRow.expiresAt.getTime()).toBe(NOW + ADMIN_AUDIT_LOG_RETENTION_DAYS * DAY);
  });

  it("releases the hold and restores the normal createdAt + 730d expiry", async () => {
    const hot = seedHotRow({
      legalHold: true,
      legalHoldCaseId: "CASE-42",
      expiresAt: new Date(NOW + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY),
    });
    const { db, store } = createHoldDb({ [hot.path]: hot.data });

    const result = await setAuditLegalHold(
      { auditLogId: "aud_1", hold: false, caseId: "CASE-42" },
      CALLER,
      { db, now: () => NOW }
    );

    expect(result.legalHold).toBe(false);
    expect(result.auditAction).toBe(AUDIT_LEGAL_HOLD_ACTION_RELEASE);
    const hotRow = store.get(hot.path);
    expect(hotRow.legalHold).toBe(false);
    expect(hotRow.expiresAt.getTime()).toBe(
      hot.createdAt + ADMIN_AUDIT_LOG_RETENTION_DAYS * DAY
    );
    expect(
      [...store.entries()].some(([, row]) => row?.action === AUDIT_LEGAL_HOLD_ACTION_RELEASE)
    ).toBe(true);
  });

  it("refuses an unknown audit row and an unauthenticated caller", async () => {
    const { db } = createHoldDb({});
    await expect(
      setAuditLegalHold({ auditLogId: "missing", hold: true, caseId: "CASE-1" }, CALLER, { db, now: () => NOW })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      setAuditLegalHold({ auditLogId: "aud_1", hold: true, caseId: "CASE-1" }, null, { db, now: () => NOW })
    ).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe("audit legal hold route wiring", () => {
  const source = readFileSync(resolve(__dirname, "../src/index.ts"), "utf8").replace(/\r\n/g, "\n");

  it("is brand-only, validated, authenticated and never exposed to branch roles", () => {
    const anchor = 'app.post(\n  "/ops/auditLegalHold"';
    const start = source.indexOf(anchor);
    expect(start).toBeGreaterThan(-1);
    const block = source.slice(start, start + 700);
    expect(block).toContain("requireAuth");
    expect(block).toMatch(/requireRole\(\["brand_owner",\s*"developer"\]\)/);
    expect(block).toContain("validateBody(auditLegalHoldSchema)");
    expect(block).not.toContain("branch_owner");
    expect(block).not.toContain("branch_staff");
    expect(block).not.toContain("regional_manager");
  });

  it("validates the case id and the boolean hold flag", async () => {
    const { auditLegalHoldSchema } = await import("../src/core/validation");
    expect(
      auditLegalHoldSchema.safeParse({ auditLogId: "aud_1", hold: true, caseId: "CASE-1" }).success
    ).toBe(true);
    expect(
      auditLegalHoldSchema.safeParse({ auditLogId: "aud_1", hold: "yes", caseId: "CASE-1" }).success
    ).toBe(false);
    expect(
      auditLegalHoldSchema.safeParse({ auditLogId: "aud_1", hold: true, caseId: "x" }).success
    ).toBe(false);
    expect(
      auditLegalHoldSchema.safeParse({ auditLogId: "aud_1", hold: true, caseId: "CASE-1", extra: 1 })
        .success
    ).toBe(false);
  });
});
