/**
 * Per-branch Petpooja menu-sync lease (#10).
 *
 * Two syncs for the SAME outlet must never run concurrently: the hourly
 * scheduler sweep, a staff-triggered `/petpooja/syncMenu`, and a vendor menu
 * PUSH can all land at once, and interleaved ingests race on the same product
 * docs (stale snapshots, double delist passes, snapshots taken mid-merge).
 * This module is the ONE owner-fenced lease every `syncPetpoojaMenu` caller
 * goes through.
 *
 * Lease doc: `scheduler_locks/petpooja_menu_sync_{branchId}` (sanitised),
 * fields `{ owner, claimedAtMs, ttlMs, branchId, lockedAt }`. `claimedAtMs` is
 * a NUMERIC local-clock stamp (never a serverTimestamp sentinel — unreadable
 * on fast re-read, which caused instant false takeovers elsewhere). Liveness
 * reuses `isSchedulerLeaseLive` from core/schedulerLock so the TTL/skew rules
 * stay identical to every other lease in the codebase.
 *
 * Failure policy — FAIL CLOSED, both ways:
 *   - a LIVE lease held by someone else -> `MenuSyncBusyError`
 *     (code `MENU_SYNC_BUSY`, statusCode 409). Callers map it per entrypoint:
 *     manual route 409, vendor push 503 (retryable — vendor retry semantics
 *     are UNCONFIRMED, so we fail closed rather than queue/merge concurrent
 *     catalogues; the next hourly pull or vendor push recovers), scheduler
 *     tick skips/logs (the rejection is logged by the sweep's allSettled
 *     handling and here).
 *   - the lease STORE errors (transaction fails) -> `MenuSyncLeaseUnavailableError`
 *     (code `MENU_SYNC_LEASE_UNAVAILABLE`, statusCode 503). Running unguarded
 *     on a datastore fault would reopen exactly the race this lease closes.
 *
 * Test-double bypass (deliberate, narrow): a datastore without
 * `runTransaction`, or whose `runTransaction` resolves WITHOUT ever invoking
 * the callback, cannot fence anything — those are the unit-test shims
 * (the menu-sync suite's own guarded-write path detects the same shape).
 * Real Firestore/Admin always provides transactions, so production never
 * takes this path. A bypassed lease releases as a no-op.
 *
 * Release is owner-fenced in a `finally` at the call site: only the exact
 * owner token that acquired the lease may clear it, so a TTL takeover by a
 * later sync is never clobbered by a slow finisher.
 */

import { randomUUID } from "node:crypto";
import { db } from "../../core/firebase";
import { isSchedulerLeaseLive } from "../../core/schedulerLock";

/** Collection every scheduler/menu lease lives in (shared with core locks). */
export const MENU_SYNC_LEASE_COLLECTION = "scheduler_locks";

/**
 * How long a menu sync may hold its lease before a crashed run's claim is
 * take-over-able. A full 166-SKU ingest (fetch + chunked merges + delist
 * pass) is seconds-to-a-minute; 15 minutes is generous headroom over the
 * slowest healthy run and still far below the hourly scheduler cadence.
 */
export const MENU_SYNC_LEASE_TTL_MS = 15 * 60 * 1000;

export interface MenuSyncLease {
  branchId: string;
  /** Random owner token; "" only for a bypassed (test-double) lease. */
  owner: string;
  docId: string;
  /** True when the datastore cannot fence (test double) — acquire/release no-op. */
  bypassed: boolean;
}

/** Another sync (scheduler / manual / vendor push) holds this branch's lease. */
export class MenuSyncBusyError extends Error {
  readonly code = "MENU_SYNC_BUSY";
  readonly statusCode = 409;
  readonly menuSyncBusy = true as const;
  readonly branchId: string;
  constructor(branchId: string) {
    super(
      `Petpooja menu sync for branch ${branchId} is already in progress — refusing a concurrent sync (retry shortly)`
    );
    this.name = "MenuSyncBusyError";
    this.branchId = branchId;
  }
}

/** The lease store itself failed; failing closed rather than running unguarded. */
export class MenuSyncLeaseUnavailableError extends Error {
  readonly code = "MENU_SYNC_LEASE_UNAVAILABLE";
  readonly statusCode = 503;
  readonly menuSyncLeaseUnavailable = true as const;
  readonly branchId: string;
  constructor(branchId: string, cause?: unknown) {
    const detail =
      cause instanceof Error ? cause.message : cause !== undefined ? String(cause) : "";
    super(
      `Petpooja menu sync lease store unavailable for branch ${branchId} — refusing to sync unguarded (fail-closed)` +
        (detail ? `: ${detail}` : "")
    );
    this.name = "MenuSyncLeaseUnavailableError";
    this.branchId = branchId;
  }
}

/** Marker-based (works across module instances): the typed busy refusal. */
export function isMenuSyncBusyError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      ((err as { menuSyncBusy?: unknown }).menuSyncBusy === true ||
        (err as { code?: unknown }).code === "MENU_SYNC_BUSY")
  );
}

/** Marker-based: the lease store failed and the sync was refused fail-closed. */
export function isMenuSyncLeaseUnavailableError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      ((err as { menuSyncLeaseUnavailable?: unknown }).menuSyncLeaseUnavailable === true ||
        (err as { code?: unknown }).code === "MENU_SYNC_LEASE_UNAVAILABLE")
  );
}

/** Deterministic lease doc id for one branch (sanitised, bounded). */
export function menuSyncLeaseDocId(branchId: string): string {
  const safe = String(branchId).replace(/[^A-Za-z0-9_-]/g, "_") || "unnamed";
  return `petpooja_menu_sync_${safe}`.slice(0, 200);
}

/**
 * Acquires this branch's menu-sync lease, or throws a typed refusal:
 * `MenuSyncBusyError` when a live lease is held elsewhere, or
 * `MenuSyncLeaseUnavailableError` when the lease store faults. Check-and-claim
 * run in ONE transaction so two overlapping syncs cannot both observe "free".
 */
export async function acquireMenuSyncLease(
  branchId: string,
  ttlMs: number = MENU_SYNC_LEASE_TTL_MS
): Promise<MenuSyncLease> {
  const docId = menuSyncLeaseDocId(branchId);
  const runTransaction = (db as any)?.runTransaction;
  if (typeof runTransaction !== "function") {
    // Test-double datastore with no transactions at all: nothing can fence,
    // and production Firestore always provides runTransaction.
    return { branchId, owner: "", docId, bypassed: true };
  }
  const ref = db.collection(MENU_SYNC_LEASE_COLLECTION).doc(docId);
  const owner = randomUUID();
  const now = Date.now();
  let callbackRan = false;
  let acquired: boolean;
  try {
    acquired = await runTransaction.call(db, async (tx: any) => {
      callbackRan = true;
      const snap = await tx.get(ref);
      const data = (snap?.exists ? snap.data() : undefined) as any;
      if (isSchedulerLeaseLive(data?.claimedAtMs, now, ttlMs)) {
        return false;
      }
      // Absent or stale (crashed run) — claim atomically in the same
      // transaction that proved staleness.
      tx.set(
        ref,
        {
          owner,
          claimedAtMs: now,
          ttlMs,
          branchId,
          lockedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return true;
    });
  } catch (err: any) {
    if (isMenuSyncBusyError(err)) throw err;
    throw new MenuSyncLeaseUnavailableError(branchId, err);
  }
  if (!callbackRan) {
    // A shim whose runTransaction resolves without running the callback
    // cannot observe or claim anything — same detection the menu sync's
    // guarded-write path uses. Bypass rather than pretend to be fenced.
    return { branchId, owner: "", docId, bypassed: true };
  }
  if (!acquired) {
    throw new MenuSyncBusyError(branchId);
  }
  return { branchId, owner, docId, bypassed: false };
}

/**
 * Owner-fenced release: deletes (or clears) the lease ONLY when it is still
 * ours. Best-effort — a failed release leaves the lease to TTL expiry and
 * must never mask the sync's own result or error, so callers `await` this in
 * a `finally` without a catch.
 */
export async function releaseMenuSyncLease(lease: MenuSyncLease | null | undefined): Promise<void> {
  if (!lease || lease.bypassed || !lease.owner) return;
  const ref = db.collection(MENU_SYNC_LEASE_COLLECTION).doc(lease.docId);
  try {
    const runTransaction = (db as any)?.runTransaction;
    if (typeof runTransaction === "function") {
      await runTransaction.call(db, async (tx: any) => {
        const snap = await tx.get(ref);
        const data = (snap?.exists ? snap.data() : undefined) as any;
        if (!data || data.owner !== lease.owner) return;
        if (typeof tx.delete === "function") {
          tx.delete(ref);
        } else if (typeof (ref as any).delete === "function") {
          await (ref as any).delete();
        } else if (typeof tx.set === "function") {
          // Minimal transaction surface (some test doubles): clear liveness
          // fields instead of deleting; claimedAtMs 0 is never "live".
          tx.set(
            ref,
            { owner: null, claimedAtMs: 0, ttlMs: MENU_SYNC_LEASE_TTL_MS, branchId: lease.branchId },
            { merge: true }
          );
        }
      });
    }
  } catch (err: any) {
    console.warn(
      `[Petpooja Menu Sync] lease release failed for branch ${lease.branchId}; lease expires by TTL:`,
      err?.message || err
    );
  }
}
