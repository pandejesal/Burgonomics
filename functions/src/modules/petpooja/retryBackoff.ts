/**
 * Petpooja KOT retry backoff — the single source of truth for WHEN a failed
 * paid order may reach the POS again, and for HOW MANY attempts it gets before
 * ops is told to enter the KOT by hand.
 *
 * The 5-minute worker used to retry EVERY `pending_retry` order on EVERY tick
 * (no next-eligible time existed at all) and dead-lettered at a bare `3`, so a
 * 30-minute Petpooja outage burned the whole budget in ~20 minutes and dropped
 * paid orders that never reached the kitchen.
 *
 * Both WRITERS (`orderPush` when a push fails, the scheduler when it has to
 * release a claim) and both READERS (the worker's due filter and its
 * dead-letter filter) import these constants, so the schedule and the attempt
 * limit can no longer drift apart — the old code hard-coded `3` twice.
 *
 * The persisted field is `petpoojaNextRetryAtMs` (epoch ms, on the order doc).
 * It is written in the same merge as `petpoojaStatus: "pending_retry"` and is
 * only read while an order is in the retry lane. `null`/absent means "no
 * schedule" — due immediately — which is also how every pre-backoff (legacy)
 * row is treated, so deploying this never strands an existing backlog.
 */

/**
 * Delay AFTER each successive failure, indexed by the attempt number that just
 * failed (1-based): 5m, 10m, 20m, 40m.
 */
export const PETPOOJA_RETRY_BACKOFF_MS: readonly number[] = [
  5 * 60 * 1000, // attempt 1 failed → wait 5 min
  10 * 60 * 1000, // attempt 2 failed → wait 10 min
  20 * 60 * 1000, // attempt 3 failed → wait 20 min
  40 * 60 * 1000, // attempt 4 failed → wait 40 min
];

/**
 * Highest `petpoojaRetryCount` that is still retryable; anything above it is
 * dead-lettered (`failed` + `kotSyncFailed`, branch alerted to enter the KOT
 * manually). ONE constant for both workers' filters — the old code repeated a
 * bare `3` in two places.
 *
 * Attempt times with this limit: the initial push fails at T, then automatic
 * retries at T+5m, T+15m, T+35m and T+75m (delays of 5/10/20/40 minutes). The
 * next tick after the 4th retry fails dead-letters the order, so a paid order
 * survives a POS outage for roughly 1 hour 15 minutes to 1 hour 20 minutes
 * before ops is paged. The old flat 5-minute schedule dead-lettered the same
 * order after ~20 minutes.
 */
export const PETPOOJA_MAX_RETRY_ATTEMPTS = PETPOOJA_RETRY_BACKOFF_MS.length;

/**
 * Delay owed after `retryCount` failures. Counts beyond the schedule (an
 * operator or a later code change bumped them) reuse the last step instead of
 * producing `undefined`, and 0/NaN read as the first step.
 */
export function petpoojaRetryDelayMs(retryCount: number): number {
  const attempt = Math.max(1, Math.trunc(Number(retryCount) || 1));
  const index = Math.min(attempt, PETPOOJA_RETRY_BACKOFF_MS.length) - 1;
  return PETPOOJA_RETRY_BACKOFF_MS[index];
}

/** Wall-clock time the next attempt becomes eligible, for the given failures. */
export function petpoojaRetryScheduledAtMs(
  retryCount: number,
  now: number = Date.now()
): number {
  return now + petpoojaRetryDelayMs(retryCount);
}

/**
 * Upper bound on how far a lease timestamp may sit in the FUTURE and still be
 * honoured (clamped to "just claimed now"). A slightly-ahead clock between
 * scheduler instances must not make a fresh lease look instantly stale, but a
 * far-future poisoned value must not block the lane forever either: past this
 * cap the reading is treated as unreadable (see `leaseAgeMs`).
 */
export const LEASE_FUTURE_SKEW_CAP_MS = 2 * 60 * 1000;

/**
 * Shared lease-timestamp parser for the scheduler lanes. Handles every shape
 * Firestore/Admin and JSON fixtures actually produce: epoch-ms numbers,
 * `Timestamp` objects (`toMillis()`), plain `{seconds, nanoseconds?}` objects
 * (e.g. a deserialized snapshot), `{_seconds, _nanoseconds}`, `Date`s and
 * parseable strings. Returns 0 for absent/unreadable values — callers decide
 * what unreadable means for their lane (the push-claim classifier treats a
 * PRESENT-but-unreadable send claim as unresolved; a scheduler claim reading
 * 0 is simply not a live lease).
 */
export function leaseTimestampMs(value: any): number {
  if (typeof value === "number" && Number.isFinite(value)) return value > 0 ? value : 0;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : 0;
  }
  if (value && typeof value === "object") {
    if (typeof value.toMillis === "function") {
      const ms = Number(value.toMillis());
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    }
    const seconds =
      typeof value.seconds === "number"
        ? value.seconds
        : typeof value._seconds === "number"
          ? value._seconds
          : NaN;
    if (Number.isFinite(seconds)) {
      const nanos =
        typeof value.nanoseconds === "number"
          ? value.nanoseconds
          : typeof value._nanoseconds === "number"
            ? value._nanoseconds
            : 0;
      const ms = seconds * 1000 + (Number.isFinite(nanos) ? nanos / 1_000_000 : 0);
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    }
    return 0;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/**
 * Age of a lease in ms with the future-skew cap applied. Unreadable and
 * far-future readings return +Infinity (never fresh); a reading within the
 * skew cap returns 0 (claimed "now").
 */
export function leaseAgeMs(value: any, nowMs: number): number {
  const claimedAt = leaseTimestampMs(value);
  if (claimedAt <= 0) return Number.POSITIVE_INFINITY;
  if (claimedAt > nowMs) {
    return claimedAt - nowMs <= LEASE_FUTURE_SKEW_CAP_MS ? 0 : Number.POSITIVE_INFINITY;
  }
  return nowMs - claimedAt;
}

/** True when a present lease is still inside its TTL at `nowMs`. */
export function isLeaseFresh(value: any, nowMs: number, ttlMs: number): boolean {
  return leaseAgeMs(value, nowMs) < ttlMs;
}

/**
 * What a previously persisted SEND claim (`petpoojaPushClaimedAt`) proves,
 * using the shared lease parser above. orderPush's `classifyPushClaim` now
 * delegates here too, so every lane shares one answer for the shapes Firestore
 * actually returns: plain `{seconds, nanoseconds}` objects (deserialized snapshots)
 * read as their real instant instead of "unresolved", and a far-future
 * poisoned reading past the skew cap reads as unreadable instead of a live
 * lease. Semantics match orderPush exactly:
 *   - `none`       — `petpoojaPushClaimedAt` is null/absent: never sent;
 *   - `busy`       — a live, interpretable lease: a sender owns it;
 *   - `unresolved` — present but expired/unreadable: the prior outcome is
 *                    unknown, so the row must be parked, never re-sent.
 * Presence is tested with `!= null` on purpose: `0` and garbage strings are
 * "a claim marker exists with no interpretable outcome", not "never claimed".
 */
export type PetpoojaPushClaimDecision = "none" | "busy" | "unresolved";

export function classifyPetpoojaPushClaim(
  data: any,
  nowMs: number,
  ttlMs: number
): PetpoojaPushClaimDecision {
  const raw = data?.petpoojaPushClaimedAt;
  if (raw === null || raw === undefined) return "none";
  if (leaseTimestampMs(raw) <= 0) return "unresolved";
  return leaseAgeMs(raw, nowMs) < ttlMs ? "busy" : "unresolved";
}

/**
 * Numeric-first read of `petpoojaNextRetryAtMs` (the same trap the claim leases
 * already guard: a `serverTimestamp` sentinel has no toMillis and must not read
 * as 0 — 0 here means "legacy, due now", the opposite of a scheduled wait).
 */
export function petpoojaNextRetryAtMsOf(order: any): number {
  return leaseTimestampMs(order?.petpoojaNextRetryAtMs);
}

/** True when this order may be attempted now (legacy rows never wait). */
export function isPetpoojaRetryDue(order: any, now: number = Date.now()): boolean {
  const scheduledAt = petpoojaNextRetryAtMsOf(order);
  return scheduledAt <= 0 || scheduledAt <= now;
}
