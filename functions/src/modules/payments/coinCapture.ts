import { db } from "../../core/firebase";
import { classifyFirestoreError } from "../../core/utils/firestoreErrors";
import {
  debitRedeemedCoinsInTx,
  type CoinRedemptionDebit,
} from "../customers/customerCoins";
import {
  coinReservationId,
  isLiveReservation,
  reservationDoc,
  consumeReservedCoinsInTx,
  releaseAccountEntryInTx,
  type CoinReservation,
} from "./coinReservations";

/**
 * P1-H capture step: turn a Grill-Coins RESERVATION into a real debit.
 *
 * `debitRedeemedCoins` alone clamped the debit to the remaining balance, so a
 * discount could be honoured while the coins behind it had been spent on a
 * different order. This consumes the reservation AND debits the balance in ONE
 * transaction ("all reads, then all writes"), so what is debited is exactly
 * what the reservation held. A spend that races the capture now conflicts on
 * the balance read instead of landing between two steps and shrinking the debit.
 *
 * Every outcome is honest:
 *  - live reservation   → consume it and debit those exact coins, atomically;
 *  - already consumed   → replay the deterministic ledger row. If a crash under
 *    the OLD two-step path consumed the reservation without debiting, the same
 *    transaction completes that debit — and from here on the half-state is
 *    unreachable;
 *  - released / expired → debit NOTHING and report `reservation_released`: the
 *    coins were handed back (expired intent / cancelled order) while the
 *    payment was in flight, and taking them now would punish the customer for
 *    a race the system caused. The caller compensates with the automatic
 *    refund path (P1-C) when a discount can no longer be funded;
 *  - no reservation     → debit NOTHING and report `nothing_reserved`. There is
 *    deliberately NO free-form fallback any more: a debit no reservation can
 *    prove is exactly the unfunded discount this module exists to stop.
 *
 * REACHABILITY (D31-D33). Read this before wiring it up:
 *  - Redemption is refused at intent creation — `resolveRedeemableCoins`
 *    throws `COIN_REDEMPTION_DISABLED` while `config.loyalty.redemptionEnabled`
 *    is false — so `createPaymentOrder` never reserves coins, and no payment
 *    confirmation path calls into this file today.
 *  - `ensureRedeemedCoinsFunded` below IS the caller of
 *    `debitRedeemedCoinsIfReserved`, but it is itself exported for a future,
 *    explicitly enabled launch (it imports `resolveIntentRedemption` lazily and
 *    nothing on the capture lane imports it).
 *  - So: reachable only through the funding gate, which nothing invokes yet.
 *    Enabling the flag WITHOUT wiring that gate into fulfilment would restore
 *    the unfunded-discount hole; both belong in one change.
 */
export async function debitRedeemedCoinsIfReserved(input: {
  customerId: string;
  orderId: string;
  razorpayOrderId: string;
}): Promise<{
  debited: number;
  balanceAfter: number;
  alreadyDone: boolean;
  reason: "debited" | "nothing_reserved" | "reservation_released" | "guest";
}> {
  const { customerId, orderId, razorpayOrderId } = input;
  if (!customerId || customerId === "guest") {
    return { debited: 0, balanceAfter: 0, alreadyDone: true, reason: "guest" };
  }
  if (!razorpayOrderId) {
    return { debited: 0, balanceAfter: 0, alreadyDone: true, reason: "nothing_reserved" };
  }

  const reservationRef = db
    .collection("coin_reservations")
    .doc(coinReservationId(razorpayOrderId));

  const outcome = await db.runTransaction(async (tx: any) => {
    const snap = await tx.get(reservationRef as any);
    const reservation: CoinReservation | null = snap.exists
      ? reservationDoc(snap.data() as any)
      : null;

    // Nothing backs this debit. The old free-form fallback (debit whatever the
    // caller claimed) is gone on purpose: it took coins with no reservation.
    if (!reservation) {
      return { decision: "nothing_reserved" as const };
    }
    // A reservation written for somebody else cannot fund this capture. Take
    // nothing rather than debit the wrong customer, and let the funding gate
    // report it unfunded.
    if (reservation.customerId !== customerId) {
      console.warn(
        `[Coins] reservation ${coinReservationId(razorpayOrderId)} belongs to a different customer — refusing to debit.`
      );
      return { decision: "nothing_reserved" as const };
    }
    if (
      reservation.status === "released" ||
      (reservation.status === "reserved" && !isLiveReservation(reservation, Date.now()))
    ) {
      // Released, or never completed: nothing to take.
      return { decision: "released" as const };
    }

    const live = reservation.status === "reserved";
    // Fail closed on anything else: only a LIVE reservation (take it now) or an
    // already CONSUMED one (finish a crash-interrupted take) may move coins. An
    // unrecognised status is not permission to debit.
    if (!live && reservation.status !== "consumed") {
      return { decision: "released" as const };
    }
    // READ ORDER MATTERS: Firestore requires every read before the first write,
    // so the debit (which reads the ledger row and the balance) runs before the
    // consume writes — all inside this one transaction.
    const debit = await debitRedeemedCoinsInTx(tx, {
      customerId,
      coins: reservation.coins,
      orderId,
      razorpayOrderId,
      // The discount equals the WHOLE reservation: a partial debit must not
      // be consumed as if fully funded.
      requireFull: true,
    });
    if (live && debit.debited === Math.floor(reservation.coins)) {
      consumeReservedCoinsInTx(tx, reservation);
      // The account entry is removed with a field delete, so no account read is
      // needed here any more.
      releaseAccountEntryInTx(tx, reservation);
    }
    return { decision: "debited" as const, debit };
  });

  if (outcome.decision === "released") {
    return { debited: 0, balanceAfter: 0, alreadyDone: true, reason: "reservation_released" };
  }
  if (outcome.decision === "nothing_reserved") {
    return { debited: 0, balanceAfter: 0, alreadyDone: true, reason: "nothing_reserved" };
  }
  const debit: CoinRedemptionDebit = outcome.debit;
  return { ...debit, reason: "debited" };
}

export type RedeemedCoinFundingOutcome =
  | { outcome: "no_redemption" }
  | { outcome: "funded"; coins: number; reacquired: boolean }
  | { outcome: "unfunded"; coins: number; code?: number | string };

/**
 * P1-H/P1-I money gate: prove the Grill-Coins behind a captured discount are
 * still fundable BEFORE the order is fulfilled.
 *
 * The intent stays payable for 24h and a reservation can be released inside
 * that window (cancelled attempt, crashed checkout, an old 40-minute
 * reservation). Fulfilling anyway would hand out a discount the customer never
 * paid for. So a reservation that is gone — released, expired, or never
 * created — is RE-ACQUIRED against the live balance and debited; only when the
 * coins are genuinely gone does this report `unfunded`, and the caller
 * compensates with a full automatic refund instead of fulfilling.
 *
 * A debit that moved ZERO coins is also `unfunded`: reporting it as funded is
 * the "discount with nothing behind it" defect in a different disguise.
 */
export async function ensureRedeemedCoinsFunded(input: {
  razorpayOrderId: string;
  orderId: string;
}): Promise<RedeemedCoinFundingOutcome> {
  const { razorpayOrderId, orderId } = input;
  if (!razorpayOrderId || !orderId) return { outcome: "no_redemption" };

  const { resolveIntentRedemption } = await import("./razorpay.service");
  const redemption = await resolveIntentRedemption(razorpayOrderId);
  if (!redemption) return { outcome: "no_redemption" };

  const first = await debitRedeemedCoinsIfReserved({
    customerId: redemption.customerId,
    orderId,
    razorpayOrderId,
  });
  if (first.reason === "guest") return { outcome: "no_redemption" };
  const required = Math.max(0, Math.floor(Number(redemption.coins) || 0));
  if (first.reason === "debited") {
    // PARTIAL IS NOT FUNDED: a legacy clamped/replayed ledger row can report a
    // positive debit smaller than the discount. The discount is only backed
    // when the WHOLE reservation was taken.
    return required > 0 && first.debited >= required
      ? { outcome: "funded", coins: first.debited, reacquired: false }
      : { outcome: "unfunded", coins: required };
  }

  // No live reservation funds this discount any more (released while the
  // payment was in flight, expired, or never written). Re-acquire exactly the
  // coins the discount is worth, if the customer still has them.
  const { reserveRedeemedCoins } = await import("./coinReservations");
  try {
    await reserveRedeemedCoins({
      customerId: redemption.customerId,
      coins: redemption.coins,
      orderId,
      razorpayOrderId,
    });
  } catch (err: any) {
    const classified = classifyFirestoreError(err);
    const rawCode =
      typeof err?.code === "number" || typeof err?.code === "string"
        ? err.code
        : undefined;
    console.error(
      `[Coins] reserveRedeemedCoins failed for order ${orderId} (code ${rawCode ?? "unknown"}):`,
      err?.message || err
    );
    if (classified.permanent) {
      try {
        const { captureErrorSnapshot } = await import("../../core/errors");
        await captureErrorSnapshot(
          {
            source: "payments",
            severity: "high",
            message: `Coin reservation re-acquire failed permanently for order ${orderId} (Firestore code ${classified.code ?? rawCode ?? "unknown"}) — order treated as unfunded; check rules/indexes/credentials`,
            orderId,
            customerId: redemption.customerId,
            context: {
              firestoreCode: classified.code ?? rawCode ?? "unknown",
              coins: redemption.coins,
            },
            errorStack: err?.stack,
          },
          { snapshotId: `err_coin_reserve_perm_${orderId}` }
        );
      } catch {
        // Snapshot best-effort; caller still receives unfunded outcome for refund safety.
      }
    }
    return {
      outcome: "unfunded",
      coins: redemption.coins,
      ...(rawCode !== undefined ? { code: rawCode } : {}),
    };
  }
  const second = await debitRedeemedCoinsIfReserved({
    customerId: redemption.customerId,
    orderId,
    razorpayOrderId,
  });
  if (second.reason === "debited" && second.debited >= required && required > 0) {
    return { outcome: "funded", coins: second.debited, reacquired: true };
  }
  // The re-acquire succeeded but the debit did not fully fund the discount:
  // release the hold this function just created so the customer's coins are
  // not locked until TTL for an order that will be refunded.
  try {
    const { releaseReservedCoins } = await import("./coinReservations");
    await releaseReservedCoins({
      razorpayOrderId,
      reason: "capture_coin_funding_unavailable",
    });
  } catch (err: any) {
    console.warn(
      `[Coins] release after unfunded re-acquire failed for ${orderId}:`,
      err?.message || err
    );
  }
  return { outcome: "unfunded", coins: required };
}
