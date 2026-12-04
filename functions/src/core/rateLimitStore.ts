import { createHash } from "node:crypto";
import { db } from "./firebase";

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
 * FAILURE POLICY (fail-open, deliberately): if the Firestore transaction
 * rejects (unavailable, permission, timeout), the caller MUST NOT refuse the
 * customer on a datastore blip. The gate falls back to the in-memory decision
 * (admit, because the in-memory limiter already admitted to reach the global
 * gate), logs the Firestore code at error level, and writes ONE error snapshot
 * (deduplicated per lane per window, so a sustained outage pages once per
 * window instead of once per request). A persistent misconfiguration therefore
 * still surfaces in `dev_error_snapshots` with a stable id while traffic keeps
 * flowing. Note the per-order OTP lockout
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

export interface RateLimitStoreDb {
  collection(name: string): {
    doc(id: string): RateLimitDocumentRef;
  };
  runTransaction<T>(fn: (tx: RateLimitTransaction) => Promise<T>): Promise<T>;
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

/**
 * Consumes one unit of the shared budget for `key`. Exactly one transaction
 * per call: one read, plus one write on every ALLOWED consumption; a denied
 * call reads only (no write, so a flood at the cap costs reads, not writes).
 * A new or expired window resets `count` to 1 starting now.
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

  return store.runTransaction(async (tx) => {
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
  });
}
