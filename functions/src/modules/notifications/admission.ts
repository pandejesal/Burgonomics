import * as admin from "firebase-admin";
import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";

/**
 * A2 #1 (preprod audit cycle 11) — exactly-once admission notices.
 *
 * A Firestore trigger is at-least-once, and `handleOrderStatusChanged` is also
 * called directly by tests and by retry paths, so "send it and hope" double-
 * chimes on any redelivery. A receipt document is CLAIMED before the send and
 * RELEASED when the send fails:
 *
 *   - claim wins            -> exactly one send;
 *   - crash after the claim -> one claimed receipt, no duplicate (the failed-send
 *                             snapshot is the operator path, exactly like the
 *                             existing KOT-failure alerts);
 *   - send throws           -> the receipt is deleted, so a retry still delivers.
 *
 * `order_notification_receipts` is unmatched in firestore.rules, i.e. it is
 * default-deny for every client — the Admin SDK writes it, nobody else can.
 */
const ADMISSION_RECEIPTS = "order_notification_receipts";

/**
 * A receipt is a LEASE, not a tombstone: a process that dies between the claim
 * and the send leaves a claimed-but-unsent receipt, and the sweep may retry it
 * once the lease expires (see `sweepStaleAdmissionReceipts`).
 */
export const ADMISSION_LEASE_MS = 10 * 60 * 1000;

/** How many lease-expiry retries a single receipt gets before it is parked. */
export const ADMISSION_MAX_RETRIES = 3;

/** Exported so the sweeper, the tests and the rules lane name one collection. */
export { ADMISSION_RECEIPTS };

export type AdmissionNoticeKind = "kitchen_kot" | "customer_confirmed";

/** Order identities that must never receive a customer account notice. */
const NON_CUSTOMER_IDENTITIES =
  /^(?:cust_walkin|walk[_-]?in|guest(?:[_-].*)?|anonymous|system|server)$/i;

/**
 * True only for a real customer account. The walk-in counter sentinel is not a
 * user document; pushing "Order Confirmed!" to `users/cust_walkin` wrote an
 * inbox row nobody owns.
 */
export function isNotifiableCustomer(customerId: unknown): customerId is string {
  if (typeof customerId !== "string") return false;
  const value = customerId.trim();
  if (!value || value !== customerId) return false;
  return !NON_CUSTOMER_IDENTITIES.test(value);
}

function receiptId(orderId: string, kind: AdmissionNoticeKind): string {
  return `${orderId}__${kind}`;
}

/**
 * In-process fallback for the KITCHEN path only: when the receipt store is
 * unreachable the kitchen must still be chimed, but two concurrent announcements
 * on the SAME instance must not produce two chimes. This dedupes that instance's
 * concurrent attempts for one lease window; another instance can still duplicate
 * (duplicate ticket beats missing ticket). Customer notices never use it.
 */
const inProcessKitchenClaims = new Map<string, number>();

function reserveInProcessKitchenClaim(key: string, now: number): boolean {
  for (const [existing, expiresAt] of inProcessKitchenClaims) {
    if (expiresAt <= now) inProcessKitchenClaims.delete(existing);
  }
  if (inProcessKitchenClaims.has(key)) return false;
  inProcessKitchenClaims.set(key, now + ADMISSION_LEASE_MS);
  return true;
}

/**
 * Claims the right to send one admission notice. True means "you own this
 * send"; false means it was already claimed (so a redelivered event is silent).
 *
 * Datastore unavailable:
 *   - `kitchen_kot` fails OPEN (a duplicate chime is recoverable, a missing one
 *     is food nobody cooks), deduped per instance so a concurrent redelivery
 *     cannot double-chime;
 *   - `customer_confirmed` fails CLOSED. A duplicate "Order Confirmed!" is a
 *     customer-visible lie, and without a working claim this path cannot prove
 *     exactly-once. The miss is written to the error-snapshot lane so it is
 *     visible and can be re-pushed from the order page.
 */
export async function claimAdmissionNotice(
  orderId: string,
  kind: AdmissionNoticeKind,
  meta: Record<string, unknown> = {}
): Promise<boolean> {
  if (!orderId) return false;
  const now = Date.now();
  try {
    if (!db || typeof (db as any).runTransaction !== "function") {
      return await failOpenOrClosed(orderId, kind, meta, now, "transaction unavailable");
    }
    return await (db as any).runTransaction(async (tx: any) => {
      const ref = db.collection(ADMISSION_RECEIPTS).doc(receiptId(orderId, kind));
      const snap = await tx.get(ref);
      if (snap?.exists) {
        const data = typeof snap.data === "function" ? snap.data() ?? {} : {};
        // A claim that already sent (or is parked dead) is never reclaimed.
        if (data.sentAtMs || data.deadAtMs) return false;
        // An expired lease is retryable only through the sweeper, which renews
        // it atomically — a fresh announcement must not race that retry.
        return false;
      }
      tx.set(ref, {
        orderId,
        kind,
        ...meta,
        claimedAt: admin.firestore.FieldValue.serverTimestamp(),
        claimedAtMs: now,
        leaseUntilMs: now + ADMISSION_LEASE_MS,
        attempts: 0,
      });
      return true;
    });
  } catch (err: any) {
    console.warn(
      `[Admission] receipt claim failed for ${orderId}/${kind}:`,
      err?.message || err
    );
    return await failOpenOrClosed(orderId, kind, meta, now, err?.message || String(err));
  }
}

async function failOpenOrClosed(
  orderId: string,
  kind: AdmissionNoticeKind,
  meta: Record<string, unknown>,
  now: number,
  detail: string
): Promise<boolean> {
  if (kind === "kitchen_kot") {
    const claimed = reserveInProcessKitchenClaim(receiptId(orderId, kind), now);
    console.warn(
      `[Admission] receipt store unavailable — kitchen chime ${claimed ? "sent without dedupe" : "already claimed in-process"} for ${orderId}`
    );
    return claimed;
  }

  // Customer confirmation: fail CLOSED — but only when the miss is PROVEN.
  //
  // A `dev_error_snapshots` row is not proof by itself: `captureErrorSnapshot`
  // skips the write entirely when the datastore is unusable and swallows a write
  // failure, so a store outage would leave NO receipt (nothing for the sweep to
  // retry), NO snapshot row and NO alert lane — while the trigger returns
  // normally and the event is consumed. `requireAlertDelivery` converts that
  // into a typed ALERT_NO_CHANNEL / ALERT_DELIVERY_FAILED throw, which is
  // deliberately propagated: the Firestore trigger then REJECTS and the event is
  // redelivered (platform retry, noisy and bounded) instead of the customer
  // silently never being told. A noisy retry is strictly better than a silent
  // loss; if this ever fires permanently in production the fix is to configure
  // a developer-alert channel, NOT to remove the requirement.
  try {
    await captureErrorSnapshot(
      {
        source: "notifications",
        severity: "high",
        message: `customer order-confirmation admission claim failed for order ${orderId} — no push sent (fail closed); re-push from the order page`,
        orderId,
        context: { kind, detail, ...(meta as Record<string, unknown>) },
      },
      {
        snapshotId: `admission_claim_${receiptId(orderId, kind)}`,
        requireAlertDelivery: true,
      }
    );
  } catch (snapshotErr: any) {
    console.error(
      `[Admission] customer claim fail-closed, but the miss could not be proven for ${orderId} — rejecting so the event is redelivered:`,
      snapshotErr?.message || snapshotErr
    );
    throw snapshotErr;
  }
  return false;
}

/** Gives the claim back after a failed send so a retry can still deliver. */
export async function releaseAdmissionNotice(
  orderId: string,
  kind: AdmissionNoticeKind
): Promise<void> {
  if (!orderId) return;
  try {
    await db.collection(ADMISSION_RECEIPTS).doc(receiptId(orderId, kind)).delete();
  } catch (err: any) {
    console.warn(
      `[Admission] receipt release failed for ${orderId}/${kind}:`,
      err?.message || err
    );
  }
}

/**
 * Records that the notice actually went out (or is covered by the inbox row),
 * so a stale-lease sweep never re-sends it. `leaseUntilMs` is dropped so the
 * receipt leaves the sweep's range query.
 */
export async function markAdmissionNoticeSent(
  orderId: string,
  kind: AdmissionNoticeKind,
  meta: Record<string, unknown> = {}
): Promise<void> {
  if (!orderId) return;
  try {
    await db
      .collection(ADMISSION_RECEIPTS)
      .doc(receiptId(orderId, kind))
      .set(
        {
          ...meta,
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          sentAtMs: Date.now(),
          leaseUntilMs: admin.firestore.FieldValue.delete(),
        },
        { merge: true }
      );
  } catch (err: any) {
    console.warn(
      `[Admission] receipt sent-marker write failed for ${orderId}/${kind}:`,
      err?.message || err
    );
  }
}

export type AdmissionLeaseRenewal =
  | "renewed"
  | "not_stale"
  | "already_sent"
  | "dead"
  | "missing"
  | "store_error";

/**
 * Atomically takes over a stale lease before the sweeper re-sends. Only ONE
 * caller can win (transaction), so a re-send stays exactly-once per attempt.
 * Every failure mode is fail-closed: no renewal means no re-send.
 */
export async function renewStaleAdmissionLease(
  orderId: string,
  kind: AdmissionNoticeKind,
  now = Date.now()
): Promise<AdmissionLeaseRenewal> {
  if (!orderId) return "missing";
  try {
    if (!db || typeof (db as any).runTransaction !== "function") return "store_error";
    return await (db as any).runTransaction(async (tx: any) => {
      const ref = db.collection(ADMISSION_RECEIPTS).doc(receiptId(orderId, kind));
      const snap = await tx.get(ref);
      if (!snap?.exists) return "missing" as const;
      const data = typeof snap.data === "function" ? snap.data() ?? {} : {};
      if (data.sentAtMs) return "already_sent" as const;
      if (data.deadAtMs) return "dead" as const;
      const leaseUntil = typeof data.leaseUntilMs === "number" ? data.leaseUntilMs : 0;
      if (leaseUntil >= now) return "not_stale" as const;
      const attempts = typeof data.attempts === "number" ? data.attempts : 0;
      if (attempts >= ADMISSION_MAX_RETRIES) {
        tx.update(ref, {
          deadAtMs: now,
          lastError: "lease_expired_retries_exhausted",
          // Leave the lease range so a parked receipt is not re-alerted every
          // tick; the dead marker keeps it out of every future claim/retry.
          leaseUntilMs: admin.firestore.FieldValue.delete(),
        });
        return "dead" as const;
      }
      tx.update(ref, {
        leaseUntilMs: now + ADMISSION_LEASE_MS,
        attempts: attempts + 1,
        lastRetryAtMs: now,
      });
      return "renewed" as const;
    });
  } catch (err: any) {
    console.warn(
      `[Admission] lease renewal failed for ${orderId}/${kind}:`,
      err?.message || err
    );
    return "store_error";
  }
}

/** Receipt ids are `{orderId}__{kind}`; the sweeper needs the pair back. */
export function parseAdmissionReceiptId(
  id: string
): { orderId: string; kind: AdmissionNoticeKind } | null {
  const marker = "__";
  const at = id.lastIndexOf(marker);
  if (at <= 0) return null;
  const orderId = id.slice(0, at);
  const kind = id.slice(at + marker.length);
  if (kind !== "kitchen_kot" && kind !== "customer_confirmed") return null;
  return { orderId, kind };
}
