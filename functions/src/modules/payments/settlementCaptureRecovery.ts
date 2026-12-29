import { db } from "../../core/firebase";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { randomUUID } from "node:crypto";
import { captureErrorSnapshot } from "../../core/errors";
import { withSchedulerLock } from "../../core/schedulerLock";
import { isProviderConfirmedCapture, settlementCaptureStamp, settlementMonthBounds, settlementStatementId } from "../settlements/settlementMath";
import { CAPTURE_REGENERATION, SETTLEMENT_STATEMENTS, SETTLEMENT_VERSIONS, generateSettlementStatement, withSettlementPublicationLock } from "../settlements/settlementService";
import { istMonthKey } from "./monthlyFee";
import { getRazorpayClient } from "./razorpayClient";

export const CAPTURE_ISSUES = "settlement_capture_issues";
export const CAPTURE_RESOLUTIONS = "settlement_capture_resolutions";
/** Refund / late-capture publication jobs, separate from an order capture problem. */
export const SETTLEMENT_CORRECTIONS = "settlement_corrections";
const ALERT_TTL_MS = 86_400_000;
const STALE_AFTER_MS = 7_200_000;
const OPERATION_LEASE_MS = 10 * 60_000;
const PAYMENT_FIELD = "payment.razorpayPaymentId";
const issueFor = (id: string) => db.collection(CAPTURE_ISSUES).doc(id);
const correctionFor = (id: string) => db.collection(SETTLEMENT_CORRECTIONS).doc(id);
const orderFor = (id: string) => db.collection("orders").doc(id);
type Actor = { uid: string; email?: string | null; role?: string };
type Pending = { branchId: string; publicationKey: string; months: string[] };
type Result = { ok: true; regenerationPending?: boolean; monthKey?: string } | { ok: false; code: string; status?: number };
const refusal = (code: string, status?: number): Result => ({ ok: false, code, status });

function createdAtMsOf(order: FirebaseFirestore.DocumentData): number {
  const value = order.createdAt;
  const raw = typeof value?.toMillis === "function" ? value.toMillis()
    : typeof value === "number" ? value
    : typeof value === "string" ? Date.parse(value) : NaN;
  const parsed = Number.isFinite(raw) ? raw : typeof order.placedAt === "string" ? Date.parse(order.placedAt) : NaN;
  // Firestore Timestamp.toMillis() may carry sub-millisecond precision. Round
  // up so an integer operator-entered time cannot precede actual creation.
  const ms = Math.ceil(parsed);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : NaN;
}

function paymentIdOf(order: FirebaseFirestore.DocumentData | undefined): string | null {
  const nested = order?.payment?.razorpayPaymentId;
  const legacy = order?.[PAYMENT_FIELD];
  if (nested && legacy && nested !== legacy) return null;
  const id = nested || legacy;
  return typeof id === "string" && /^pay_[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

async function isBound(id: string, paymentId: string, tx?: FirebaseFirestore.Transaction): Promise<boolean> {
  const orders = db.collection("orders");
  const queries = [PAYMENT_FIELD, new FieldPath(PAYMENT_FIELD)].map(path => orders.where(path, "==", paymentId).limit(2));
  const matches = await Promise.all(queries.map(q => tx ? tx.get(q) : q.get()));
  const ids = new Set(matches.flatMap(s => s.docs.map(d => d.id)));
  return ids.size === 1 && ids.has(id);
}

async function fetchPayment(id: string) {
  try { return await getRazorpayClient().payments.fetch(id); }
  catch (err) { console.warn("[Capture Recovery] provider read failed", err instanceof Error ? err.name : "unknown"); return null; }
}
const isCaptured = (provider: any, id: string) => provider?.id === id && provider.status === "captured" && provider.captured === true;
const providerCreatedMs = (provider: any) => typeof provider?.created_at === "number" && Number.isSafeInteger(provider.created_at * 1000) && provider.created_at > 0
  ? provider.created_at * 1000 : null;
const due = (previous: unknown, now: number) => typeof previous !== "number" || now - previous >= ALERT_TTL_MS;

/**
 * Sends the alert FIRST and only then stamps `lastAlertedAtMs`.
 *
 * Callers must not stamp inside their transaction before calling this: a stamp
 * written before the send survived a failed delivery and suppressed the alert
 * for the whole TTL. On success the issue is stamped (transactionally, and
 * only while it is still the same open/conflict issue); on failure the
 * pre-send value is restored (deleted when there was none), so the next
 * sweep/webhook is due again immediately. Never throws: a lost alert channel
 * must not reject an otherwise-settled delivery.
 */
export async function deliverCaptureRecoveryAlert(orderId: string, snapshotId: string): Promise<boolean> {
  const ref = issueFor(orderId);
  let previousAlertedAtMs: unknown;
  try { previousAlertedAtMs = (await ref.get()).data()?.lastAlertedAtMs; } catch { previousAlertedAtMs = undefined; }
  let delivered = false;
  try {
    await captureErrorSnapshot({ source: "payments", severity: "high", orderId, message: `Capture recovery needs review: ${snapshotId}` }, { snapshotId, requireAlertDelivery: true });
    delivered = true;
  } catch (err) {
    console.warn("[Capture Recovery] alert delivery failed:", err instanceof Error ? err.message : "Unknown error");
  }
  try {
    await db.runTransaction(async tx => {
      const issue = (await tx.get(ref)).data();
      if (!issue || (issue.status !== "open" && issue.status !== "conflict")) return;
      if (snapshotId.startsWith("capture-month-conflict-") && issue.conflict?.snapshotId !== snapshotId) return;
      if (delivered) {
        tx.set(ref, { lastAlertedAtMs: Date.now() }, { merge: true });
      } else if (issue.lastAlertedAtMs === previousAlertedAtMs ||
          (typeof issue.lastAlertedAtMs !== "number" && typeof previousAlertedAtMs !== "number")) {
        // Reset to the pre-send value (delete when there was none) — but only
        // if no concurrent successful send has stamped in the meantime.
        tx.set(ref, { lastAlertedAtMs: typeof previousAlertedAtMs === "number" ? previousAlertedAtMs : FieldValue.delete() }, { merge: true });
      }
    });
  } catch (err) {
    console.warn("[Capture Recovery] alert stamp update failed:", err instanceof Error ? err.message : "Unknown error");
  }
  return delivered;
}

/** Called only from the signed webhook's fresh-read transaction. */
export async function repairSettlementCaptureInTx(tx: FirebaseFirestore.Transaction, order: FirebaseFirestore.DocumentSnapshot, paymentId: string, atMs: number): Promise<string | null> {
  const data = order.data();
  if (!data || paymentIdOf(data) !== paymentId) return null;
  const ref = issueFor(order.id);
  const issue = (await tx.get(ref)).data();
  if (isProviderConfirmedCapture(data)) {
    if (issue?.status === "open") tx.update(ref, { status: "resolved", closedAtMs: Date.now(), closedBy: "provider_webhook" });
    return null;
  }
  const manual = data.settlementCaptureState === "confirmed_manual";
  const heldAtMs = data.settlementEffectiveAtMs;
  const webhookMonthKey = istMonthKey(atMs);
  const manualMonthKey = manual && Number.isSafeInteger(heldAtMs) && heldAtMs > 0 ? istMonthKey(heldAtMs) : null;
  if (manual && !manualMonthKey) return null;
  if (manualMonthKey && manualMonthKey !== webhookMonthKey) {
    const snapshotId = `capture-month-conflict-${order.id}-${paymentId}`;
    if (issue?.status === "resolved" && issue?.conflict?.snapshotId === snapshotId) return null;
    const first = issue?.conflict?.snapshotId !== snapshotId;
    const now = Date.now();
    if (!first && !due(issue?.lastAlertedAtMs, now)) return null;
    // No `lastAlertedAtMs` here: the caller sends first (deliverCaptureRecoveryAlert)
    // and stamps only on success, so a failed send stays due on the next webhook.
    tx.set(ref, {
      orderId: order.id, paymentId, status: "conflict", firstConflictAtMs: first ? now : issue?.firstConflictAtMs ?? now,
      ...(first ? { conflict: { snapshotId, paymentId, manualAtMs: heldAtMs, webhookAtMs: atMs, manualMonthKey, webhookMonthKey } } : {}),
    }, { merge: true });
    return snapshotId;
  }
  // Only an active conflict requires admin reconciliation. A resolved
  // cross-month duplicate returned above; a same-month event may still upgrade.
  if (issue?.status === "conflict") return null;
  // The month's statement may already be issued: any state that was not
  // already counted (pending/unknown/not_captured) must queue a regeneration,
  // not only the explicit not_captured case.
  if (
    data.settlementCaptureState !== "confirmed" &&
    data.settlementCaptureState !== "confirmed_manual"
  ) {
    await queueMonthCorrectionInTx(tx, order.id, data.branchId, atMs, "late-capture");
  }
  tx.set(order.ref, settlementCaptureStamp(atMs), { merge: true });
  if (issue?.status === "open") tx.update(ref, { status: "resolved", closedAtMs: Date.now(), closedBy: "provider_webhook" });
  return null;
}

export async function resolveCaptureManually(input: {
  orderId: string; paymentId: string; capturedAtMs: number; istMonthKey?: string; reason: string; caller: Actor;
}): Promise<Result> {
  const { orderId, paymentId, capturedAtMs, reason, caller } = input;
  const now = Date.now();
  if (!Number.isSafeInteger(capturedAtMs) || capturedAtMs <= 0 || capturedAtMs > now) return refusal("invalid_time");
  const monthKey = istMonthKey(capturedAtMs);
  if (input.istMonthKey !== undefined && input.istMonthKey !== monthKey) return refusal("invalid_month");
  const ref = orderFor(orderId);
  const issueRef = issueFor(orderId);
  const validate = (order: FirebaseFirestore.DocumentData | undefined): string | null => {
    if (order?.paymentChannel !== "razorpay") return "not_online";
    if (paymentIdOf(order) !== paymentId) return "payment_mismatch";
    if (isProviderConfirmedCapture(order) || order.settlementCaptureState === "confirmed_manual") return "already_resolved";
    const created = createdAtMsOf(order);
    return !Number.isFinite(created) || capturedAtMs < created ? "before_creation" : null;
  };
  const invalid = validate((await ref.get()).data());
  if (invalid) return refusal(invalid);
  if (!(await isBound(orderId, paymentId))) return refusal("ambiguous_payment");
  const provider = await fetchPayment(paymentId);
  if (!provider) return refusal("fetch_failed", 503);
  if (!isCaptured(provider, paymentId)) return refusal("not_captured");
  const authorizedAt = providerCreatedMs(provider);
  if (authorizedAt === null || capturedAtMs < authorizedAt) return refusal("before_authorisation");
  return db.runTransaction(async tx => {
    const fresh = (await tx.get(ref)).data();
    const check = validate(fresh);
    if (check) return refusal(check);
    if (!(await isBound(orderId, paymentId, tx))) return refusal("ambiguous_payment");
    const issue = (await tx.get(issueRef)).data();
    if (issue?.status === "conflict") return refusal("already_resolved");
    const version = (Number(fresh?.settlementResolutionVersion) || 0) + 1;
    const resolution = { uid: caller.uid, email: caller.email ?? null, atMs: now, reason, providerStatus: "captured", providerCreatedAtMs: authorizedAt, istMonthKey: monthKey };
    // Reads before writes: the correction marker lookup must run before the
    // order update. A manual resolution moves real money into a month whose
    // statement may already be paid.
    await queueMonthCorrectionInTx(tx, orderId, fresh!.branchId, capturedAtMs, "late-capture");
    tx.update(ref, { settlementCaptureState: "confirmed_manual", settlementCaptureUnresolved: false, settlementEffectiveAtMs: capturedAtMs,
      settlementCreatedAtMs: createdAtMsOf(fresh!), settlementResolutionVersion: version, settlementResolution: resolution });
    tx.create(db.collection(CAPTURE_RESOLUTIONS).doc(`${orderId}_${version}`), { orderId, paymentId, capturedAtMs, ...resolution });
    tx.set(issueRef, { orderId, paymentId, status: "resolved", closedAtMs: now, closedBy: caller.uid }, { merge: true });
    return { ok: true, monthKey };
  });
}

/** No provider mutation: only independently verified noncapture evidence can close an unresolved row. */
export async function resolveCaptureNotCaptured(input: {
  orderId: string; paymentId: string; reason: string; caller: Actor;
}): Promise<Result> {
  const { orderId, paymentId, reason, caller } = input;
  const ref = orderFor(orderId);
  const issueRef = issueFor(orderId);
  const eligible = (order: FirebaseFirestore.DocumentData | undefined) =>
    order?.paymentChannel === "razorpay" && order.settlementCaptureUnresolved === true &&
    paymentIdOf(order) === paymentId && !["confirmed", "confirmed_manual"].includes(order.settlementCaptureState);
  if (!eligible((await ref.get()).data()) || !(await isBound(orderId, paymentId))) return refusal("unresolved_payment_required");
  const provider = await fetchPayment(paymentId);
  if (!provider) return refusal("fetch_failed", 503);
  const now = Date.now();
  const created = providerCreatedMs(provider);
  // An authorization may still be captured. A newly created payment may still
  // complete. Do not infer failure from unknown/missing provider fields.
  if (provider.id !== paymentId || provider.captured !== false ||
      !(provider.status === "failed" || (provider.status === "created" && created !== null && created <= now - STALE_AFTER_MS))) {
    return refusal("not_proven_uncaptured");
  }
  return db.runTransaction(async tx => {
    const fresh = (await tx.get(ref)).data();
    const issue = (await tx.get(issueRef)).data();
    if (!eligible(fresh) || issue?.status === "conflict" || !(await isBound(orderId, paymentId, tx))) return refusal("unresolved_payment_required");
    const version = (Number(fresh?.settlementResolutionVersion) || 0) + 1;
    const resolution = { uid: caller.uid, email: caller.email ?? null, atMs: now, reason,
      providerStatus: provider.status, providerCaptured: false, providerCreatedAtMs: created, decision: "not_captured" };
    tx.update(ref, { settlementCaptureState: "not_captured", settlementCaptureUnresolved: false,
      settlementEffectiveAtMs: FieldValue.delete(), settlementResolutionVersion: version, settlementResolution: resolution });
    tx.create(db.collection(CAPTURE_RESOLUTIONS).doc(`${orderId}_${version}`), { orderId, paymentId, branchId: fresh?.branchId ?? null, ...resolution });
    tx.set(issueRef, { orderId, paymentId, status: "resolved", closedAtMs: now, closedBy: caller.uid,
      providerStatus: provider.status, providerCaptured: false }, { merge: true });
    return { ok: true };
  });
}

const monthMarker = (branchId: string, month: string) => db.collection(CAPTURE_REGENERATION).doc(`${branchId}_${month}`);
const withOrderLock = <T>(id: string, fn: () => Promise<T>) => withSchedulerLock(`settlement-capture-${id}`, OPERATION_LEASE_MS, fn, "strict-operation");

/** Writes only: the money change AND its publication job commit atomically with no extra read. */
async function queueMonthCorrectionInTx(tx: FirebaseFirestore.Transaction, orderId: string, branchId: unknown, atMs: unknown, kind: "refund" | "late-capture") {
  if (typeof branchId !== "string" || !branchId || branchId.includes("/") || typeof atMs !== "number" || !Number.isSafeInteger(atMs) || atMs <= 0) return;
  const monthKey = istMonthKey(atMs);
  if (settlementMonthBounds(monthKey).endMs > Date.now()) return;
  const marker = monthMarker(branchId, monthKey);
  const jobId = `${kind}-${randomUUID()}`;
  // Unique job ids in a recursively-merged `pending` map: additive, so a refund
  // never replaces a capture job or another in-flight correction, and the caller
  // may already have written in this transaction (no read-after-write).
  tx.set(marker, { branchId, monthKey, pending: { [jobId]: `settlement-correction:${jobId}` } }, { merge: true });
  tx.set(correctionFor(jobId), { orderId, kind, branchId, monthKey, regenerationPending: true,
    pendingRegeneration: { branchId, publicationKey: `settlement-correction:${jobId}`, months: [monthKey] } });
}

export async function queueRefundCorrectionInTx(tx: FirebaseFirestore.Transaction, orderId: string,
  order: FirebaseFirestore.DocumentData, refundId: string, next: Record<string, number>) {
  if (order.paymentChannel !== "razorpay" || !refundId || (order.settlementProcessedRefunds?.[refundId] ?? 0) === (next[refundId] ?? 0)) return;
  await queueMonthCorrectionInTx(tx, orderId, order.branchId, order.settlementEffectiveAtMs, "refund");
}

/**
 * Counter-UPI till returns move money back to the customer with NO gateway
 * refund: they are recorded on the ORDER receipts (`refundedTotalPaise` /
 * `refundLedger`), never in `settlementProcessedRefunds`, so the gateway helper
 * above refuses them on channel. Settlement maths still pro-rates the counter
 * commission base and the recovered courier fee by `refundedPaiseOf`, so a
 * return recorded after the settlement month's statement was generated leaves
 * the branch paying commission + GST on money it already handed back until a
 * manual regeneration. Request the SAME closed-month correction a gateway
 * refund does; the regeneration recomputes the month from the order receipts,
 * so the amount is derived from truth rather than copied onto the job.
 *
 * Write-only (no reads), so it is safe inside the counter-return transaction.
 * The caller must invoke it only on the forward path AFTER its replay checks:
 * a replayed return writes nothing, so the random job id is never queued a
 * second time for the same return. A no-op when the order has no settlement
 * instant or the month is still open (queueMonthCorrectionInTx's guards).
 */
export async function queueCounterReturnCorrectionInTx(tx: FirebaseFirestore.Transaction, orderId: string,
  order: FirebaseFirestore.DocumentData, refundId: string) {
  if (!refundId) return;
  await queueMonthCorrectionInTx(tx, orderId, order.branchId, order.settlementEffectiveAtMs, "refund");
}

/**
 * A delivered-COD cash hand-back reduces the same receipt fields read by
 * settlementMath, so a closed month needs the same regeneration. Call only on
 * the forward path inside the return transaction (replays write nothing).
 */
export async function queueCodCashReturnCorrectionInTx(tx: FirebaseFirestore.Transaction, orderId: string,
  order: FirebaseFirestore.DocumentData, refundId: string) {
  if (!refundId) return;
  await queueMonthCorrectionInTx(tx, orderId, order.branchId, order.settlementEffectiveAtMs, "refund");
}

/**
 * Requires the order lock. The statement itself is the durable publication receipt.
 *
 * `caller` is the human who asked for this regeneration (the retry route, which
 * has already asserted a brand role). When present it — not the synthetic
 * publication key — becomes the generating actor on the statement and its
 * settlement audit row, and a capture-resolution audit row naming the actor,
 * order and job is committed atomically with the pending-marker clearance, so
 * a checkpoint failure leaves no orphan audit and a replay writes none twice.
 * The scheduler sweep passes no caller and keeps the synthetic actor.
 */
async function finishPending(orderId: string, caller?: Actor | null): Promise<boolean> {
  const issueRef = issueFor(orderId);
  const correctionRef = correctionFor(orderId);
  const jobRef = (await issueRef.get()).exists ? issueRef : correctionRef;
  const jobData = (await jobRef.get()).data();
  const pending = jobData?.pendingRegeneration as Pending | undefined;
  if (!pending) return false;
  const actualOrderId = typeof jobData?.orderId === "string" && jobData.orderId ? jobData.orderId : orderId;
  let remaining = [...pending.months];
  for (const month of pending.months) {
    try {
      const lock = await withSettlementPublicationLock(pending.branchId, month, async () => {
        let statementRegenerated = false;
        let publishedStatementId: string | null = null;
        // Dedup key: legacy statements carry the key in generatedBy; statements
        // regenerated for a human caller carry it in capturePublicationKey
        // (patched on below) so generatedBy can name the human.
        const [byGeneratedBy, byPublicationKey] = await Promise.all([
          db.collection(SETTLEMENT_STATEMENTS).where("generatedBy", "==", pending.publicationKey).limit(2).get(),
          db.collection(SETTLEMENT_STATEMENTS).where("capturePublicationKey", "==", pending.publicationKey).limit(2).get(),
        ]);
        const published = [...byGeneratedBy.docs, ...byPublicationKey.docs]
          .find(d => d.data().branchId === pending.branchId && d.data().monthKey === month);
        if (published) {
          publishedStatementId = published.id;
        } else {
          // Durable publication claim BEFORE generating. The statement's own
          // transaction (in settlementService) cannot carry our receipt, and
          // the post-generation capturePublicationKey patch is a second,
          // non-atomic write: a crash/failure between the two left no usable
          // receipt (a human caller's generatedBy never matches the dedup
          // query), so a retry regenerated a duplicate version. Claiming the
          // next version id on the job first — under this publication lock, so
          // `latestVersion` cannot move — lets a retry adopt that exact
          // statement instead of generating another.
          const freshJob = (await jobRef.get()).data();
          const claim = freshJob?.publicationClaims?.[month];
          if (typeof claim?.statementId === "string" && claim.statementId && !claim.statementId.includes("/")
            && claim.publicationKey === pending.publicationKey && claim.branchId === pending.branchId && claim.monthKey === month) {
            const claimed = await db.collection(SETTLEMENT_STATEMENTS).doc(claim.statementId).get();
            const claimedData = claimed.data();
            if (claimed.exists && claimedData?.branchId === pending.branchId && claimedData?.monthKey === month
              && (!claimedData.capturePublicationKey || claimedData.capturePublicationKey === pending.publicationKey)) {
              publishedStatementId = claim.statementId;
            }
          }
          if (!publishedStatementId) {
            const claimedStatementId = await db.runTransaction(async tx => {
              const jobSnap = await tx.get(jobRef);
              const jobNow = jobSnap.data();
              const currentPending = jobNow?.pendingRegeneration as Pending | undefined;
              if (currentPending?.publicationKey !== pending.publicationKey || !currentPending.months.includes(month)) return null;
              const versionsSnap = await tx.get(db.collection(SETTLEMENT_VERSIONS).doc(`${pending.branchId}_${month}`));
              const expectedVersion = Math.max(0, Number(versionsSnap.data()?.latestVersion) || 0) + 1;
              const statementId = settlementStatementId(pending.branchId, month, expectedVersion);
              const claims = jobNow?.publicationClaims && typeof jobNow.publicationClaims === "object" ? jobNow.publicationClaims : {};
              tx.set(jobRef, { publicationClaims: { ...claims, [month]: { publicationKey: pending.publicationKey, branchId: pending.branchId, monthKey: month, statementId } } }, { merge: true });
              return statementId;
            });
            if (!claimedStatementId) throw new Error("Regeneration job changed before publication claim");
            const statement = await generateSettlementStatement({ branchId: pending.branchId, monthKey: month,
              caller: caller?.uid
                ? { uid: caller.uid, email: caller.email ?? null, role: caller.role ?? "brand_owner" }
                : { uid: pending.publicationKey, role: "brand_owner" }, source: "on_demand" });
            statementRegenerated = !!statement;
            if (statement?.id) {
              publishedStatementId = statement.id;
              await db.collection(SETTLEMENT_STATEMENTS).doc(statement.id)
                .set({ capturePublicationKey: pending.publicationKey }, { merge: true });
            }
          }
        }
        const marker = monthMarker(pending.branchId, month);
        await db.runTransaction(async tx => {
          const jobSnap = await tx.get(jobRef);
          const current = jobSnap.data()?.pendingRegeneration as Pending | undefined;
          const active = (await tx.get(marker)).data();
          const publishedSnap = publishedStatementId
            ? await tx.get(db.collection(SETTLEMENT_STATEMENTS).doc(publishedStatementId)) : null;
          if (current?.publicationKey !== pending.publicationKey || !current.months.includes(month)) return;
          if (active?.pending?.[orderId] !== pending.publicationKey) throw new Error("Regeneration marker identity changed");
          const months = current.months.filter(m => m !== month);
          const jobs = { ...active.pending };
          delete jobs[orderId];
          if (Object.keys(jobs).length) tx.update(marker, { pending: jobs });
          else tx.delete(marker);
          const claims = { ...(jobSnap.data()?.publicationClaims ?? {}) };
          const hadClaim = month in claims;
          delete claims[month];
          tx.update(jobRef, { pendingRegeneration: months.length ? { ...current, months } : FieldValue.delete(), regenerationPending: months.length > 0,
            ...(hadClaim ? { publicationClaims: Object.keys(claims).length ? claims : FieldValue.delete() } : {}) });
          // Receipt committed atomically with the clearance (and the human
          // audit below): the immediate patch above is only a fast path, this
          // is the durable one an adopted statement relies on.
          if (publishedStatementId && publishedSnap?.exists) {
            tx.set(db.collection(SETTLEMENT_STATEMENTS).doc(publishedStatementId), { capturePublicationKey: pending.publicationKey }, { merge: true });
          }
          if (caller?.uid) {
            tx.set(db.collection(CAPTURE_RESOLUTIONS).doc(`retry-${pending.publicationKey}-${month}-${caller.uid}`), {
              orderId: actualOrderId, jobId: orderId, branchId: pending.branchId, monthKey: month,
              publicationKey: pending.publicationKey, statementRegenerated,
              uid: caller.uid, email: caller.email ?? null,
              actorUid: caller.uid, actorEmail: caller.email ?? null,
              actor: { uid: caller.uid, email: caller.email ?? null },
              action: "retry_capture_regeneration", event: "retry_capture_regeneration",
              atMs: Date.now(),
            });
          }
        });
      });
      if (lock.ran) remaining = remaining.filter(m => m !== month);
    } catch (err) {
      console.warn("[Capture Recovery] regeneration remains pending", orderId, month, err instanceof Error ? err.message : "Unknown error");
    }
  }
  return remaining.length > 0;
}

export async function retryCaptureRegeneration(
  orderIdOrInput: string | { orderId: string; caller?: Actor | null },
  callerOrOptions?: Actor | { caller?: Actor | null } | null,
): Promise<Result> {
  const orderId = typeof orderIdOrInput === "string" ? orderIdOrInput : orderIdOrInput?.orderId;
  if (typeof orderId !== "string" || !orderId) return refusal("invalid_request", 400);
  const nested = callerOrOptions && typeof callerOrOptions === "object" && "caller" in callerOrOptions
    ? callerOrOptions.caller : callerOrOptions;
  const caller = (nested as Actor | null | undefined) ??
    (typeof orderIdOrInput !== "string" ? orderIdOrInput.caller : undefined) ?? undefined;
  const lock = await withOrderLock(orderId, async () => ({ ok: true as const, regenerationPending: await finishPending(orderId, caller) }));
  return lock.result ?? refusal("lock_busy", 409);
}

export async function reconcileCaptureMonth(input: { orderId: string; keepMonth: string; reason: string; caller: Actor }): Promise<Result> {
  const { orderId, keepMonth, reason, caller } = input;
  const issueRef = issueFor(orderId);
  // Validate before taking a lease so a third-month refusal does not write.
  const initial = (await issueRef.get()).data();
  const conflict = initial?.conflict;
  if (!conflict) return refusal("no_conflict");
  if (keepMonth !== conflict.manualMonthKey && keepMonth !== conflict.webhookMonthKey) return refusal("invalid_month");
  const lock = await withOrderLock(orderId, async (): Promise<Result> => {
    const issue = (await issueRef.get()).data();
    if (issue?.status === "resolved") return issue.keepMonth === keepMonth
      ? { ok: true, regenerationPending: await finishPending(orderId) } : refusal("already_resolved", 409);
    if (issue?.status !== "conflict" || issue.conflict?.snapshotId !== conflict.snapshotId) return refusal("no_conflict");
    const paymentId = conflict.paymentId;
    const ref = orderFor(orderId);
    if (typeof paymentId !== "string" || paymentIdOf((await ref.get()).data()) !== paymentId || !(await isBound(orderId, paymentId))) return refusal("ambiguous_payment");
    const provider = await fetchPayment(paymentId);
    if (!provider) return refusal("fetch_failed", 503);
    if (!isCaptured(provider, paymentId)) return refusal("not_captured");
    const now = Date.now();
    const committed = await db.runTransaction(async (tx): Promise<Result> => {
      const freshIssue = (await tx.get(issueRef)).data();
      const fresh = (await tx.get(ref)).data();
      if (freshIssue?.status !== "conflict" || freshIssue.conflict?.snapshotId !== conflict.snapshotId) return refusal("no_conflict");
      if (!fresh || fresh.paymentChannel !== "razorpay" || paymentIdOf(fresh) !== paymentId || !(await isBound(orderId, paymentId, tx))) return refusal("ambiguous_payment");
      const held = fresh.settlementEffectiveAtMs;
      const branchId = fresh.branchId;
      if (fresh.settlementCaptureState !== "confirmed_manual" || held !== conflict.manualAtMs || !Number.isSafeInteger(held) || istMonthKey(held) !== conflict.manualMonthKey || typeof branchId !== "string" || !branchId || branchId.includes("/")) return refusal("stale_conflict", 409);
      const move = keepMonth !== conflict.manualMonthKey;
      const chosenAt = move ? conflict.webhookAtMs : held;
      if (!Number.isSafeInteger(chosenAt) || chosenAt <= 0 || istMonthKey(chosenAt) !== keepMonth) return refusal("invalid_instant");
      const months = move ? [conflict.manualMonthKey, conflict.webhookMonthKey].filter(month => settlementMonthBounds(month).endMs <= now) : [];
      const publicationKey = `capture-reconciliation:${conflict.snapshotId}`;
      const markers = months.map(month => monthMarker(branchId, month));
      const activeMarkers = await Promise.all(markers.map(marker => tx.get(marker)));
      if (move) tx.update(ref, settlementCaptureStamp(chosenAt));
      for (const [i, marker] of markers.entries()) {
        tx.set(marker, { branchId, monthKey: months[i], pending: { ...activeMarkers[i].data()?.pending, [orderId]: publicationKey } });
      }
      tx.update(issueRef, { status: "resolved", closedAtMs: now, closedBy: caller.uid, keepMonth,
        ...(months.length ? { pendingRegeneration: { branchId, publicationKey, months }, regenerationPending: true } : {}) });
      tx.create(db.collection(CAPTURE_RESOLUTIONS).doc(conflict.snapshotId), { orderId, paymentId, branchId,
        keepMonth, chosenAtMs: chosenAt, manualMonthKey: conflict.manualMonthKey, webhookMonthKey: conflict.webhookMonthKey,
        uid: caller.uid, email: caller.email ?? null, reason, atMs: now, providerStatus: "captured", moved: move });
      return { ok: true };
    });
    return committed.ok ? { ok: true, regenerationPending: await finishPending(orderId) } : committed;
  });
  return lock.result ?? refusal("lock_busy", 409);
}

export async function listCaptureIssues(): Promise<{
  issues: Array<Record<string, any>>;
  /** True when a lane hit its page bound: more open issues exist than shown. */
  truncated: boolean;
  truncatedCount: number;
}> {
  const col = db.collection(CAPTURE_ISSUES);
  const pages = await Promise.all(
    [col.where("status", "==", "open"), col.where("status", "==", "conflict"), col.where("regenerationPending", "==", true)]
      .map((q) => q.limit(200).get())
  );
  // One document can satisfy more than one lane (open AND regeneration
  // pending), so dedupe by id before flattening (duplicate React keys too).
  const byId = new Map<string, Record<string, any>>();
  for (const page of pages) {
    for (const doc of page.docs) byId.set(doc.id, { id: doc.id, ...doc.data() });
  }
  const truncated = pages.some((page) => page.docs.length >= 200);
  return { issues: [...byId.values()], truncated, truncatedCount: byId.size };
}

export interface CaptureRecoverySweepSummary {
  /** True when the sweep stopped early on its wall-clock budget or the hard page cap. */
  budgetExhausted: boolean;
  /** Known items left unprocessed in the current lane/page when stopping early. */
  deferred: number;
  /** Cursor pages read from the unresolved-orders lane. */
  pagesScanned: number;
  /** Retry / correction jobs attempted before stopping. */
  retriesAttempted: number;
}

export async function runCaptureRecoverySweep(now = Date.now()): Promise<CaptureRecoverySweepSummary> {
  const startedAt = Date.now();
  const BUDGET_MS = 240_000;
  const PAGE_SIZE = 50;
  const MAX_PAGES = 5;
  const overBudget = () => Date.now() - startedAt > BUDGET_MS;

  let budgetExhausted = false;
  let deferred = 0;
  let pagesScanned = 0;
  let retriesAttempted = 0;

  const retries = await db.collection(CAPTURE_ISSUES).where("regenerationPending", "==", true).limit(50).get();
  for (let i = 0; i < retries.docs.length; i += 1) {
    if (overBudget()) {
      budgetExhausted = true;
      deferred += retries.docs.length - i;
      break;
    }
    const issue = retries.docs[i];
    retriesAttempted += 1;
    await retryCaptureRegeneration(issue.id).catch(err => console.warn("[Capture Recovery] retry failed", issue.id, err));
  }

  const corrections = await db.collection(SETTLEMENT_CORRECTIONS).where("regenerationPending", "==", true).limit(50).get();
  for (let i = 0; i < corrections.docs.length; i += 1) {
    if (overBudget()) {
      budgetExhausted = true;
      deferred += corrections.docs.length - i;
      break;
    }
    const job = corrections.docs[i];
    retriesAttempted += 1;
    await retryCaptureRegeneration(job.id).catch(err => console.warn("[Capture Recovery] correction retry failed", job.id, err));
  }

  const query = db.collection("orders").where("paymentChannel", "==", "razorpay").where("settlementCaptureUnresolved", "==", true).orderBy("createdAt").limit(PAGE_SIZE);
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  do {
    if (overBudget()) {
      budgetExhausted = true;
      break;
    }
    const page = await (cursor ? query.startAfter(cursor) : query).get();
    pagesScanned += 1;
    let stoppedMidPage = false;
    for (let i = 0; i < page.docs.length; i += 1) {
      if (overBudget()) {
        budgetExhausted = true;
        deferred += page.docs.length - i;
        stoppedMidPage = true;
        break;
      }
      const doc = page.docs[i];
      try {
        const order = doc.data();
        const created = createdAtMsOf(order);
        const paymentId = paymentIdOf(order);
        if (!paymentId || !Number.isFinite(created) || created >= now - STALE_AFTER_MS || isProviderConfirmedCapture(order) || order.settlementCaptureState === "confirmed_manual") continue;
        const provider = await fetchPayment(paymentId);
        if (!provider || provider.id !== paymentId) continue;
        const issueRef = issueFor(doc.id);
        const alert = await db.runTransaction(async tx => {
          const fresh = (await tx.get(doc.ref)).data();
          const issue = (await tx.get(issueRef)).data();
          if (!fresh || fresh.paymentChannel !== "razorpay" || fresh.settlementCaptureUnresolved !== true || paymentIdOf(fresh) !== paymentId || isProviderConfirmedCapture(fresh) || fresh.settlementCaptureState === "confirmed_manual" || (issue && issue.status !== "open")) return false;
          const dispatch = due(issue?.lastAlertedAtMs, now);
          // No `lastAlertedAtMs` here either: it is stamped after a successful
          // send by deliverCaptureRecoveryAlert, and left/reset on failure.
          tx.set(issueRef, { orderId: doc.id, paymentId, providerStatus: String(provider.status ?? ""), providerCaptured: provider.captured === true,
            providerCreatedAtMs: providerCreatedMs(provider), firstSeenAtMs: issue?.firstSeenAtMs ?? now, lastSeenAtMs: now,
            createdMonthKey: istMonthKey(created), attempts: (Number(issue?.attempts) || 0) + 1, status: "open" }, { merge: true });
          return dispatch;
        });
        if (alert) await deliverCaptureRecoveryAlert(doc.id, `capture-recovery-issue-${doc.id}`);
      } catch (err) { console.warn("[Capture Recovery] issue check failed", doc.id, err); }
    }
    if (stoppedMidPage) break;
    cursor = page.docs.length === PAGE_SIZE ? page.docs[PAGE_SIZE - 1] : undefined;
    if (cursor && pagesScanned >= MAX_PAGES) {
      budgetExhausted = true;
      console.warn(`[Capture Recovery] sweep page cap reached (${MAX_PAGES} pages x ${PAGE_SIZE}); remaining issues resume next tick`);
      break;
    }
  } while (cursor);

  return { budgetExhausted, deferred, pagesScanned, retriesAttempted };
}
