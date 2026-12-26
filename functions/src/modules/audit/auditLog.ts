import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { FieldValue } from "firebase-admin/firestore";
import { ADMIN_AUDIT_LOG_RETENTION_DAYS } from "../ops/retention";

export interface AuditLogInput {
  actorUid?: string | null;
  actorEmail?: string | null;
  /** Machine-readable event, e.g. "refund_processed", "role_assigned". */
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: Record<string, unknown> | null;
  /**
   * Explicit opt-in: this action is sensitive (money, RBAC, payout/bank,
   * PII erasure) so a failed write MUST raise a developer alert. When
   * omitted, sensitivity is inferred from the action name below.
   */
  sensitive?: boolean;
}

/**
 * Actions whose loss would leave a money/RBAC/PII mutation with no audit
 * trail. Matched on the lower-cased action so future variants
 * (`refund_reversed`, `role_...`, `*_bank_details_*`) fail closed too.
 */
const SENSITIVE_ACTION_PATTERN =
  /refund|role|permission|bank|payout|settlement|coin|return_completed|staff_invited|suspend|anonym|deletion|broadcast|admin_sends|walkin_created|phone_change/;

/**
 * The canonical `expiresAt` stamp for every `admin_audit_logs` row:
 * `now + ADMIN_AUDIT_LOG_RETENTION_DAYS` (730 days). EVERY writer of the
 * collection must stamp its rows through this helper so the documented
 * retention bound is not selectively violated by a writer that forgets
 * the field (the TTL policy can only expire rows that carry it).
 */
export function adminAuditLogExpiresAt(nowMs: number = Date.now()): Date {
  const base = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(base + ADMIN_AUDIT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

export function isSensitiveAuditAction(input: AuditLogInput): boolean {
  if (input?.sensitive === true) return true;
  const action = typeof input?.action === "string" ? input.action.toLowerCase() : "";
  return SENSITIVE_ACTION_PATTERN.test(action);
}

function errorCodeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === "number" || typeof code === "string" ? String(code) : "unknown";
}

/**
 * A failed SENSITIVE audit write raises a developer alert — a durable
 * `dev_error_snapshots` row plus Slack/Discord dispatch via
 * `captureErrorSnapshot` (severity `p0_critical`) — instead of dying as a
 * lone `console.warn` nobody sees. `requireAlertDelivery` makes an
 * unconfigured/undelivered alert lane throw; that is caught here and
 * logged at error level with the code only (never the raw message, which
 * may carry payload/PII). The never-throws contract below is preserved:
 * audit failure must not fail a money/RBAC mutation already applied, but
 * it is now loud, durable and alerted rather than silent.
 * Context carries operational refs only — never actorEmail or metadata.
 */
async function alertSensitiveAuditFailure(input: AuditLogInput, code: string): Promise<void> {
  const safeAction = (typeof input?.action === "string" && input.action) || "invalid";
  const snapshotId = `audit_write_failed_${`${safeAction}_${input?.targetId ?? ""}`
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 80)}`;
  try {
    await captureErrorSnapshot(
      {
        source: "system",
        severity: "p0_critical",
        message: `Sensitive admin audit write failed (action ${safeAction}) — mutation is unaudited`,
        context: {
          action: safeAction,
          targetType: input?.targetType ?? null,
          targetId: input?.targetId ?? null,
          errorCode: code,
        },
      },
      { snapshotId, requireAlertDelivery: true }
    );
  } catch (err: any) {
    console.error(
      `[Audit] SENSITIVE audit write failed and alert delivery unproven (code ${code}):`,
      err?.code || err?.message || err
    );
  }
}

/**
 * Readiness-7: server audit writer for admin_audit_logs. The partner dev
 * page showed sample entries as the security log while NOTHING wrote the
 * collection (Loop 54 labeled it honestly). Critical mutations now record
 * real rows here. Best-effort by design: returns false (never throws) so a
 * logging failure can never fail money, RBAC, or invite flows — EXCEPT
 * that sensitive-action failures now raise a p0 developer alert (above).
 * Rules keep the collection server-write / brand-owner-read.
 *
 * Retention bound: every row carries `expiresAt` =
 * createdAt + `ADMIN_AUDIT_LOG_RETENTION_DAYS` (see ops/retention.ts).
 * The retention worker deliberately never hard-deletes this collection.
 * `modules/ops/auditArchive.ts` copies rows inside the 30-day expiry window to
 * `admin_audit_logs_archive` before any TTL can remove them, deletes the hot
 * row only after a successful copy, and extends `expiresAt` for a row marked
 * `legalHold: true`.
 */
export async function writeAuditLog(input: AuditLogInput): Promise<boolean> {
  const sensitive = isSensitiveAuditAction(input);
  const fail = async (err: unknown): Promise<false> => {
    const code = errorCodeOf(err);
    if (sensitive) {
      await alertSensitiveAuditFailure(input, code);
    } else {
      console.error("[Audit] write failed:", code);
    }
    return false;
  };

  try {
    if (!input || typeof input.action !== "string" || !input.action) {
      return sensitive ? fail(new Error("audit action missing")) : false;
    }
    if (!db || typeof db.collection !== "function") {
      return fail(new Error("firestore unavailable"));
    }
    const colRef: any = db.collection("admin_audit_logs");
    if (typeof colRef?.add !== "function") {
      return fail(new Error("firestore unavailable"));
    }
    await colRef.add({
      actorUid: input.actorUid ?? null,
      actorEmail: input.actorEmail ?? null,
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      metadata: input.metadata ?? null,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: adminAuditLogExpiresAt(),
    });
    return true;
  } catch (err: any) {
    return fail(err);
  }
}
