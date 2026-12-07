# Settlement & pricing assumptions (2026-11-30)

Owner decision 2026-11-30, confirmed 2026-12-06. All outlets are franchise-owned
and all online money is collected centrally by Panchtatva Foods. These are the
judgements that change money in `pricing.engine.ts` and
`settlements/settlementMath.ts`; confirm them before a public launch.

Items 10 and 11 were added on 2026-12-06 and revised the same day (r3): the
gateway fee is now charged on the net after refunds, and the counter commission
covers completed branch-UPI sales as well as cash.

1. **Brand commission** — 5% of the **pre-GST net food value**
   (`netFoodPaise / 1.05`, where `netFood = foodSubtotal - discount -
   loyaltyDiscount`), not the GST-inclusive total and not packaging/delivery.
2. **GST on the commission** — 18% of the 5% commission, retained by the brand.
   `brandCommissionPaise` and `brandCommissionGstPaise` are stored per order.
3. **Free delivery** — the customer pays Rs.0 delivery when the **gross food
   subtotal** is at least Rs.300 (30,000 paise). The server courier quote is
   still required; the brand absorbs it as `deliverySubsidyPaise` and the branch
   is not charged. Below Rs.300 the customer pays the quote and the brand keeps
   it to pay the courier. The gross base is deliberate: a heavily discounted
   basket above Rs.300 still gets free delivery, and the brand absorbs that
   courier cost.
4. **Branch share** — `total - customer-paid courier fee - commission - GST on
   commission - Razorpay gateway fee - cash commission`. The branch never
   receives the online customer-paid courier fee and is never charged the
   free-delivery subsidy. On a completed cash delivery the branch already
   collected that fee in cash, so it is recovered — item 6. The cash commission
   and the gateway fee are separate lines added 2026-12-06 (items 10 and 11).
5. **Refunds** — the commission and the customer-paid courier fee are pro-rated
   by the net-collected ratio and are zero on a full refund. Only refunds the
   gateway has processed count; a legacy order without the processed-refund map
   falls back to its cumulative `refundedTotalPaise`, clamped to the capture.
6. **Cash and counter UPI** — counter money is what the branch already holds. The
   food money is reported in the statement but is not part of the online payable.
   Two counter amounts DO cross the statement: the customer-paid courier fee on a
   COMPLETED cash delivery or completed branch-UPI counter sale
   (`cashCourierFeePaise`), and — since 2026-12-06 — the 5% + GST commission on
   completed cash and branch-UPI counter sales (item 11). The brand holds the
   Borzo/Shadowfax courier account and pays the courier, while the customer paid
   that fee to the outlet in cash or counter UPI, so it is deducted from the net
   payable. Pending cash orders are noted and charged when the month is
   regenerated after completion; cancelled orders contribute nothing.
7. **Flat fee retired** — the flat monthly fee model is retired as of
   2026-11-30; no monthly fee is applied. The 5% + GST commission replaces it.
8. **Payout rail** — the brand retains the commission, its GST and the
   customer-paid courier fee; the remainder is the net payable to the franchise.
   The month-end statement is the payout instruction. `settlement_payments`
   records a payment reference and date when “mark as paid” is used, but moves
   no money; there is no automatic per-order Razorpay Route transfer and no
   automatic payout. Route activation and linked-account KYC are retired. The
   franchise's bank details are needed for the manual payout.
9. **Rounding** — each order's courier-fee share and pre-GST commission base are
   summed exactly over the month and rounded **once** at the statement total
   (round-of-sum, not sum-of-rounded). The per-order `pricing.split` stays
   rounded for the customer receipt and is never added up into a statement.
   The cash commission follows the same rule on its own exact cash base, and the
   gateway fee is rounded once on the month's online net after refunds.
   Statement `assumptionsVersion`: `2026-12-06-r3`.
10. **Razorpay gateway fee** — 2% + 18% GST on that 2% = **2.36%** of the online
    **net after refunds** (`onlineNetPaise`), charged to the **branch** (owner
    decision 2026-12-06, revised same day, confirmed by Aditya Dave 2026-12-07;
    it used to be absorbed by the brand).
    A refund returns goods money and reverses the fee on the refunded amount, so
    a full refund leaves a zero fee. `gatewayFeePaise` on the statement,
    `RAZORPAY_GATEWAY_FEE_RATE` in `payments/taxRates.ts`.
11. **Counter commission (2026-12-06)** — completed cash sales AND completed
    branch-UPI counter sales carry the SAME 5% of the pre-GST food base + 18% GST
    on that commission as online orders, summed over the month and settled as a
    SEPARATE statement line (`cashCommissionBasePaise`, `cashCommissionPaise`,
    `cashCommissionGstPaise`, `cashCommissionTotalPaise`). The `cashCommission*`
    field names are retained for compatibility; they cover both counter tenders.
    It is never folded into `platformFeePaise`, which stays the legacy ONLINE
    commission + GST. If it exceeds the online payable the branch owes the
    balance (`branchOwes`). Pending and cancelled orders are not commissioned.
    Confirmed by Aditya Dave 2026-12-07: the cash and counter-UPI commission is
    charged at month end.

Both confirmations were received 2026-12-07; the math is unchanged and the
assumptions version stays `2026-12-06-r3`.
