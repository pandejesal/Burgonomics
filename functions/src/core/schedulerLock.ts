import { randomUUID } from "node:crypto";
import { db } from "./firebase";
import { captureErrorSnapshot } from "./errors";
import { classifyFirestoreError } from "./utils/firestoreErrors";

export interface SchedulerLockResult<T> {
  ran: boolean;
  result?: T;
  /** True when the tick ran unguarded because the lock faulted permanently. */
  degraded?: boolean;
}

export type SchedulerLockErrorKind = "transient" | "permanent" | "unknown";

const TRANSIENT_SCHEDULER_LOCK_CODES: ReadonlySet<string> = new Set([
  "unavailable",
  "aborted",
  "deadline-exceeded",
  // Quota/rate-limit and cancelled RPCs are retryable on the next tick, like
  // unavailable: classifying them unknown/permanent fired a high-severity
  // degraded snapshot on every tick during a quota burst.
  "resource-exhausted",
  "cancelled",
]);

const PERMANENT_SCHEDULER_LOCK_CODES: ReadonlySet<string> = new Set([
  "permission-denied",
  "invalid-argument",
  "failed-precondition",
  "unauthenticated",
]);

const NUMERIC_SCHEDULER_LOCK_CODES: ReadonlyMap<number, string> = new Map([
  [1, "cancelled"],
  [3, "invalid-argument"],
  [4, "deadline-exceeded"],
  [7, "permission-denied"],
  [8, "resource-exhausted"],
  [9, "failed-precondition"],
  [10, "aborted"],
  [14, "unavailable"],
  [16, "unauthenticated"],
]);

/**
 * A lease is live only for a finite, positive stamp within the TTL window.
 * Small future skew (another instance's clock slightly ahead) stays live, but
 * a stamp more than a TTL in the future is corrupt/skewed-beyond-repair and
 * must not suppress ticks unboundedly — TTL expiry plus per-doc leases remain
 * the backstop. Non-finite stamps are stale in BOTH modes (the strict path
 * previously accepted Infinity and blocked forever).
 */
export function isSchedulerLeaseLive(claimedAtMs: unknown, nowMs: number, ttlMs: number): boolean {
  if (typeof claimedAtMs !== "number" || !Number.isFinite(claimedAtMs) || claimedAtMs <= 0) return false;
  if (claimedAtMs - nowMs > ttlMs) return false;
  return nowMs - claimedAtMs < ttlMs;
}

/**
 * Classifies a Firestore lock fault. Transient codes (unavailable / aborted /
 * deadline-exceeded / resource-exhausted / cancelled) are safe to fail open
 * silently. Permanent codes
 * (permission-denied / invalid-argument, plus failed-precondition /
 * unauthenticated) mean the lock will never work until an operator fixes
 * rules/credentials, so the tick still runs but is flagged degraded and
 * snapshotted. Unclassified errors get the permanent visibility treatment —
 * better a deduped alert than another silent unguarded run.
 */
export function classifySchedulerLockError(err: unknown): {
  kind: SchedulerLockErrorKind;
  code: string | null;
} {
  const classified = classifyFirestoreError(err);
  let code: string | null = null;
  if (typeof classified.code === "number") {
    code = NUMERIC_SCHEDULER_LOCK_CODES.get(classified.code) ?? String(classified.code);
  } else if (typeof classified.code === "string" && classified.code.trim()) {
    const normalized = classified.code.trim().toLowerCase().replace(/_/g, "-");
    code = normalized === "deadline" ? "deadline-exceeded" : normalized;
  }
  if (!code || (!TRANSIENT_SCHEDULER_LOCK_CODES.has(code) && !PERMANENT_SCHEDULER_LOCK_CODES.has(code))) {
    const rawMessage =
      typeof err === "string"
        ? err
        : err instanceof Error
          ? err.message
          : String((err as { message?: unknown } | null)?.message ?? "");
    const message = rawMessage.toLowerCase().replace(/_/g, "-");
    for (const token of [...PERMANENT_SCHEDULER_LOCK_CODES, ...TRANSIENT_SCHEDULER_LOCK_CODES, "deadline"]) {
      if (message.includes(token)) {
        code = token === "deadline" ? "deadline-exceeded" : token;
        break;
      }
    }
  }
  if (code && PERMANENT_SCHEDULER_LOCK_CODES.has(code)) return { kind: "permanent", code };
  if (code && TRANSIENT_SCHEDULER_LOCK_CODES.has(code)) return { kind: "transient", code };
  return { kind: "unknown", code };
}

/** Stable per-lock snapshot id: retries overwrite one row and dedupe alerts. */
export function schedulerLockFaultSnapshotId(name: string, code: string): string {
  const safeName = name.replace(/[^A-Za-z0-9_-]/g, "_") || "unnamed";
  return `scheduler-lock-permanent-${safeName}-${code}`.slice(0, 200);
}

async function reportPermanentSchedulerLockFault(
  name: string,
  code: string | null,
  err: unknown
): Promise<void> {
  const faultCode = code ?? "unknown";
  const snapshotId = schedulerLockFaultSnapshotId(name, faultCode);
  const message = `[Scheduler Lock] permanent lock fault for ${name} (${faultCode}, snapshot ${snapshotId}); tick running unguarded (degraded)`;
  console.error(message, err);
  await captureErrorSnapshot(
    {
      source: "system",
      severity: "high",
      message,
      errorStack: err instanceof Error ? err.stack : undefined,
      context: { schedulerLock: name, lockErrorCode: faultCode, degraded: true },
    },
    { snapshotId }
  ).catch(captureErr =>
    console.warn(`[Scheduler Lock] fault snapshot capture failed for ${name} (${snapshotId})`, captureErr)
  );
}

/**
 * Whole-run scheduler overlap guard. Cloud Scheduler fires on wall-clock
 * cadence with no mutual exclusion — a slow tick overlapping the next one
 * used to double-process the same queue (double KOT pushes, double transfer
 * POSTs, double reminders) before per-doc leases existed, and per-doc
 * leases still don't stop two full scans from racing.
 *
 * Lease doc `scheduler_locks/{name}` with a NUMERIC local-clock timestamp
 * (never a serverTimestamp sentinel — unreadable on fast re-read, causes
 * instant false takeover). A live lease skips the tick ({ran:false});
 * a stale lease (>ttlMs, crashed run) is taken over. The lease is released
 * owner-fenced in a finally once the run finishes (like strict mode), so a
 * TTL longer than the cadence (e.g. a 12-minute TTL on a 5-minute schedule)
 * does not suppress otherwise-idle ticks until expiry. TTL expiry remains
 * the crash backstop: if the process is killed before the finally runs,
 * the stale lease is taken over after ttlMs.
 *
 * Check and claim run in ONE transaction: the old read-then-write pair let two
 * overlapping ticks both read an unclaimed lease before either wrote, so both
 * ran. The lock fails OPEN if it cannot be read or written — a stuck lock must
 * never silently kill reminders/syncs forever; per-doc leases still protect the
 * money paths inside the run. Fail-open is classified: transient codes
 * (unavailable/aborted/deadline-exceeded) run silently, while permanent codes
 * (permission-denied/invalid-argument/…) still run the tick but return
 * `degraded: true` and capture a stable-id error snapshot — overlapping ticks
 * are then visible instead of silent.
 */
export async function withSchedulerLock<T>(
  name: string,
  ttlMs: number,
  fn: () => Promise<T>,
  mode?: "strict-operation"
): Promise<SchedulerLockResult<T>> {
  const ref = db.collection("scheduler_locks").doc(name);
  // Money-adjacent operations must never run without the lease. Release only
  // our own lease so manual and scheduled retries can start after a failure.
  if (mode === "strict-operation") {
    const owner = randomUUID();
    const now = Date.now();
    const acquired = await db.runTransaction(async tx => {
      const lease = (await tx.get(ref)).data();
      if (isSchedulerLeaseLive(lease?.claimedAtMs, now, ttlMs)) return false;
      tx.set(ref, { owner, claimedAtMs: now });
      return true;
    });
    if (!acquired) return { ran: false };
    try {
      return { ran: true, result: await fn() };
    } finally {
      await db.runTransaction(async tx => {
        if ((await tx.get(ref)).data()?.owner === owner) tx.delete(ref);
      }).catch(err => console.warn(`[Scheduler Lock] release failed for ${name}; lease expires`, err));
    }
  }
  // CAS acquire (stress sweep 2026-10-24, M1): the old read-then-set let two
  // Cloud Run instances both observe an absent lock inside the same instant
  // and both run the tick. The freshness check and the lease write now
  // commit ATOMICALLY: the loser observes the winner's stamp and skips.
  // NUMERIC local-clock stamps stay (serverTimestamp sentinels are unreadable
  // on fast re-read and cause instant false takeovers). The lease carries an
  // owner token so the finally-release is fenced to our own claim; TTL expiry
  // remains the backstop if the finally never runs (crash/kill).
  const owner = randomUUID();
  const nowMs = Date.now();
  let acquired = false;
  let claimedLease = false;
  let degraded = false;
  try {
    if (db && typeof (db as any).runTransaction === "function") {
      await (db as any).runTransaction(async (tx: any) => {
        const snap = await tx.get(ref);
        const data = (snap.exists ? snap.data() : undefined) as any;
        if (isSchedulerLeaseLive(data?.claimedAtMs, nowMs, ttlMs)) {
          acquired = false;
          return;
        }
        // Absent or stale (crashed run) — claim atomically inside the same
        // transaction that proved staleness.
        tx.set(
          ref,
          { owner, claimedAtMs: nowMs, lockedAt: new Date().toISOString() },
          { merge: true }
        );
        acquired = true;
        claimedLease = true;
      });
    } else {
      // Datastore shim without transactions: best effort, same semantics.
      const snap = await ref.get();
      const data = (snap.exists ? snap.data() : undefined) as any;
      if (!isSchedulerLeaseLive(data?.claimedAtMs, nowMs, ttlMs)) {
        await ref.set(
          { owner, claimedAtMs: nowMs, lockedAt: new Date().toISOString() },
          { merge: true }
        );
        acquired = true;
        claimedLease = true;
      }
    }
  } catch (err) {
    // Lease/transaction unavailable — fail OPEN for schedulers (same policy
    // as before: a stuck lock must never silently kill reminders/syncs
    // forever); per-doc leases remain the backstop for the money paths.
    // Transient faults fail open quietly; permanent (and unclassified)
    // faults still don't block the job, but the run is marked degraded and
    // snapshotted so unguarded overlap is never silent.
    acquired = true;
    const fault = classifySchedulerLockError(err);
    if (fault.kind === "transient") {
      console.warn(`[Scheduler Lock] transient lock fault for ${name} (${fault.code}); failing open`, err);
    } else {
      degraded = true;
      await reportPermanentSchedulerLockFault(name, fault.code, err);
    }
  }
  if (!acquired) {
    return { ran: false };
  }

  try {
    const result = await fn();
    return degraded ? { ran: true, result, degraded: true } : { ran: true, result };
  } finally {
    if (claimedLease) {
      // Owner-fenced release (like strict mode): delete only if the lease is
      // still ours — a TTL takeover while we ran must not be clobbered.
      // Best-effort: a failed release leaves the lease to TTL expiry and
      // must never mask the run's result or error.
      try {
        if (db && typeof (db as any).runTransaction === "function") {
          await (db as any).runTransaction(async (tx: any) => {
            const snap = await tx.get(ref);
            const data = (snap?.exists ? snap.data() : undefined) as any;
            if (data?.owner === owner && typeof tx.delete === "function") {
              tx.delete(ref);
            }
          });
        } else if (typeof (ref as any).delete === "function") {
          const snap = await ref.get();
          const data = (snap.exists ? snap.data() : undefined) as any;
          if (data?.owner === owner) await (ref as any).delete();
        }
      } catch (err) {
        console.warn(`[Scheduler Lock] release failed for ${name}; lease expires`, err);
      }
    }
  }
}
