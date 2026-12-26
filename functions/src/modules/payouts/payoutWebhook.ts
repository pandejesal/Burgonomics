import type { Request, Response } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { assertLivePaymentsContext, config } from "../../config/env";
import { captureErrorSnapshot } from "../../core/errors";
import { db as defaultDb } from "../../core/firebase";
import { isSafeDocId, verifyRazorpayWebhookSignature } from "../../core/security";
import { isJsonBodyMediaType } from "../../core/jsonMediaType";
import { razorpayXPayoutWebhookEnvelopeSchema } from "../../core/validation";
import { SETTLEMENT_PAYMENTS } from "../settlements/settlementService";
import {
  applyGatewayPayoutEntity,
  parkPayoutAmountMismatch,
  type PayoutRecord,
} from "./payoutService";
import type { RazorpayXPayoutEntity } from "./payoutClient";

/**
 * RazorpayX Payouts webhook handler.
 *
 * Uses its OWN webhook secret (`config.razorpayX.webhookSecret`), strictly
 * separate from the payments webhook secret (`config.razorpay.webhookSecret`),
 * verified via timing-safe HMAC-SHA256. Handles `payout.processed`,
 * `payout.failed`, `payout.rejected`, `payout.reversed`, and `payout.updated`.
 *
 * `payout.updated` carries no terminal authority of its own (the entity status
 * is used), but it is the event that most often carries the REAL bank UTR
 * after the settling event lacked it. Dropping it left that UTR unclaimed.
 */

const HANDLED_PAYOUT_EVENTS = new Set([
  "payout.processed",
  "payout.failed",
  "payout.rejected",
  "payout.reversed",
  "payout.updated",
]);

const CLAIM_TTL_MS = 10 * 60 * 1000;

const claimedStampMs = (value: any): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

async function locatePayoutRecord(
  firestore: any,
  entity: RazorpayXPayoutEntity
): Promise<PayoutRecord | null> {
  const referenceId =
    typeof entity?.reference_id === "string" ? entity.reference_id.trim() : "";
  if (referenceId && isSafeDocId(referenceId)) {
    const snap = await firestore.collection(SETTLEMENT_PAYMENTS).doc(referenceId).get();
    if (snap?.exists) {
      const data = snap.data() as any;
      if (data?.recordType === "payout") {
        return data as PayoutRecord;
      }
    }
  }
  const payoutId = typeof entity?.id === "string" ? entity.id.trim() : "";
  if (payoutId) {
    const snap = await firestore
      .collection(SETTLEMENT_PAYMENTS)
      .where("razorpayPayoutId", "==", payoutId)
      .limit(2)
      .get();
    const docs: any[] = Array.isArray(snap?.docs) ? snap.docs : [];
    if (docs.length === 1) {
      const data = typeof docs[0].data === "function" ? docs[0].data() : null;
      if (data?.recordType === "payout") {
        return data as PayoutRecord;
      }
    }
  }
  return null;
}

export async function handleRazorpayXPayoutWebhook(
  req: Request,
  res: Response,
  options: { db?: any } = {}
): Promise<void> {
  const firestore = options.db ?? defaultDb;

  try {
    assertLivePaymentsContext("handleRazorpayXPayoutWebhook");
  } catch (err: any) {
    console.error("[RazorpayX Payout Webhook]", err?.message || err);
    res.status(500).json({ error: "Payout webhook processing unavailable" });
    return;
  }

  if (
    req.headers?.["content-type"] !== undefined &&
    !isJsonBodyMediaType(req as { headers: Record<string, unknown> })
  ) {
    res.status(415).json({
      code: "UNSUPPORTED_MEDIA_TYPE",
      error: "Unsupported Media Type: Content-Type must be JSON.",
    });
    return;
  }

  const secret = (config.razorpayX.webhookSecret || "").trim();
  if (!secret) {
    console.warn("[RazorpayX Payout Webhook] RAZORPAYX_WEBHOOK_SECRET missing — denying (fail-closed)");
    res.status(401).json({ error: "Payout webhook verification unavailable" });
    return;
  }

  const rawSignature = req.headers["x-razorpay-signature"];
  const signature = typeof rawSignature === "string" ? rawSignature.trim() : "";
  const rawBodyBuf = (req as any).rawBody;
  const rawBody = Buffer.isBuffer(rawBodyBuf)
    ? rawBodyBuf.toString("utf8")
    : typeof rawBodyBuf === "string"
      ? rawBodyBuf
      : Buffer.isBuffer(req.body)
        ? req.body.toString("utf8")
        : typeof req.body === "string"
          ? req.body
          : null;

  if (rawBody === null) {
    res.status(400).json({ error: "Missing raw webhook body", code: "MISSING_RAW_BODY" });
    return;
  }

  if (!verifyRazorpayWebhookSignature(rawBody, signature, secret)) {
    console.warn("[RazorpayX Payout Webhook] Invalid signature received");
    res.status(401).json({ error: "Invalid payout webhook signature" });
    return;
  }

  let rawPayload: unknown;
  try {
    rawPayload = Buffer.isBuffer(req.body)
      ? JSON.parse(req.body.toString("utf8"))
      : typeof req.body === "string"
        ? JSON.parse(req.body)
        : req.body;
  } catch {
    res.status(400).json({ error: "Malformed webhook payload" });
    return;
  }
  const parsedPayload = razorpayXPayoutWebhookEnvelopeSchema.safeParse(rawPayload);
  if (!parsedPayload.success) {
    res.status(400).json({ error: "Invalid webhook payload", code: "INVALID_WEBHOOK_PAYLOAD" });
    return;
  }
  const payload = parsedPayload.data as any;

  const event = typeof payload.event === "string" ? payload.event.trim() : "";
  const headerEvtId = req.headers["x-razorpay-event-id"];
  const eventId =
    typeof headerEvtId === "string" && headerEvtId.trim().length > 0
      ? headerEvtId.trim()
      : typeof payload.id === "string" && payload.id.trim().length > 0
        ? payload.id.trim()
        : null;

  if (!eventId || !isSafeDocId(eventId)) {
    res.status(401).json({ error: "Missing or invalid webhook event id" });
    return;
  }

  const auditDocRef = firestore
    .collection("payment_audits")
    .doc(`aud_payout_evt_${eventId}`);

  let claim: "new" | "takeover" | "done" | "inflight";
  try {
    try {
      await auditDocRef.create({
        eventId,
        event,
        claimedAt: Date.now(),
        completedAt: null,
      });
      claim = "new";
    } catch {
      const snap = await auditDocRef.get();
      const data = (snap?.exists ? snap.data() : undefined) as any;
      if (data?.completedAt) {
        claim = "done";
      } else {
        const claimedMs = claimedStampMs(data?.claimedAt);
        // Expired lease takeover is a COMPARE-AND-SWAP: the old read-then-set
        // let two concurrent redeliveries both observe the same dead claim and
        // both take it over, processing the signed event twice (duplicate HIGH
        // alerts / audit writers). Mirror the payments webhook: re-read inside
        // a transaction and only re-stamp when the lease is still the exact
        // stale stamp observed above; the loser sees the winner's fresh stamp
        // and answers "inflight" (500, Razorpay retries).
        if (Date.now() - claimedMs >= CLAIM_TTL_MS) {
          if (typeof (firestore as any)?.runTransaction !== "function") {
            throw new Error("claim takeover requires a transaction-capable datastore");
          }
          claim = await firestore.runTransaction(async (tx: any) => {
            const curSnap = await tx.get(auditDocRef);
            const cur = (curSnap?.exists ? curSnap.data() : undefined) as any;
            if (cur?.completedAt) return "done" as const;
            const curClaimedMs = claimedStampMs(cur?.claimedAt);
            if (
              curClaimedMs !== claimedMs ||
              Date.now() - curClaimedMs < CLAIM_TTL_MS
            ) {
              return "inflight" as const;
            }
            const nowMs = Date.now();
            tx.set(auditDocRef, { claimedAt: nowMs }, { merge: true });
            return "takeover" as const;
          });
        } else {
          claim = "inflight";
        }
      }
    }
  } catch (leaseErr: any) {
    console.warn("[RazorpayX Payout Webhook] claim unavailable:", leaseErr?.message || leaseErr);
    res.status(500).json({ error: "Idempotency check unavailable" });
    return;
  }

  if (claim === "done") {
    res.status(200).json({ status: "already_processed" });
    return;
  }
  if (claim === "inflight") {
    res.status(500).json({ error: "Event is being processed — retry shortly" });
    return;
  }

  try {
    if (!HANDLED_PAYOUT_EVENTS.has(event)) {
      await auditDocRef.set(
        { eventId, event, completedAt: FieldValue.serverTimestamp(), ignored: true },
        { merge: true }
      );
      res.status(200).json({ status: "ignored" });
      return;
    }

    const entity = payload?.payload?.payout?.entity as RazorpayXPayoutEntity | undefined;
    if (!entity || typeof entity !== "object" || typeof entity.id !== "string" || !entity.id.trim()) {
      await firestore.collection("unmatched_payments").doc(`ump_payout_${eventId}`).set(
        {
          eventId,
          event,
          receivedAt: FieldValue.serverTimestamp(),
          status: "needs_review",
          reason: "payout_webhook_missing_entity_id",
        },
        { merge: true }
      );
      await auditDocRef.set(
        { eventId, event, completedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
      res.status(200).json({ status: "parked_missing_entity" });
      return;
    }

    const record = await locatePayoutRecord(firestore, entity);
    if (!record) {
      await captureErrorSnapshot({
        source: "payments",
        severity: "high",
        message: `Unmatched RazorpayX ${event} (${entity.id}, ref=${entity.reference_id || "none"}) — parked for review`,
      }).catch(() => undefined);
      await firestore.collection("unmatched_payments").doc(`ump_payout_${eventId}`).set(
        {
          eventId,
          event,
          razorpayPayoutId: entity.id,
          referenceId: entity.reference_id ?? null,
          amount: typeof entity.amount === "number" ? entity.amount / 100 : null,
          receivedAt: FieldValue.serverTimestamp(),
          status: "needs_review",
          reason: "payout_record_not_found",
        },
        { merge: true }
      );
      await auditDocRef.set(
        { eventId, event, completedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
      res.status(200).json({ status: "parked_unmatched" });
      return;
    }

    // Amount verification (fail closed: never settle a mismatched amount).
    // A processed event without a numeric amount cannot be cross-checked, so
    // park it as a mismatch rather than settling on the signed event alone.
    const gatewayAmountPaise =
      typeof entity.amount === "number" && Number.isFinite(entity.amount)
        ? entity.amount
        : null;
    const entityStatus =
      typeof entity.status === "string" ? entity.status.trim().toLowerCase() : "";
    const isProcessedEvent = event === "payout.processed" || entityStatus === "processed";
    // A TERMINAL record (processed/reversed) never credits the ledger again:
    // a later event without an amount can only be carrying the missing bank
    // UTR, so the amount gate is skipped and the UTR is claimed/persisted by
    // the terminal settle path. A present-but-different amount still parks
    // (including on terminal records), and a missing amount for a NON-terminal
    // record on a processed event remains fail-closed.
    const recordTerminal = record.status === "processed" || record.status === "reversed";
    const amountMismatch =
      gatewayAmountPaise === null
        ? isProcessedEvent && !recordTerminal
        : gatewayAmountPaise !== record.amountPaise;
    if (amountMismatch) {
      if (gatewayAmountPaise !== null) {
        await parkPayoutAmountMismatch({
          firestore,
          parkDocId: `ump_payout_${eventId}`,
          context: event,
          eventId,
          payoutRecord: record,
          razorpayPayoutId: entity.id,
          gatewayAmountPaise,
        });
      } else {
        await captureErrorSnapshot({
          source: "payments",
          severity: "high",
          message: `RazorpayX ${event} amount mismatch for ${record.id}: gateway=missing/non-numeric pa vs record=${record.amountPaise}pa — parked`,
          branchId: record.branchId,
        }).catch(() => undefined);
        await firestore.collection("unmatched_payments").doc(`ump_payout_${eventId}`).set(
          {
            eventId,
            event,
            payoutRecordId: record.id,
            razorpayPayoutId: entity.id,
            gatewayAmountPaise: null,
            expectedAmountPaise: record.amountPaise,
            receivedAt: FieldValue.serverTimestamp(),
            status: "needs_review",
            reason: "payout_amount_mismatch",
          },
          { merge: true }
        );
      }
      await auditDocRef.set(
        { eventId, event, completedAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
      res.status(200).json({ status: "parked_amount_mismatch" });
      return;
    }

    // Only a signed TERMINAL event outranks the entity snapshot. `payout.updated`
    // is deliberately absent: it must not turn an entity that still says
    // `processed` into a failure.
    const statusFromEvent =
      event === "payout.processed"
        ? "processed"
        : event === "payout.reversed"
          ? "reversed"
          : event === "payout.failed" || event === "payout.rejected"
            ? "failed"
            : undefined;

    // A signed terminal event outranks a stale non-terminal entity snapshot;
    // otherwise `payout.failed` with entity.status=queued would re-lock the
    // record as `processing` until a probe happened to free it.
    const updated = await applyGatewayPayoutEntity({
      payoutRecordId: record.id,
      entity,
      source: `webhook:${event}`,
      db: firestore,
      now: Date.now(),
      eventStatus: statusFromEvent,
    });

    await auditDocRef.set(
      {
        eventId,
        event,
        payoutRecordId: record.id,
        razorpayPayoutId: entity.id,
        payoutStatus: updated.status,
        completedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    res.status(200).json({
      status: "ok",
      payoutRecordId: updated.id,
      payoutStatus: updated.status,
    });
  } catch (err: any) {
    console.error("[RazorpayX Payout Webhook] processing failed:", err?.message || err);
    res.status(500).json({ error: "Payout webhook processing failed" });
  }
}
