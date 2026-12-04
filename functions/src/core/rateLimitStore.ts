import { createHash } from "node:crypto";
import { db } from "./firebase";
import { classifyFirestoreError } from "./utils/firestoreErrors";

/**
 * Global (cross-instance) fixed-window budget for the strict rate-limit lanes.
 *
 * TRADE-OFF (availability vs a strict global cap), read before changing:
 *
 * The Express in-memory limiter shards its counters per instance and the API
 * runs with `maxInstances: 20`, so the 20/15-min budgets on the expensive /
 * guessable routes were really "20 per instance" — an OTP-guessing flood
 * spread across instances got up to 20x the documented budget. The four lanes
 * gated here (`/orders/verifyDeliveryOtp`, `/coupons/quote`, `/porter/quote`,
 * `/dispatch/quote`) therefore consume a SECOND budget from a single shared
 * document in `rate_limits/{docId}`, updated in ONE Firestore transaction, so
 * the cap holds no matter how many instances serve the traffic.
 *
 * The general 100/15-min limiter stays per-instance BY DESIGN: it fires on
 * every request (a datastore round trip there would tax all traffic and become
 * the availability bottleneck), and it is documented as a burst damper, not a
 * quota. Only the four strict lanes pay the extra read+write here.
 *
 * FIXED-WINDOW EDGE: this store uses a simple fixed window starting at the
 * first request after expiry, so two bursts straddling a window boundary can
 * momentarily allow up to 2x the nominal cap across the boundary. That is
 * acceptable here because the per-order OTP lockout
 * (`deliveryOtpAttempts`/`deliveryOtpLockedUntil`) is the authoritative guard
 * on OTP verification, and the quote routes are read-only pricing lookups.
 *
 * CONTENTION HANDLING: Firestore's SDK default `maxAttempts` is 5, so wrapping
 * a default transaction in 3 outer retries would allow up to 3 × 5 = 15 inner
 * transaction invocations on a hot document. To bound retry amplification while
 * still self-healing under contention, `consumeGlobalRateLimit` passes an
 * explicit inner cap `{ maxAttempts: 2 }` (`GLOBAL_RATE_LIMIT_TX_MAX_ATTEMPTS`)
 * to `runTransaction` and wraps it in a bounded outer retry
 * (`GLOBAL_RATE_LIMIT_MAX_ATTEMPTS = 3`), yielding **`3 × 2 = 6` total
 * transaction invocations** in the worst case with a small jittered backoff
 * (10–40 ms) between outer attempts.
 *
 * WORST-CASE ADDED LATENCY (honest bound): on a sustained hot-key collision, a
 * request pays at most 6 Firestore round-trips plus up to 3 inner SDK
 * contention backoffs (one per `maxAttempts: 2` call) plus 2 × (10–40 ms) =
 * 20–80 ms outer jitter (~2–4 s worst case before failing open, instead of
 * 15× RTT + multi-second exponential backoff). It retries ONLY on ABORTED
 * (code 10 / `"aborted"`); permanent Firestore errors (3/7/9/16) and all other
 * errors throw immediately in 1 invocation without retrying.
 *
 * FAILURE POLICY (fail-open, deliberately): if the Firestore transaction
 * rejects after exhausting retries (or with a non-ABORTED error such as
 * unavailable, permission, timeout), the caller MUST NOT refuse the
 * customer on a datastore blip. The gate falls back to the in-memory decision
 * (admit, because the in-memory limiter already admitted to reach the global
 * gate), claims the alert window durably via a transaction on
 * `ops_alert_state/rate-limit-<lane>` storing `lastAlertWindowStartMs`, and
 * only the instance that wins the claim calls `captureErrorSnapshot` (so up to
 * 20 instances send at most ONE developer alert per lane per window). Every
 * failure still logs: at `error` level for the winner of the window claim, and
 * at `warn` level for subsequent failures in the same window. If the durable
 * claim itself fails, the gate falls back to the per-instance in-memory window
 * (`globalRateLimitLastAlertAt`), logs the claim failure once per window, and
 * still fails open without throwing. Note the per-order OTP lockout
 * (`deliveryOtpAttempts`/`deliveryOtpLockedUntil`) is untouched and remains
 * the authoritative guard — this budget is only the coarse cross-instance
 * damper in front of it.
 *
 * PRIVACY: the document id is the SHA-256 hex of the caller key, truncated to
 * 32 chars. A raw IP, uid, order id or path is NEVER persisted as (or inside)
 * a document id — Firestore ids are visible in logs, backups and the console.
 * The key itself is only ever hashed, never stored.
 *
 * LIFECYCLE: each document carries `expiresAt` (window end). Configure a TTL
 * policy on it so spent windows delete themselves instead of accumulating:
 * `gcloud firestore fields ttls update expiresAt --collection-group=rate_limits
 * --enable-ttl`. See Runbook §10.
 */

export const GLOBAL_RATE_LIMIT_COLLECTION = "rate_limits";

/** Fixed window shared with the in-memory lane budgets (15 minutes). */
export const GLOBAL_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

/** Inner Firestore `runTransaction` retry cap (bounded below SDK default 5). */
export const GLOBAL_RATE_LIMIT_TX_MAX_ATTEMPTS = 2;

/** Bounded outer attempts around `{ maxAttempts: 2 }` transactions (3 × 2 = 6 max). */
export const GLOBAL_RATE_LIMIT_MAX_ATTEMPTS = 3;
const GLOBAL_RATE_LIMIT_RETRY_MIN_MS = 10;
const GLOBAL_RATE_LIMIT_RETRY_MAX_MS = 40;

export interface GlobalRateLimitInput {
  /** Opaque caller key, e.g. `otp:<address>` or `quote:<path>:<identity>`. Never stored raw. */
  key: string;
  /** Max consumptions per window. */
  limit: number;
  /** Window length in ms. */
  windowMs: number;
  /** Override for tests. Defaults to Date.now(). */
  now?: number;
}

export interface GlobalRateLimitResult {
  allowed: boolean;
  /** Consumptions left in the current window (0 when denied). */
  remaining: number;
  /** Ms until the window resets (0 when allowed). */
  retryAfterMs: number;
}

export interface GlobalRateLimitState {
  count: number;
  windowStartMs: number;
  expiresAt: Date;
}

/** Document id for a caller key: SHA-256 hex, first 32 chars. Never the raw key. */
export function rateLimitDocId(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex").slice(0, 32);
}

/** Minimal structural surface consumed from Firestore (real or fake). */
export interface RateLimitDocumentRef {
  get(): Promise<{ exists: boolean; data(): unknown }>;
  set(data: Record<string, unknown>): Promise<void>;
}

export interface RateLimitTransaction {
  get(ref: RateLimitDocumentRef): Promise<{ exists: boolean; data(): unknown }>;
  set(ref: RateLimitDocumentRef, data: Record<string, unknown>): Promise<void>;
}

export interface RateLimitTransactionOptions {
  maxAttempts?: number;
}

export interface RateLimitStoreDb {
  collection(name: string): {
    doc(id: string): RateLimitDocumentRef;
  };
  runTransaction<T>(
    fn: (tx: RateLimitTransaction) => Promise<T>,
    options?: RateLimitTransactionOptions
  ): Promise<T>;
}

export interface ConsumeGlobalRateLimitDeps {
  db?: RateLimitStoreDb;
}

function isLiveStore(value: unknown): value is RateLimitStoreDb {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.collection === "function" &&
    typeof candidate.runTransaction === "function"
  );
}

function storedState(value: unknown): GlobalRateLimitState | null {
  if (value === null || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.count !== "number" ||
    !Number.isFinite(record.count) ||
    typeof record.windowStartMs !== "number" ||
    !Number.isFinite(record.windowStartMs)
  ) {
    return null;
  }
  const expiresRaw = record.expiresAt as { toDate?: () => Date } | Date | null | undefined;
  const expiresAt =
    expiresRaw instanceof Date
      ? expiresRaw
      : typeof expiresRaw?.toDate === "function"
        ? expiresRaw.toDate()
        : null;
  if (!(expiresAt instanceof Date) || Number.isNaN(expiresAt.getTime())) return null;
  return {
    count: Math.floor(record.count),
    windowStartMs: Math.floor(record.windowStartMs),
    expiresAt,
  };
}

function isAbortedError(err: unknown): boolean {
  const classified = classifyFirestoreError(err);
  if (classified.permanent) return false;
  if (classified.code === 10) return true;
  return typeof classified.code === "string" && classified.code.trim().toLowerCase() === "aborted";
}

function jitteredRetryDelayMs(): number {
  const span = GLOBAL_RATE_LIMIT_RETRY_MAX_MS - GLOBAL_RATE_LIMIT_RETRY_MIN_MS + 1;
  return GLOBAL_RATE_LIMIT_RETRY_MIN_MS + Math.floor(Math.random() * span);
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Consumes one unit of the shared budget for `key`. Each attempt runs one
 * Firestore transaction capped at `GLOBAL_RATE_LIMIT_TX_MAX_ATTEMPTS` (2): one
 * read, plus one write on every ALLOWED consumption; a denied call reads only
 * (no write, so a flood at the cap costs reads, not writes). A new or expired
 * window resets `count` to 1 starting now.
 *
 * Outer retry: up to `GLOBAL_RATE_LIMIT_MAX_ATTEMPTS` (3) outer attempts on
 * ABORTED contention only (code 10 / `"aborted"`), with 10–40 ms jittered
 * delay between outer attempts (3 × 2 = 6 total transaction invocations max).
 */
export async function consumeGlobalRateLimit(
  input: GlobalRateLimitInput,
  deps?: ConsumeGlobalRateLimitDeps
): Promise<GlobalRateLimitResult> {
  const { key, limit, windowMs } = input;
  if (typeof key !== "string" || !key) {
    throw new Error("[RateLimitStore] key must be a non-empty string");
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new Error("[RateLimitStore] limit must be a positive number");
  }
  if (!Number.isFinite(windowMs) || windowMs <= 0) {
    throw new Error("[RateLimitStore] windowMs must be a positive number");
  }
  const now =
    typeof input.now === "number" && Number.isFinite(input.now) ? Math.floor(input.now) : Date.now();
  const store = deps?.db ?? (db as unknown as RateLimitStoreDb);
  if (!isLiveStore(store)) {
    throw new Error("[RateLimitStore] Firestore client is unavailable");
  }
  const docId = rateLimitDocId(key);

  const runOnce = () =>
    store.runTransaction(
      async (tx) => {
        const ref = store.collection(GLOBAL_RATE_LIMIT_COLLECTION).doc(docId);
        const snap = await tx.get(ref);
        const current = snap.exists ? storedState(snap.data()) : null;
        const windowLive =
          current !== null && now < current.windowStartMs + windowMs && current.count > 0;

        if (!windowLive) {
          await tx.set(ref, {
            count: 1,
            windowStartMs: now,
            expiresAt: new Date(now + windowMs),
          });
          return { allowed: true, remaining: limit - 1, retryAfterMs: 0 };
        }

        if (current.count < limit) {
          const next = current.count + 1;
          await tx.set(ref, {
            count: next,
            windowStartMs: current.windowStartMs,
            expiresAt: new Date(current.windowStartMs + windowMs),
          });
          return { allowed: true, remaining: limit - next, retryAfterMs: 0 };
        }

        return {
          allowed: false,
          remaining: 0,
          retryAfterMs: current.windowStartMs + windowMs - now,
        };
      },
      { maxAttempts: GLOBAL_RATE_LIMIT_TX_MAX_ATTEMPTS }
    );

  let lastErr: unknown;
  for (let attempt = 1; attempt <= GLOBAL_RATE_LIMIT_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await runOnce();
    } catch (err) {
      lastErr = err;
      if (!isAbortedError(err) || attempt >= GLOBAL_RATE_LIMIT_MAX_ATTEMPTS) {
        throw err;
      }
      await waitMs(jitteredRetryDelayMs());
    }
  }
  throw lastErr;
}
