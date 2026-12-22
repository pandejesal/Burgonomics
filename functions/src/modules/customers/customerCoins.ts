import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";
import { isBrandAdminClaim, type StaffCaller } from "../../core/middleware";
import { firestoreDocIdSchema, isValidFirestoreDocId } from "../../core/docIds";

export const AdjustCustomerCoinsSchema = z.object({
  customerId: firestoreDocIdSchema,
  delta: z
    .number()
    .int()
    .min(-5000)
    .max(5000)
    .refine((n) => n !== 0, { message: "delta cannot be zero" }),
  reason: z.string().trim().min(3).max(200),
  notes: z.string().max(500).optional(),
  /** Deterministic request identity for the ledger row (or an Idempotency-Key header). */
  requestId: z.string().trim().min(1).max(128).optional(),
  /**
   * Optional server-owned order anchoring a scoped correction. Its branchId is
   * read from `orders/{orderId}` inside the transaction — never from the
   * customer-writable `favoriteBranchId`.
   */
  orderId: firestoreDocIdSchema.optional(),
});

export type AdjustCustomerCoinsInput = z.infer<typeof AdjustCustomerCoinsSchema>;

function coinAdjustmentError(statusCode: number, code: string, message: string): Error & {
  statusCode: number;
  code: string;
} {
  return Object.assign(new Error(message), { statusCode, code });
}

/**
 * ONE deterministic ledger id per (customer, adjustment request). Hashing the
 * key alone let two customers collide on one row: the second replay silently
 * inherited the first customer's balance. The customer is part of the identity.
 */
export function coinAdjustmentLedgerId(customerId: string, requestId: string): string {
  return `coin_adjustment_${createHash("sha256").update(`${customerId}:${requestId}`).digest("hex")}`;
}

/**
 * Non-brand corrections need a SERVER-OWNED link between the customer and one
 * of the caller's registry branches. The customer-editable `favoriteBranchId`
 * is never consulted, and a caller's single branch is not by itself a link to
 * the customer: the order is the proof. Runs BEFORE any replay return so a
 * retry cannot reuse a key with a different order or a different authority.
 *
 * Ownership is PROVEN, never matched against whichever alias happens to agree
 * (W6-R5-F6). The old test accepted `order.customerId === customerId ||
 * order.userId === customerId`, so an order carrying two different aliases
 * (customerId=A, userId=B) authorised a correction against EITHER account — a
 * branch-scoped staffer with a link to A's order could also debit B. Canonical
 * identity is now resolved the way `deliveryHandover.service.ts` resolves it:
 * `customerId` wins, `userId` is the fallback only when `customerId` is ABSENT
 * (legacy orders), and a present-but-disagreeing second alias is refused.
 *
 * The one documented exception is a GUEST-MIGRATED order: the migration rewrites
 * `orders.customerId` to the permanent uid while leaving `userId` on the
 * anonymous uid it came from, and stamps that uid in `originalCustomerId`
 * (auth/guestMigration.ts). Only that exact stamped pairing is accepted;
 * an unstamped disagreement stays a conflict and is never used as a fallback.
 */
async function assertAdjustmentScope(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  input: AdjustCustomerCoinsInput,
  caller: StaffCaller
): Promise<void> {
  if (isBrandAdminClaim(caller)) return;
  const branchIds = Array.isArray(caller.branchIds)
    ? caller.branchIds.filter((value): value is string => typeof value === "string" && !!value)
    : [];
  if (!input.orderId) {
    throw coinAdjustmentError(
      403,
      "COINS_BRANCH_SCOPE_UNRESOLVED",
      "A branch adjustment needs an order linking the customer to your branch."
    );
  }
  const orderSnap = await tx.get(db.collection("orders").doc(input.orderId) as any);
  const order = (orderSnap.exists ? orderSnap.data() : null) as any;
  if (!order) {
    throw coinAdjustmentError(404, "COINS_ORDER_MISSING", "The adjustment order was not found.");
  }
  const canonicalCustomerId =
    order.customerId === undefined ? order.userId : order.customerId;
  const disagreeingAlias =
    order.userId !== undefined && order.userId !== canonicalCustomerId;
  const documentedGuestMigrationAlias =
    disagreeingAlias &&
    typeof order.originalCustomerId === "string" &&
    order.originalCustomerId !== "" &&
    order.originalCustomerId === order.userId;
  if (
    typeof canonicalCustomerId !== "string" ||
    !canonicalCustomerId ||
    canonicalCustomerId !== input.customerId ||
    (disagreeingAlias && !documentedGuestMigrationAlias)
  ) {
    throw coinAdjustmentError(403, "COINS_ORDER_NOT_OWNED", "That order belongs to another customer.");
  }
  const branchId = typeof order.branchId === "string" && order.branchId ? order.branchId : null;
  if (!branchId) {
    throw coinAdjustmentError(
      403,
      "COINS_BRANCH_SCOPE_UNRESOLVED",
      "The adjustment order has no server-owned branch."
    );
  }
  if (!branchIds.includes(branchId)) {
    throw coinAdjustmentError(
      403,
      "COINS_BRANCH_SCOPE_DENIED",
      "Forbidden: customer is outside your assigned branches"
    );
  }
}

/**
 * Staff Grill-Coins compensation with an audit trail. The partner app used to
 * apply adjustments to LOCAL state only and toast success — the balance
 * evaporated on reload and no ledger existed. All coin movement now goes
 * through here: branch-scoped authorization, non-negative clamp, and one
 * coin_transactions ledger row per adjustment (actor-attributed).
 */
export async function adjustCustomerCoins(
  rawInput: unknown,
  caller: StaffCaller | undefined,
  idempotencyKey?: string | null
): Promise<{ success: boolean; customerId: string; applied: number; balanceAfter: number }> {
  const parsed = AdjustCustomerCoinsSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw coinAdjustmentError(
      400,
      "COINS_INVALID_INPUT",
      parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid coin adjustment request."
    );
  }
  const input = parsed.data;
  if (!isValidFirestoreDocId(input.customerId)) {
    throw coinAdjustmentError(400, "COINS_INVALID_INPUT", "customerId must be a valid document id.");
  }
  if (!caller) {
    throw new Error("Unauthorized: staff authentication required");
  }
  // The header wins when both are supplied: it is the transport's own retry
  // identity, whereas `requestId` is the explicit body form of the same key.
  const requestId = String(idempotencyKey ?? input.requestId ?? "").trim();
  if (!requestId || requestId.length > 128) {
    throw coinAdjustmentError(
      400,
      "COINS_IDEMPOTENCY_KEY_REQUIRED",
      "An Idempotency-Key (or requestId) is required to adjust coins."
    );
  }
  // Self-adjustment is never a legitimate compensation: the target owns the
  // very balance being changed. Brand admins are included — authority to
  // adjust others is not authority to mint points for oneself.
  if (caller.uid && caller.uid === input.customerId) {
    throw Object.assign(new Error("Forbidden: cannot adjust your own coin balance"), {
      statusCode: 403,
      code: "COINS_SELF_ADJUSTMENT_DENIED",
    });
  }
  // Only brand owners/developers may ADD value. A branch operator's job is to
  // correct a mistaken credit (negative), not to mint loyalty from a customer
  // doc whose home branch the customer can still edit.
  if (input.delta > 0 && !isBrandAdminClaim(caller)) {
    throw Object.assign(new Error("Forbidden: only brand admins can add coins"), {
      statusCode: 403,
      code: "COINS_POSITIVE_DELTA_BRAND_ONLY",
    });
  }

  // Atomic balance+ledger transaction: the old split-write (get → set →
  // add as three separate awaits) lost credits under concurrency (two
  // adjusters read 100, both wrote 150) and orphaned balances when the
  // ledger add threw after the set. Everything happens in one transaction.
  const ref = db.collection("customers").doc(input.customerId);
  const ledgerRef = db.collection("coin_transactions").doc(
    coinAdjustmentLedgerId(input.customerId, requestId)
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await db.runTransaction(async (tx: any) => {
    // Scope FIRST: a replayed key is not a blanket authority. A retry with a
    // different order or caller must be refused before any stored result is
    // returned, not waved through by the deterministic ledger id.
    await assertAdjustmentScope(tx, input, caller);

    const doneSnap = await tx.get(ledgerRef as any);
    if (doneSnap.exists) {
      const done = (doneSnap.data() || {}) as any;
      const sameRequest =
        done.customerId === input.customerId &&
        Number(done.requestedDelta ?? done.delta) === input.delta &&
        done.type === "staff_adjustment" &&
        (done.orderId ?? null) === (input.orderId ?? null) &&
        (done.actorUid ?? null) === (caller.uid ?? null);
      if (!sameRequest) {
        throw coinAdjustmentError(
          409,
          "COINS_IDEMPOTENCY_CONFLICT",
          "This idempotency key was already used for a different coin adjustment."
        );
      }
      return {
        applied: Number(done.applied ?? done.delta) || 0,
        balanceAfter: Number(done.balanceAfter) || 0,
      };
    }

    const snap = await tx.get(ref as any);
    if (!snap.exists) {
      throw new Error(`Customer ${input.customerId} not found`);
    }
    const customer = snap.data()!;

    // Clamp the stored balance first: a negative stored value (legacy/corrupt)
    // plus a negative delta would otherwise make `next - current` a positive
    // credit, turning a debit into a mint.
    const current = Math.max(0, Number(customer.loyaltyPoints || 0));
    const next = Math.max(0, current + input.delta);
    const applied = next - current;

    tx.set(
      ref as any,
      {
        loyaltyPoints: next,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(ledgerRef as any, {
      customerId: input.customerId,
      // `delta` is what actually moved (clamped); `requestedDelta` is the
      // request identity a replay must match before it can reuse this result.
      delta: applied,
      requestedDelta: input.delta,
      applied,
      balanceAfter: next,
      type: "staff_adjustment",
      reason: input.reason,
      notes: input.notes || null,
      actorUid: caller?.uid || null,
      actorEmail: (caller as any)?.email || null,
      idempotencyKey: requestId,
      ...(input.orderId ? { orderId: input.orderId } : {}),
      createdAt: FieldValue.serverTimestamp(),
    });

    return { applied, balanceAfter: next };
  });

  // Readiness-7: security-registry row for every coin movement
  // (best-effort — never fails the adjustment).
  const { writeAuditLog } = await import("../audit/auditLog");
  await writeAuditLog({
    actorUid: caller?.uid ?? null,
    actorEmail: (caller as any)?.email ?? null,
    action: "coins_adjusted",
    targetType: "customer",
    targetId: input.customerId,
    metadata: {
      delta: result.applied,
      balanceAfter: result.balanceAfter,
      reason: input.reason,
    },
  });

  return { success: true, customerId: input.customerId, ...result };
}

export interface CoinRedemptionDebit {
  debited: number;
  balanceAfter: number;
  alreadyDone: boolean;
}

/**
 * ONE deterministic ledger id per gateway payment: a retry, a webhook replay,
 * and a recovery sweep all address the same row, which is what makes the debit
 * converge instead of double-spending.
 */
export function coinRedemptionLedgerId(razorpayOrderId: string): string {
  return `coin_redemption_${razorpayOrderId}`;
}

function noCoinDebit(): CoinRedemptionDebit {
  return { debited: 0, balanceAfter: 0, alreadyDone: true };
}

/**
 * True when a debit request cannot move coins. Pure, so a no-op call never
 * opens a transaction — while the in-transaction primitive below still applies
 * the same rule rather than trusting its caller.
 */
function isNoopCoinDebit(input: {
  customerId: string;
  coins: number;
  razorpayOrderId: string;
}): boolean {
  const wanted =
    typeof input.coins === "number" && Number.isFinite(input.coins)
      ? Math.floor(input.coins)
      : 0;
  if (wanted <= 0) return true;
  if (!input.customerId || input.customerId === "guest") return true;
  // Without a gateway order there is no deterministic ledger id, so the debit
  // could never be replayed or restored: it must not happen at all.
  return !input.razorpayOrderId;
}

/**
 * The ONE place a redemption debit is applied, on the CALLER's transaction.
 *
 * Taking it as a primitive (instead of running its own transaction) is what
 * lets the capture path consume its reservation and move the balance in the
 * SAME commit — see `coinCapture.debitRedeemedCoinsIfReserved`. A concurrent
 * spend then conflicts on the balance read instead of landing between two
 * steps and shrinking the debit.
 *
 * Reads the deterministic ledger row first, so a replay converges on a single
 * debit. The debit is clamped at the live balance — never negative — and the
 * row records what was ACTUALLY taken, because `restoreRedeemedCoins` restores
 * from the row and not from the request. No-ops for guests, unknown customers,
 * and zero amounts. Never throws for missing docs — callers must not fail a
 * captured payment over this.
 */
export async function debitRedeemedCoinsInTx(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tx: any,
  input: {
    customerId: string;
    coins: number;
    orderId: string;
    razorpayOrderId: string;
    /**
     * Capture-lane funding gate: the debit must cover the WHOLE reservation.
     * A balance drained below the hold must not yield a partial "funded"
     * debit — the discount would be honoured for coins never taken. When the
     * full amount is unavailable this moves nothing (debit 0) and leaves the
     * reservation live for the caller to compensate.
     */
    requireFull?: boolean;
  }
): Promise<CoinRedemptionDebit> {
  if (isNoopCoinDebit(input)) return noCoinDebit();
  const want = Math.floor(input.coins);
  const customerRef = db.collection("customers").doc(input.customerId);
  const ledgerRef = db
    .collection("coin_transactions")
    .doc(coinRedemptionLedgerId(input.razorpayOrderId));

  const doneSnap = await tx.get(ledgerRef as any);
  if (doneSnap.exists) {
    const done = (doneSnap.data() || {}) as any;
    // Identity before receipt: the ledger id is the razorpay order alone, so
    // a replay addressed to a DIFFERENT customer/order must never inherit
    // this row's debit as its own funded result. Report a no-op debit (the
    // funding gate then reads unfunded and refunds) instead of lying.
    const storedCustomerId =
      typeof done.customerId === "string" && done.customerId ? done.customerId : null;
    const storedOrderId =
      typeof done.orderId === "string" && done.orderId ? done.orderId : null;
    if (
      (storedCustomerId && storedCustomerId !== input.customerId) ||
      (storedOrderId && storedOrderId !== input.orderId)
    ) {
      console.warn(
        `[Coins] redemption ledger ${coinRedemptionLedgerId(input.razorpayOrderId)} belongs to another customer/order — refusing replay debit.`
      );
      return noCoinDebit();
    }
    return {
      debited: Math.abs(Number(done.delta) || 0),
      balanceAfter: Number(done.balanceAfter) || 0,
      alreadyDone: true,
    };
  }
  const custSnap = await tx.get(customerRef as any);
  const current = custSnap.exists
    ? Math.max(0, Math.floor(Number((custSnap.data() as any)?.loyaltyPoints) || 0))
    : 0;
  const debit = input.requireFull
    ? current >= want
      ? want
      : 0
    : Math.min(current, want);
  const next = current - debit;
  // A refused full debit is not a movement: writing a zero-delta ledger row
  // would make every later replay read "already done, 0 coins".
  if (debit === 0) {
    return { debited: 0, balanceAfter: current, alreadyDone: false };
  }
  if (custSnap.exists) {
    tx.set(
      customerRef as any,
      {
        loyaltyPoints: next,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }
  tx.set(ledgerRef as any, {
    customerId: input.customerId,
    delta: -debit,
    balanceAfter: custSnap.exists ? next : 0,
    type: "redemption",
    reason: `Redeemed on order ${input.orderId}`,
    orderId: input.orderId,
    razorpayOrderId: input.razorpayOrderId,
    createdAt: FieldValue.serverTimestamp(),
  });
  return { debited: debit, balanceAfter: custSnap.exists ? next : 0, alreadyDone: false };
}

/**
 * Loop 63/120: idempotent confirm-time debit for redeemed Grill Coins, in its
 * own transaction. Loop 62 clamped redemption to verified balances at intent
 * time, but nothing ever reduced the balance — earned coins stayed reusable
 * forever. Concurrent spends clamp at zero (brand absorbs the sliver; balances
 * never go negative), and the restoring path sees exactly what was taken.
 *
 * A capture that ALSO has to consume a reservation must not call this: it
 * needs `debitRedeemedCoinsInTx` on the same transaction as the consume,
 * otherwise the two steps can be split by a concurrent spend again.
 */
export async function debitRedeemedCoins(input: {
  customerId: string;
  coins: number;
  orderId: string;
  razorpayOrderId: string;
}): Promise<CoinRedemptionDebit> {
  if (isNoopCoinDebit(input)) return noCoinDebit();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return db.runTransaction((tx: any) => debitRedeemedCoinsInTx(tx, input));
}

/**
 * Loop 63/120 companion (PAY-03): restore coins actually debited for an order
 * when that order is fully refunded or cancelled. `debitRedeemedCoins` clamps
 * at the live balance, so a requested redemption may have debited LESS than
 * requested — the debit ledger row is the only truthful source, and this reads
 * it rather than recomputing from the order.
 *
 * Idempotent through the deterministic ledger id
 * `coin_redemption_restore_{orderId}`: a retried refund, a webhook replay, and
 * a cancel-after-refund all converge on ONE restore. A debit-scoped marker
 * (`coin_redemption_restore_for_{razorpayOrderId}`) additionally stops two
 * order ids pointing at the same debit from restoring it twice, and a replay
 * whose order now names a different debit conflicts (409) instead of
 * silently absorbing the second debit. No debit row means
 * nothing was debited, so nothing is written. Partial refunds callers must not
 * invoke this (see autoRefund) — only a full refund/cancel restores.
 *
 * Order identity is checked against the debit row, mirroring the debit path:
 * a debit recorded for a DIFFERENT order (a duplicate sharing the same
 * razorpayOrderId) is a no-op that writes nothing, so it can neither claim
 * the coins nor block the real order's restore via the markers below.
 */
export async function restoreRedeemedCoins(input: {
  orderId: string;
  razorpayOrderId?: string;
}): Promise<{ restored: number; balanceAfter: number; alreadyDone: boolean }> {
  const orderId = typeof input.orderId === "string" ? input.orderId.trim() : "";
  if (!orderId) return { restored: 0, balanceAfter: 0, alreadyDone: true };
  const orderRef = db.collection("orders").doc(orderId);
  const restoreRef = db.collection("coin_transactions").doc(
    `coin_redemption_restore_${orderId}`
  );

  return db.runTransaction(async (tx: any) => {
    // Resolve the debit identity FIRST. The order-scoped restore row alone
    // cannot tell a true replay from a re-pointed order: if the order now
    // names a different razorpay order, an earlier restore must not absorb
    // the call and strand the second debit unrestored.
    let razorpayOrderId = input.razorpayOrderId || "";
    if (!razorpayOrderId) {
      const orderSnap = await tx.get(orderRef as any);
      const order = ((orderSnap.exists ? orderSnap.data() : {}) || {}) as any;
      razorpayOrderId =
        (typeof order?.payment?.razorpayOrderId === "string" &&
          order.payment.razorpayOrderId) ||
        (typeof order?.["payment.razorpayOrderId"] === "string" &&
          order["payment.razorpayOrderId"]) ||
        "";
    }

    const doneSnap = await tx.get(restoreRef as any);
    if (doneSnap.exists) {
      const done = (doneSnap.data() || {}) as any;
      const storedRazorpayOrderId =
        typeof done.razorpayOrderId === "string" ? done.razorpayOrderId : "";
      if (storedRazorpayOrderId && razorpayOrderId && storedRazorpayOrderId !== razorpayOrderId) {
        throw coinAdjustmentError(
          409,
          "COINS_RESTORE_IDEMPOTENCY_CONFLICT",
          "This order was already restored against a different coin debit."
        );
      }
      return {
        restored: Math.max(0, Number(done.delta) || 0),
        balanceAfter: Number(done.balanceAfter) || 0,
        alreadyDone: true,
      };
    }
    if (!razorpayOrderId) return { restored: 0, balanceAfter: 0, alreadyDone: true };

    const debitRef = db
      .collection("coin_transactions")
      .doc(coinRedemptionLedgerId(razorpayOrderId));
    const debitSnap = await tx.get(debitRef as any);
    if (!debitSnap.exists) {
      // Nothing was debited (guest, zero redemption, or debit never landed):
      // restoring anything would mint coins.
      return { restored: 0, balanceAfter: 0, alreadyDone: true };
    }
    const debit = (debitSnap.data() || {}) as any;
    // Order identity before any restore claim, mirroring debitRedeemedCoinsInTx:
    // the ledger id is the razorpay order alone, so a duplicate Firestore order
    // sharing it must not restore (and, via the markers below, block) a debit
    // taken for another order. A stored orderId that differs is a no-op and
    // writes nothing; a legacy debit with no stored orderId is allowed, as on
    // the debit path. Checked before the marker so a prior restore by the real
    // order is not re-attributed to the duplicate either.
    const storedOrderId =
      typeof debit.orderId === "string" && debit.orderId ? debit.orderId : null;
    if (storedOrderId && storedOrderId !== orderId) {
      console.warn(
        `[Coins] redemption debit for ${razorpayOrderId} belongs to order ${storedOrderId}, not ${orderId} — refusing restore.`
      );
      return { restored: 0, balanceAfter: 0, alreadyDone: true };
    }
    const customerId = typeof debit.customerId === "string" ? debit.customerId : "";
    const coins = Math.abs(Math.floor(Number(debit.delta) || 0));
    if (!customerId || customerId === "guest" || coins <= 0) {
      return { restored: 0, balanceAfter: 0, alreadyDone: true };
    }

    // One debit restores ONCE, however many order ids point at it. The
    // order-scoped row above cannot see a second order restoring the same
    // debit, so a debit-scoped marker is checked (and later written) in the
    // same transaction — without it, two orders would each mint the coins.
    const restoreMarkerRef = db
      .collection("coin_transactions")
      .doc(`coin_redemption_restore_for_${razorpayOrderId}`);
    const markerSnap = await tx.get(restoreMarkerRef as any);
    if (markerSnap.exists) {
      const marker = (markerSnap.data() || {}) as any;
      if (marker.customerId && marker.customerId !== customerId) {
        throw coinAdjustmentError(
          409,
          "COINS_RESTORE_IDEMPOTENCY_CONFLICT",
          "This coin debit was already restored for a different customer."
        );
      }
      const restored = Math.max(0, Math.floor(Number(marker.delta) || 0));
      const balanceAfter = Number(marker.balanceAfter) || 0;
      // Mirror this order's restore row so its own replays resolve here.
      tx.set(restoreRef as any, {
        customerId,
        delta: restored,
        balanceAfter,
        type: "redemption_restore",
        reason: `Restored on full refund/cancel of order ${orderId}`,
        orderId,
        razorpayOrderId,
        originalLedgerId: coinRedemptionLedgerId(razorpayOrderId),
        createdAt: FieldValue.serverTimestamp(),
      });
      return { restored, balanceAfter, alreadyDone: true };
    }

    const customerRef = db.collection("customers").doc(customerId);
    const custSnap = await tx.get(customerRef as any);
    if (!custSnap.exists) return { restored: 0, balanceAfter: 0, alreadyDone: true };
    const current = Math.max(
      0,
      Math.floor(Number((custSnap.data() as any)?.loyaltyPoints) || 0)
    );
    const next = current + coins;
    tx.set(
      customerRef as any,
      {
        loyaltyPoints: next,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(restoreRef as any, {
      customerId,
      delta: coins,
      balanceAfter: next,
      type: "redemption_restore",
      reason: `Restored on full refund/cancel of order ${orderId}`,
      orderId,
      razorpayOrderId,
      originalLedgerId: coinRedemptionLedgerId(razorpayOrderId),
      createdAt: FieldValue.serverTimestamp(),
    });
    tx.set(restoreMarkerRef as any, {
      customerId,
      delta: coins,
      balanceAfter: next,
      type: "redemption_restore",
      reason: `Restored on full refund/cancel of order ${orderId}`,
      orderId,
      razorpayOrderId,
      originalLedgerId: coinRedemptionLedgerId(razorpayOrderId),
      createdAt: FieldValue.serverTimestamp(),
    });
    return { restored: coins, balanceAfter: next, alreadyDone: false };
  });
}

/**
 * Ticket-resolution loyalty credit (Loop 33/120 companion). The old ticket
 * path wrote `users/{uid}.loyaltyPoints` — but the balance the redeem gate,
 * staff adjustments, and redemption debits all read lives on
 * `customers/{uid}.loyaltyPoints`, so the credit landed in a collection
 * nothing reads and left NO coin_transactions ledger row. One transaction,
 * one deterministic ledger id (`coin_ticket_credit_{ticketId}`): a retried
 * or replayed resolution can never double-credit. FAILS CLOSED when the
 * customer profile is missing — silently crediting into the void is exactly
 * the Loop-33 bug this replaces.
 */
export async function creditTicketLoyaltyCoins(input: {
  customerId: string;
  ticketId: string;
  ticketNumber?: string;
  amount: number;
  actorUid?: string | null;
  actorName?: string | null;
}): Promise<{ credited: number; balanceAfter: number; alreadyDone: boolean }> {
  const want =
    typeof input.amount === "number" && Number.isFinite(input.amount)
      ? Math.floor(input.amount)
      : 0;
  // Same ±5000-style ceiling as staff adjustments: an unbounded credit
  // mints money-equivalent points, a non-positive one drains nothing.
  if (!Number.isInteger(want) || want <= 0 || want > 5000) {
    throw Object.assign(
      new Error("Loyalty credit must be a whole number of points between 1 and 5000."),
      { statusCode: 400, code: "TICKET_LOYALTY_AMOUNT_INVALID" }
    );
  }
  if (!input.customerId || input.customerId === "guest") {
    throw Object.assign(
      new Error("Cannot credit loyalty: ticket has no customer profile (guest ticket)."),
      { statusCode: 400, code: "TICKET_LOYALTY_NO_CUSTOMER" }
    );
  }
  if (!isValidFirestoreDocId(input.customerId) || !isValidFirestoreDocId(input.ticketId)) {
    throw coinAdjustmentError(
      400,
      "COINS_INVALID_INPUT",
      "customerId and ticketId must be valid Firestore document ids."
    );
  }
  const customerRef = db.collection("customers").doc(input.customerId);
  const ledgerRef = db
    .collection("coin_transactions")
    .doc(`coin_ticket_credit_${input.ticketId}`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return db.runTransaction(async (tx: any) => {
    const doneSnap = await tx.get(ledgerRef as any);
    if (doneSnap.exists) {
      // Deterministic id already consumed — the credit happened. Replay-safe.
      const done = (doneSnap.data() || {}) as any;
      return {
        credited: Number(done.delta) || 0,
        balanceAfter: Number(done.balanceAfter) || 0,
        alreadyDone: true,
      };
    }
    const custSnap = await tx.get(customerRef as any);
    if (!custSnap.exists) {
      throw Object.assign(
        new Error(
          `Customer ${input.customerId} not found — cannot credit loyalty points to a missing profile.`
        ),
        { statusCode: 404, code: "TICKET_LOYALTY_CUSTOMER_MISSING" }
      );
    }
    const current = Math.max(0, Math.floor(Number((custSnap.data() as any)?.loyaltyPoints) || 0));
    const next = current + want;
    tx.set(
      customerRef as any,
      {
        loyaltyPoints: next,
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    tx.set(ledgerRef as any, {
      customerId: input.customerId,
      delta: want,
      balanceAfter: next,
      type: "ticket_credit",
      reason: `Ticket ${input.ticketNumber || input.ticketId} resolution`,
      ticketId: input.ticketId,
      actorUid: input.actorUid || null,
      actorName: input.actorName || null,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { credited: want, balanceAfter: next, alreadyDone: false };
  });
}
