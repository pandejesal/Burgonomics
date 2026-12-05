# Settlement & pricing assumptions (2026-11-30)

Owner decision 2026-11-30, confirmed 2026-12-06. All outlets are franchise-owned
and all online money is collected centrally by Panchtatva Foods. These are the
judgements that change money in `pricing.engine.ts` and
`settlements/settlementMath.ts`; confirm them before a public launch.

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
   commission`. The branch never receives the online customer-paid courier fee
   and is never charged the free-delivery subsidy. On a completed cash delivery
   the branch already collected that fee in cash, so it is recovered — item 6.
5. **Refunds** — the commission and the customer-paid courier fee are pro-rated
   by the net-collected ratio and are zero on a full refund. Only refunds the
   gateway has processed count; a legacy order without the processed-refund map
   falls back to its cumulative `refundedTotalPaise`, clamped to the capture.
6. **Cash** — counter cash is money the branch already holds. It is reported in
   the statement but is not part of the online payable and is not commissioned;
   the 5% applies to online money received by the brand. One cash amount does
   enter the statement: the customer-paid courier fee on a COMPLETED cash
   delivery (`cashCourierFeePaise`). The brand holds the Borzo/Shadowfax courier
   account and pays the courier, while the customer paid that fee to the outlet
   in cash, so it is deducted from the net payable. Pending cash orders are
   noted and recovered when the month is regenerated after completion; cancelled
   cash orders and branch-UPI walk-ins contribute nothing.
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
   Statement `assumptionsVersion`: `2026-12-06-r1`.
