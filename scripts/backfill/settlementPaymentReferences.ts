/**
 * ONE-OFF, REVIEWED, STAGING-FIRST backfill for the estate-wide settlement
 * payment-reference claims (W9-R5-F2).
 *
 * WHY. `markSettlementPaid` now writes
 * `settlement_payment_references/{referenceKey}` in the SAME transaction as the
 * payment row, which is what makes "one bank UTR = one payment" true across
 * branches and months. Payments recorded BEFORE that collection existed have
 * their ledger row but no claim, so the same UTR could still be re-entered
 * against another branch-month once. Two safety nets already cover them:
 *
 *   1. the per-branch-month ledger check (W8-R5-F2, unchanged);
 *   2. an EXACT replay of an old (reference, date) writes the missing claim
 *      inline (`markSettlementPaid`) — no admin action needed.
 *
 * This script is the proactive, offline version: it scans every
 * `settlement_payments` ledger, plans one claim per normalised reference, and
 * reports — never overwrites — anything ambiguous.
 *
 * WHAT IT REFUSES TO DO. A reference that appears in more than one branch-month
 * (or on more than one date, or with two different amounts) is a REAL double
 * credit that already happened. There is no safe owner to pick, so the script
 * reports it as a duplicate and writes NOTHING for that reference: choosing a
 * winner is an accounting decision, not a script's.
 *
 * USAGE (plan is the default and writes nothing):
 *   STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *     npx ts-node scripts/backfill/settlementPaymentReferences.ts
 *
 *   APPLY:
 *   STAGING_BACKFILL_CONFIRM=yes BACKFIRE_PROJECT=burgonomics-7faa8 \
 *     BACKFILL_MODE=apply BACKFILL_RECEIPT_PATH=./settlement-refs-receipt.json \
 *     npx ts-node scripts/backfill/settlementPaymentReferences.ts
 *
 *   PRODUCTION (separate opt-in):
 *   BACKFIRE_PROJECT=burgonomics-prod BACKFILL_PROD_CONFIRM=yes \
 *     BACKFILL_MODE=plan npx ts-node scripts/backfill/settlementPaymentReferences.ts
 *
 * Idempotent: an existing claim that names the SAME tuple is left untouched; an
 * existing claim that names a DIFFERENT tuple is reported as a conflict and is
 * never overwritten (by the script or by anyone else).
 */
import { getFirestore } from "firebase-admin/firestore";
import * as fs from "fs";

const STAGING_PROJECT = "burgonomics-7faa8";
const PRODUCTION_PROJECT = "burgonomics-prod";

export const LEDGER_COLLECTION = "settlement_payments";
export const CLAIM_COLLECTION = "settlement_payment_references";

/**
 * Local copy of the service's normaliser (the backfill must not import
 * Firestore-adjacent service code): case, inner spacing and padding do not make
 * a different payment.
 */
export function normaliseReference(value: unknown): string {
  return String(value ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
}

/** Local copy of `settlementReferenceClaimId` (same document id, same guard). */
export function claimDocId(referenceKey: string): string {
  const encoded = encodeURIComponent(referenceKey);
  return encoded === "." || encoded === ".." ? `ref${encoded}` : encoded;
}

export interface LedgerDocLike {
  id: string;
  branchId?: string;
  monthKey?: string;
  payments?: unknown;
}

export interface PlannedClaim {
  referenceKey: string;
  docId: string;
  branchId: string;
  monthKey: string;
  paidAtMs: number;
  settledNetPaise: number;
  recordedBy: string;
  /** Ledger docs that carry this payment row (normally exactly one). */
  sources: string[];
}

export interface ReferenceConflict {
  referenceKey: string;
  reason: string;
  owners: Array<{ ledgerId: string; branchId: string; monthKey: string; paidAtMs: number }>;
}

export interface ClaimPlan {
  /** Safe to write: every occurrence is the SAME payment. */
  claims: PlannedClaim[];
  /** Already double-credited in the data: report only, never overwrite. */
  duplicates: ReferenceConflict[];
  scannedLedgers: number;
  scannedPayments: number;
}

function toMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  const candidate = value as { toMillis?: () => number };
  if (candidate && typeof candidate.toMillis === "function") {
    const ms = Number(candidate.toMillis());
    return Number.isFinite(ms) ? Math.round(ms) : NaN;
  }
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : NaN;
}

interface Occurrence {
  ledgerId: string;
  branchId: string;
  monthKey: string;
  paidAtMs: number;
  settledNetPaise: number;
  recordedBy: string;
}

/**
 * Pure planner. No Firestore, no writes — this is the part a reviewer can read
 * and a test can pin.
 */
export function planSettlementReferenceClaims(ledgers: LedgerDocLike[]): ClaimPlan {
  const byReference = new Map<string, Occurrence[]>();
  let scannedPayments = 0;

  for (const ledger of ledgers) {
    const branchId = String(ledger.branchId || ledger.id.split("_")[0] || "").trim();
    const monthKey = String(ledger.monthKey || ledger.id.split("_")[1] || "").trim();
    if (!branchId || !monthKey) continue;
    const payments = Array.isArray(ledger.payments) ? ledger.payments : [];
    for (const raw of payments) {
      const payment = (raw || {}) as any;
      const referenceKey = normaliseReference(payment.reference);
      const paidAtMs = toMs(payment.paidAtMs);
      if (!referenceKey || !Number.isFinite(paidAtMs)) continue;
      scannedPayments += 1;
      const list = byReference.get(referenceKey) || [];
      list.push({
        ledgerId: ledger.id,
        branchId,
        monthKey,
        paidAtMs,
        settledNetPaise: Number(payment.settledNetPaise) || 0,
        recordedBy: String(payment.recordedBy || ""),
      });
      byReference.set(referenceKey, list);
    }
  }

  const claims: PlannedClaim[] = [];
  const duplicates: ReferenceConflict[] = [];

  for (const [referenceKey, occurrences] of byReference) {
    const branches = new Set(occurrences.map((o) => `${o.branchId}\u0000${o.monthKey}`));
    const dates = new Set(occurrences.map((o) => o.paidAtMs));
    const amounts = new Set(occurrences.map((o) => o.settledNetPaise));
    const owners = occurrences.map((o) => ({
      ledgerId: o.ledgerId,
      branchId: o.branchId,
      monthKey: o.monthKey,
      paidAtMs: o.paidAtMs,
    }));

    if (branches.size > 1 || dates.size > 1 || amounts.size > 1) {
      const reason =
        branches.size > 1
          ? "recorded against more than one branch-month"
          : dates.size > 1
            ? "recorded on more than one paid date"
            : "recorded with more than one amount";
      duplicates.push({ referenceKey, reason, owners });
      continue;
    }

    const first = occurrences[0];
    claims.push({
      referenceKey,
      docId: claimDocId(referenceKey),
      branchId: first.branchId,
      monthKey: first.monthKey,
      paidAtMs: first.paidAtMs,
      settledNetPaise: first.settledNetPaise,
      recordedBy: first.recordedBy,
      sources: Array.from(new Set(occurrences.map((o) => o.ledgerId))),
    });
  }

  claims.sort((a, b) => a.referenceKey.localeCompare(b.referenceKey));
  duplicates.sort((a, b) => a.referenceKey.localeCompare(b.referenceKey));
  return { claims, duplicates, scannedLedgers: ledgers.length, scannedPayments };
}

export interface BackfillReceiptEntry {
  referenceKey: string;
  docId: string;
  branchId: string;
  monthKey: string;
  paidAtMs: number;
}

export interface BackfillResult {
  mode: "plan" | "apply";
  scannedLedgers: number;
  scannedPayments: number;
  plannedClaims: number;
  written: number;
  alreadyClaimed: number;
  conflicts: ReferenceConflict[];
  duplicates: ReferenceConflict[];
  receipt: BackfillReceiptEntry[];
}

function sameClaim(existing: any, planned: PlannedClaim): boolean {
  return (
    String(existing?.branchId || "") === planned.branchId &&
    String(existing?.monthKey || "") === planned.monthKey &&
    Number(existing?.paidAtMs) === planned.paidAtMs
  );
}

/** Reads the ledgers page by page (keyset on the document id), then plans. */
export async function runBackfill(
  db: any,
  { apply = false, receiptPath }: { apply?: boolean; receiptPath?: string } = {}
): Promise<BackfillResult> {
  const ledgers: LedgerDocLike[] = [];
  let cursor: string | null = null;
  for (;;) {
    let query: any = db.collection(LEDGER_COLLECTION).orderBy("__name__").limit(500);
    if (cursor) query = query.startAfter(cursor);
    const snap = await query.get();
    const docs = snap?.docs || [];
    for (const doc of docs) {
      const data = doc.data?.() || {};
      ledgers.push({
        id: String(doc.id),
        branchId: data.branchId,
        monthKey: data.monthKey,
        payments: data.payments,
      });
    }
    if (docs.length < 500) break;
    cursor = String(docs[docs.length - 1].id);
  }

  const plan = planSettlementReferenceClaims(ledgers);
  const result: BackfillResult = {
    mode: apply ? "apply" : "plan",
    scannedLedgers: plan.scannedLedgers,
    scannedPayments: plan.scannedPayments,
    plannedClaims: plan.claims.length,
    written: 0,
    alreadyClaimed: 0,
    conflicts: [],
    duplicates: plan.duplicates,
    receipt: [],
  };

  for (const claim of plan.claims) {
    const ref = db.collection(CLAIM_COLLECTION).doc(claim.docId);
    const existingSnap = await ref.get();
    if (existingSnap?.exists) {
      if (sameClaim(existingSnap.data?.(), claim)) {
        result.alreadyClaimed += 1;
      } else {
        // Somebody (a live payment) already owns this reference in a different
        // branch-month. Never overwrite a claim: that would move the money.
        result.conflicts.push({
          referenceKey: claim.referenceKey,
          reason: "an existing claim names a different branch-month or date",
          owners: [
            {
              ledgerId: `${String(existingSnap.data?.()?.branchId || "")}_${String(
                existingSnap.data?.()?.monthKey || ""
              )}`,
              branchId: String(existingSnap.data?.()?.branchId || ""),
              monthKey: String(existingSnap.data?.()?.monthKey || ""),
              paidAtMs: Number(existingSnap.data?.()?.paidAtMs) || 0,
            },
          ],
        });
      }
      continue;
    }
    if (!apply) continue;
    await ref.set({
      referenceKey: claim.referenceKey,
      branchId: claim.branchId,
      monthKey: claim.monthKey,
      // The ledger row predates the claim and never stored the statement id;
      // the branch-month names the same money, and a replay fills the rest.
      statementId: "",
      paidAtMs: claim.paidAtMs,
      settledNetPaise: claim.settledNetPaise,
      recordedBy: claim.recordedBy,
      source: "backfill:settlementPaymentReferences",
      createdAt: new Date(),
    });
    result.written += 1;
    result.receipt.push({
      referenceKey: claim.referenceKey,
      docId: claim.docId,
      branchId: claim.branchId,
      monthKey: claim.monthKey,
      paidAtMs: claim.paidAtMs,
    });
  }

  if (receiptPath) fs.writeFileSync(receiptPath, JSON.stringify(result, null, 2));
  return result;
}

/** Staging needs the documented confirm pair; production needs its own opt-in. */
export function assertionForTarget(env: NodeJS.ProcessEnv = process.env): string {
  const project = String(env.BACKFIRE_PROJECT || "");
  if (project === STAGING_PROJECT) {
    if (env.STAGING_BACKFILL_CONFIRM !== "yes") {
      throw new Error(
        `Refusing: set STAGING_BACKFILL_CONFIRM=yes and BACKFIRE_PROJECT=${STAGING_PROJECT}`
      );
    }
    return "staging";
  }
  if (project === PRODUCTION_PROJECT) {
    if (env.BACKFILL_PROD_CONFIRM !== "yes") {
      throw new Error(
        `Refusing: production needs BACKFIRE_PROJECT=${PRODUCTION_PROJECT} and BACKFILL_PROD_CONFIRM=yes`
      );
    }
    return "production";
  }
  throw new Error(
    `Refusing: BACKFIRE_PROJECT must be ${STAGING_PROJECT} or ${PRODUCTION_PROJECT}, got ${JSON.stringify(project)}`
  );
}

async function cli(): Promise<void> {
  const target = assertionForTarget();
  const apply = String(process.env.BACKFILL_MODE || "").toLowerCase() === "apply";
  if (apply && target === "production" && process.env.BACKFILL_RECEIPT_PATH === undefined) {
    throw new Error("Refusing: APPLY needs BACKFILL_RECEIPT_PATH so every write is auditable");
  }
  const result = await runBackfill(getFirestore(), {
    apply,
    receiptPath: process.env.BACKFILL_RECEIPT_PATH,
  });
  console.log(
    JSON.stringify({
      target,
      mode: result.mode,
      scannedLedgers: result.scannedLedgers,
      scannedPayments: result.scannedPayments,
      plannedClaims: result.plannedClaims,
      written: result.written,
      alreadyClaimed: result.alreadyClaimed,
      conflicts: result.conflicts,
      // Duplicates are MONEY ALREADY DOUBLE-CREDITED: report them and require a
      // human decision (refund one side, or record the reason in the ledger).
      duplicates: result.duplicates,
    })
  );
}

// `require` is absent under ESM (and under a test runner): guard the CLI so the
// planner above stays importable.
if (typeof require !== "undefined" && require.main === module) {
  void cli().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
