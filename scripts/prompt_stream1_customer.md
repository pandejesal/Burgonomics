# OpenCode Stream 1: Burgonomics Customer App Launch Enhancements

> **Historical archive — superseded, do not execute as current spec.** This
> prompt was run during an earlier build wave and is kept for traceability only.
> GST is **exclusive** (owner decision 2026-12-16): menu prices exclude GST and
> 5% (CGST 2.5% + SGST 2.5%) is added at checkout on food and packaging, never
> on delivery. Test/lane counts are whatever `npm test` and CI report at the
> current commit, not a number written here.

You are working in `burgonomics-foundation-core`. Implement the following launch requirements cleanly:

## 1. Store Operating Hours (11:00 AM to 11:00 PM IST)
- Kitchen hours are strictly 11:00 AM to 11:00 PM (11:00 - 23:00 IST).
- When outside operating hours:
  - Menu browsing is enabled.
  - Floating cart bar and Checkout button are disabled.
  - Display a prominent banner at the top of Menu and Checkout:
    "We are currently closed. Kitchen opens at 11:00 AM."

## 2. Order Type Toggle on Checkout Screen
- On Checkout screen, add a prominent segmented control:
  `[ 🛵 Delivery ]` `[ 🛍️ Takeaway ]` `[ 🍽️ Dine-In ]`
- If **Delivery**:
  - Enforce ₹149 minimum basket subtotal. If < ₹149, show: "Minimum order value for delivery is ₹149."
  - Delivery fee = Dynamic quote (default ₹35 sandbox) + ₹20 packaging charge.
  - Payment method restricted strictly to **Prepaid (Razorpay UPI, Cards, Netbanking)**.
- If **Takeaway** or **Dine-In**:
  - No minimum order value.
  - Delivery fee = ₹0. Packaging fee = ₹15 for Takeaway, ₹0 for Dine-In.
  - Payment method allows both **Razorpay Online** and **Pay at Counter / Cash**.

## 3. GST Bill Breakdown (GST added at checkout — exclusive)
- Menu prices exclude GST; 5% GST (CGST 2.5% + SGST 2.5%) is added at checkout
  on food and packaging, and never on delivery.
- Order summary displays:
  - Items Subtotal (pre-GST)
  - Taxes (CGST 2.5% + SGST 2.5% — added at checkout)
  - Packaging Fee
  - Delivery Fee
  - Total To Pay

## 4. Reviewer Phone Sign-In in `authService.ts`
- Ensure reviewer phone sign-in works through the app UI in the test lane.
- The reviewer test number and fixed OTP live **only in App Store Connect /
  Google Play review notes** — never in this repository, docs, chat or commits.

Run `npm run build:mobile` to verify zero TypeScript errors and a clean build.
