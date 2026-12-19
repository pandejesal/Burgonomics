# BURGONOMICS — Razorpay Payments (Layer 3 Constraint)

> **Reference Specification**: Razorpay server-order creation with authoritative server-side pricing, HMAC payment/webhook signature verification, refund handling, and India-compliant payment audit trails.
>
> **Current settlement model (2026-11-30, confirmed 2026-12-06):** all online
> money is collected centrally by Panchtatva Foods; the brand retains 5% of
> pre-GST net food plus 18% GST on the commission and the customer-paid courier
> fee, and pays the remainder to the franchise via month-end statement. Per-order
> Razorpay Route transfers and the flat monthly fee are retired. Sections §0
> (RZ1–RZ4), §1 (order creation / split fields) and §2–§3 (confirmation and
> Route splits) below are dated records of the retired split design and are
> **superseded** by `backend_upgrade_spec.md` §3.1; refund handling (§4) remains
> live, except its transfer-reversal bullets, which are legacy/no-op now that
> per-order Route transfers are retired (the code sends `reverse_all` only when
> a transfer exists to reverse). Where an old clause is kept as evidence, it is
> labelled historical.

---

## 0. Research Decisions & Design Constraints (locked — gap review)

> Grounding: Razorpay order/payment creation, Route transfers, refunds, and transfer reversals are verified against the current Razorpay API docs (Create Order, Create Normal Refund incl. idempotent request, Refund Payments & Reverse Transfer, Reverse a Transfer). Key confirmed semantics: refunds may only be issued on payments in the **`captured`** state; refund **idempotency** is supported via the `X-Refund-Idempotency` request header (a stable, ≥10-char key; a retry with a different body is rejected `BAD_REQUEST`, an in-flight same-key request returns `409`); `reverse_all: true` recovers the linked-account transfer before refunding, and is valid for both **full refunds** and **partial refunds when the payment was transferred to a SINGLE linked account** (our case — one branch account per order) — for multi-account partial refunds Razorpay requires explicit per-transfer reversals instead.

- **RZ1 — `orderId` MUST be embedded in the payment order `notes`** at creation (`createPaymentOrder`), alongside the existing `branchId`/`customerId`/`orderType`/split fields. ~~Today `razorpay.service.ts:64-70` omits it, so `handleRazorpayWebhook` reads `paymentEntity.notes.orderId` as `undefined` and the `payment.captured` handler **silently no-ops** (`if (orderId)` is false). The reliable, server-side confirmation channel is currently dead; the only working confirm is the client-called `verifyPayment`, which is lost when a user force-closes the browser after the Pay modal.~~ **IMPLEMENTED — re-verified 2026-10-19:** `notes.orderId` is sent at `razorpay.service.ts:539-546`, the webhook resolves the order from it, and the webhook is the authoritative confirm channel. Do not re-open this as a gap; the earlier "silently no-ops" state is closed.
- **RZ2 — Webhook `payment.captured` is the AUTHORITATIVE confirmation; `verifyPayment` becomes an idempotent confirmation shim.** Both channels may now fire for one payment, and neither has a shared dedup guard today: `attemptRouteTransfer` (`razorpay.service.ts:121`) has no "already transferred" check, and both paths set `status: "accepted"`. Without reconciliation, a browser-killed session + re-open can double-fire the Route transfer (real money movement) and/or double-push KOT. Locked design: the webhook performs the Route transfer + status flip + delivery-OTP generation as source of truth; `verifyPayment` first checks the order state (already `accepted`/transferred ⇒ no-op) and otherwise performs the same transfer **only if not already executed**, then flips state. `pushOrderToPetpooja` (KOT) must also be gated so it cannot double-push.
- **RZ3 — `autoRefund` is made safe against state + idempotency gaps.** Confirmed from docs: refunds only succeed on **`captured`** payments, and refund idempotency exists via the **`X-Refund-Idempotency`** header — the current `autoRefund` (`razorpay.service.ts:423`) does neither (a lost-response retry double-refunds; it can refund a non-captured payment). Locked design: (a) pre-check that the payment is `captured` and the order is not already refunded; (b) send `X-Refund-Idempotency` with a stable per-refund key (e.g. `refund_{orderId}_{ticketId|lineItem}_v1`) so retries are deduped by Razorpay; (c) keep `reverse_all: 1` — valid for our single-linked-account partial-refund case, reversing the branch transfer proportionally; (d) track the **brand-royalty / main-account share** of a partial item refund (reverse_all only reverses the linked-account transfer; the main-account portion is deducted from our balance and must be recorded).
- **RZ4 — Amount authority stays server-side; both create and confirm paths never trust a client-supplied total.** `createPaymentOrder` recomputes `pricing.grandTotal` via `calculateOrderPricing` server-side, and payment `captured` HMAC binds `orderId`+`paymentId` (not an amount from the client). The webhook's `notes.orderId` (RZ1) lets it reload the order and use the same server-computed `pricing.split` for the Route transfer. Do not add client-supplied amount anywhere into order/payment confirmation.

---

## 1. Order Creation & Amount Authority (historical split fields — superseded by §3.1)
- **Server-side pricing**: `createPaymentOrder` calls `calculateOrderPricing` to derive authoritative `grandTotal` (GST, catalog validation, coupons). The historical split was recorded as `branchTransferPaise` / `brandRoyaltyPaise`; the live split carries `brandCommissionPaise` / `brandCommissionGstPaise` (0 code hits for `brandRoyaltyPaise`), with the remainder payable to the franchise through the month-end statement. `amountPaise = round(grandTotal * 100)`.
- **Notes contract (RZ1, historical)**: the Razorpay order `notes` had to include `orderId` (our Firestore order id) in addition to `branchId`, `customerId`, `orderType`, `brandRoyaltyPaise`, `branchTransferPaise`, so the webhook could resolve the order. The `orderId`/`branchId` correlation remains live; the split key names are superseded.
- Receipt id is a random `rcpt_...`; for audit reversibility we rely on the recorded `razorpayOrderId`/`razorpayPaymentId`, not the receipt.

## 2. Payment Confirmation — Single Authoritative Path (RZ2 Route clauses historical/superseded)
- **Webhook (`payment.captured` / `order.paid`) is authoritative (RZ2)**: verifies the `x-razorpay-signature` webhook HMAC, uses `notes.orderId` to load the order, and is idempotent by event id. On a genuine captured event it: flips `paymentStatus`/`status` to completed/`CONFIRMED` — the code writes the `CONFIRMED` literal, NOT "accepted" (RZ-vocabulary drift; the written literal is pinned by the B4 guard test in `payment-confirmation-webhook-concurrency.test.ts`), generates the crypto-secure delivery OTP, records the commission data (`brandCommissionPaise` / `brandCommissionGstPaise`) and pushes KOT to Petpooja — **once**. **No Route transfer is executed.** Historical RZ2 wording kept as evidence: “executes the Route transfer (reading `pricing.split` from the order)” — superseded by the Route retirement, §3.1; the transfer-guard bullets below belong to the same retired design.
- **Client `verifyPayment` is a guarded shim (RZ2)**: it verifies the client-side HMAC (`orderId`, `paymentId`, `signature`) and then acts **only if** the order is not already confirmed/transferred (guard with a shared, event-sourced "already processed" marker on the order + a "already transferred" check inside `attemptRouteTransfer`). This makes the client re-open/re-tap safe after the webhook already ran.
- **Shared dedup (RZ2)**: introduce a single processed-marker/idempotency guard on the order (e.g. `payment.capturedEventId` and `routeTransferStatus != "transferred"` as a precondition) consumed by BOTH paths, so the Route transfer and KOT push can never run twice for the same captured payment.

## 3. Route Splits & Retry (historical — retired 2026-11-30; no live transfers)
- `attemptRouteTransfer` transfers `branchTransferPaise` to the branch's linked `razorpayAccountId` with `on_hold: 0` and brand-royalty in notes.
- Failures are marked `routeTransferStatus: "pending_retry"`; `retryPendingRouteTransfersWorker` retries up to 3x. A successful transfer sets `routeTransferStatus: "transferred"`.
- **Guard required (RZ2)**: check `routeTransferStatus`/`payment.routeTransfer` before executing so a concurrent webhook + verifyPayment, or a retry worker + capture, cannot transfer twice.

## 4. Refunds & Transfer Reversal
- **State pre-check (RZ3)**: `autoRefund` only proceeds when the payment is `captured` and the order is not already `refunded`.
- **Stable Refund Request Identity (F10 / RZ3 companion — implemented 2026-10-24)**:
  - Wire schema (`refundSchema`) accepts optional bounded safe string `refundRequestId` (8–128 chars, `^[A-Za-z0-9_-]+$`).
  - **Fail-Closed Live Requirement**: Live payments (`config.mock.paymentGateway = false`) REQUIRE a caller-provided `refundRequestId` (fails closed with 400 `REFUND_REQUEST_ID_REQUIRED`). Missing-id mock/test-only calls retain legacy pinned behavior.
  - **Deterministic Gateway Key**: Fixed-width collision-resistant SHA-256 hash of unambiguous `[orderId, paymentId, refundRequestId]`, formatted as `rfnd_<sha256_hex>`. Sent in `X-Refund-Idempotency`. Never uses unbounded raw user values or per-call sequences.
  - **Atomic Transactional Lifecycle & Top-Level Document Binding**:
    - Per-request records are stored in server-only top-level collection `payment_refund_requests` keyed by `prfnd_<hash(orderId, paymentId, refundRequestId)>`, recording `{ status, paymentId, requestedPaise, reason, refundId, gatewayKey, claimedAt, completedAt }`. This avoids unbounded maps on the order document. Active leases are tracked atomically via `order.refundActiveClaim`.
    - **Keyed Completed Replay**: Replaying the same `refundRequestId` checks payload binding (paymentId, requestedPaise, and valid gateway refundId) before any terminal cap check. Matching payload replays stored receipt with `{ reused: true }` and zero extra gateway POST, even when the capture is fully refunded. Mismatched payload conflicts with 409 `REFUND_REQUEST_CONFLICT`.
    - **Active Lease Independence from Scalar Status**: Active leases (<10m) are enforced from `refundActiveClaim` independently of `order.refundStatus` (preventing races with background `refund.processed` webhooks that flip status to `partially_refunded`). Latecomers are refused with 409 `REFUND_IN_PROGRESS`.
    - **Stale Lease & Identity Reconciliation**: Stale lease (>10m) allows takeover by the SAME `refundRequestId` reusing the same gateway key and asserting immutable payload (including reason). A stale lease with an unresolved or DIFFERENT identity refuses takeover with 409 `REFUND_RECONCILIATION_REQUIRED` (fail-closed, no blind POST). Stale worker finalization preserves another owner's active lease.
    - **Fail-Closed Legacy Ambiguity**: If an explicit new ID has the same amount as an existing UNKEYED legacy completed receipt in `refundLedger`, it fails closed with 409 `REFUND_RECONCILIATION_REQUIRED` (no blind payout). Distinct new keyed intents of equal amount proceed legitimately.
    - **Durable Ticket Identity Hashing**: Internal ticket autoRefund derives `tkt_${hash(ticketId, action)}`, avoiding punctuation or long prefix collisions without arbitrary caller overrides.
- **Legacy/no-op (Route retired 2026-11-30) — `reverse_all: 1`** (RZ3): this applied only while each order transferred to a single linked branch account; the current code sends `reverse_all` only when a transfer actually exists to reverse (`razorpay.service.ts`), so with no transfer the key is omitted and this bullet is a no-op. Explicit transfer-reversal API (`/v1/transfers/:id/reversals`) is only needed if a future order transfers to multiple linked accounts.
- **Legacy/no-op (Route retired 2026-11-30) — Main-account share (RZ3)**: when a transfer existed, `reverse_all` recovered the linked-account transfer; the **brand-royalty/main-account** portion of a partial item refund is deducted from our balance and must be recorded in the refund audit (note the refund amount + which split portions it reverses).

## 5. Audit & Compliance
- Every capture claims a `payment_audits` row keyed by **event id** (`aud_evt_<eventId>`), not a timestamp — event-scoped ids are what make a redelivered delivery dedupe instead of reprocessing (verified 2026-10-19). Every refund writes `aud_rfnd_<timestamp>_<refundId>` and safely stores `refundRequestId`.
- India/PII compliance: the delivery OTP is stored only as an HMAC-SHA256 hash (`deliveryOtpHash`); the raw OTP is returned once. Never log raw payment ids beyond `_audits` and masked snapshots. (Checked 2026-10-19 across all console calls in the three payments modules: none logs a raw `pay_*` id — they log order/event ids and error text. `captureErrorSnapshot` masks ids itself.)

---

## 6. Open / Watchlist Mapping
- `references/known_issues.md` R15–R18 track the concrete implementation gaps behind RZ1–RZ3.
- **RESOLVED (F10 Backend Stable Refund Request Identity — 2026-10-24):** The latent defect where `autoRefund` idempotency key collided across distinct refunds of the same amount has been fully resolved with caller-owned `refundRequestId`, fixed-width SHA-256 gateway idempotency keys, atomic `refundRequests` transactional state tracking, fail-closed reconciliation for unresolved in-flight attempts, and cumulative capture bounds.
