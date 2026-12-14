/**
 * Legal hold for `admin_audit_logs` (set/release), the audited server path.
 *
 * The archive worker has always honoured `legalHold: true`, but nothing could
 * ever WRITE it: the flag was unwritable and a held row existed only if someone
 * edited Firestore by hand. This service is the only writer:
 *
 *   - brand-only at the route (`brand_owner` / `developer`); branch roles never
 *     reach it, and the caller uid is required here as defence in depth;
 *   - the hot row and its archive copy (when one exists) are updated in ONE
 *     transaction together with a new `admin_audit_logs` row recording who,
 *     when and the case id;
 *   - on hold the hot `expiresAt` moves 8 years out (same bound the archive
 *     worker re-applies on observation); on release it is recomputed from
 *     `createdAt + 730d` so the normal TTL applies again. A legacy row with no
 *     readable `createdAt` keeps its current expiry and is left to the archive
 *     worker instead of guessing a date.
 */
import { auditLegalHoldSchema } from "../../core/validation";
import { adminAuditLogExpiresAt } from "../audit/auditLog";
import {
  AUDIT_ARCHIVE_COLLECTION,
  AUDIT_AUDIT_LOG_COLLECTION,
  AUDIT_LEGAL_HOLD_EXTENSION_DAYS,
} from "./auditArchive";

const DAY_MS = 24 * 60 * 60 * 1000;

export const AUDIT_LEGAL_HOLD_ACTION_SET = "audit_legal_hold_set";
export const AUDIT_LEGAL_HOLD_ACTION_RELEASE = "audit_legal_hold_released";

export interface AuditLegalHoldCaller {
  uid?: string | null;
  email?: string | null;
}

export interface AuditLegalHoldResult {
  auditLogId: string;
  legalHold: boolean;
  /** Hot-row expiry after the change (null when it was deliberately untouched). */
  expiresAtMs: number | null;
  /** Whether an existing durable archive copy was updated too. */
  archiveUpdated: boolean;
  auditAction: string;
}

export interface AuditLegalHoldOptions {
  db?: unknown;
  now?: () => number;
}

type HoldError = Error & { code: string; statusCode: number };

function holdError(code: string, message: string, statusCode: number): HoldError {
  const err = new Error(message) as HoldError;
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function millisOf(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toMillis?: unknown }).toMillis === "function"
  ) {
    try {
      const ms = (value as { toMillis: () => unknown }).toMillis();
      return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }
  return null;
}

interface HoldDocSnapshot {
  exists?: boolean;
  data?(): Record<string, unknown> | undefined;
}

interface HoldDocRef {
  get?(): Promise<HoldDocSnapshot>;
}

interface HoldTransaction {
  get(ref: unknown): Promise<HoldDocSnapshot>;
  set(ref: unknown, data: Record<string, unknown>, options?: { merge?: boolean }): void;
}

interface HoldCollection {
  doc(id?: string): HoldDocRef;
}

interface HoldDb {
  collection(name: string): HoldCollection;
  runTransaction<T>(fn: (tx: HoldTransaction) => Promise<T>): Promise<T>;
}

export async function setAuditLegalHold(
  rawInput: unknown,
  caller?: AuditLegalHoldCaller | null,
  options: AuditLegalHoldOptions = {}
): Promise<AuditLegalHoldResult> {
  const input = auditLegalHoldSchema.parse(rawInput);
  const uid = typeof caller?.uid === "string" ? caller.uid : "";
  if (!uid) throw holdError("UNAUTHORIZED", "Authentication required", 401);

  const now = options.now ?? Date.now;
  const nowMs = now();
  const firestore = (options.db ?? (await import("../../core/firebase")).db) as unknown as HoldDb;

  return await firestore.runTransaction(async (tx) => {
    const hotRef = firestore.collection(AUDIT_AUDIT_LOG_COLLECTION).doc(input.auditLogId);
    const hotSnap = await tx.get(hotRef);
    if (!hotSnap || hotSnap.exists === false) {
      throw holdError("AUDIT_LOG_NOT_FOUND", "Audit log not found", 404);
    }
    const data = hotSnap.data?.() ?? {};
    const createdAtMs = millisOf(data.createdAt);
    const nextExpiresAt = input.hold
      ? new Date(nowMs + AUDIT_LEGAL_HOLD_EXTENSION_DAYS * DAY_MS)
      : createdAtMs !== null
        ? adminAuditLogExpiresAt(createdAtMs)
        : null;

    tx.set(
      hotRef,
      input.hold
        ? {
            legalHold: true,
            legalHoldCaseId: input.caseId,
            legalHoldReason: input.reason ?? null,
            legalHoldSetAt: new Date(nowMs),
            legalHoldSetBy: uid,
            expiresAt: nextExpiresAt,
          }
        : {
            legalHold: false,
            legalHoldReleasedAt: new Date(nowMs),
            legalHoldReleasedBy: uid,
            ...(nextExpiresAt ? { expiresAt: nextExpiresAt } : {}),
          },
      { merge: true }
    );

    // Keep the durable copy consistent when it already exists. The archive is
    // never created here: its content is the archive worker's contract.
    const archiveRef = firestore.collection(AUDIT_ARCHIVE_COLLECTION).doc(input.auditLogId);
    const archiveSnap = await tx.get(archiveRef);
    const archiveUpdated = !!archiveSnap && archiveSnap.exists !== false;
    if (archiveUpdated) {
      tx.set(
        archiveRef,
        input.hold
          ? { legalHold: true, legalHoldCaseId: input.caseId, legalHoldSetAt: new Date(nowMs) }
          : { legalHold: false, legalHoldReleasedAt: new Date(nowMs) },
        { merge: true }
      );
    }

    const action = input.hold ? AUDIT_LEGAL_HOLD_ACTION_SET : AUDIT_LEGAL_HOLD_ACTION_RELEASE;
    const auditRef = firestore.collection(AUDIT_AUDIT_LOG_COLLECTION).doc();
    tx.set(auditRef, {
      actorUid: uid,
      actorEmail: caller?.email ?? null,
      action,
      targetType: "admin_audit_log",
      targetId: input.auditLogId,
      metadata: {
        caseId: input.caseId,
        reason: input.reason ?? null,
        expiresAtMs: nextExpiresAt ? nextExpiresAt.getTime() : null,
      },
      createdAt: new Date(nowMs),
      expiresAt: adminAuditLogExpiresAt(nowMs),
    });

    return {
      auditLogId: input.auditLogId,
      legalHold: input.hold,
      expiresAtMs: nextExpiresAt ? nextExpiresAt.getTime() : null,
      archiveUpdated,
      auditAction: action,
    };
  });
}
