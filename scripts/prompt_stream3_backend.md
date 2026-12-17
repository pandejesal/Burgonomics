# OpenCode Stream 3: Burgonomics Backend POS Gate & Dispatch Router

> **Historical archive — superseded, do not execute as current spec.** This
> prompt was run during an earlier build wave and is kept for traceability only.
> GST is **exclusive** (owner decision 2026-12-16): menu prices exclude GST and
> 5% is added at checkout on food and packaging. Test counts are whatever
> `npm test` and CI report at the current commit.

You are working in `functions/`. Implement and verify the launch requirements:

## 1. Strict Petpooja Gate (Fail-Closed)
- In the order processing pipeline (`functions/src/modules/orders` and Petpooja integration):
  - When a customer places an order, the system must push `save_order` to Petpooja POS.
  - The order confirmation must fail closed if Petpooja POS is unreachable or rejects the payload.
  - Return clear diagnostic error if POS rejects, and do NOT charge or capture payment until POS confirms (or trigger auto-refund if pre-captured).

## 2. Delivery Fee & Packaging Model
- Food prices exclude GST; 5% GST (CGST 2.5% + SGST 2.5%) is added at checkout on food and packaging, never on delivery.
- Delivery Fee: Pass dynamic quote from Borzo / Shadowfax routing engine (fallback ₹35 in test mode) + ₹20 packaging fee.
- If order type is `TAKEAWAY` or `DINE_IN`, delivery fee is ₹0 and packaging is ₹15 or ₹0 respectively.

## 3. Verify Vitest Suite
Run `npm test` and verify zero failures. The suite/test count is whatever CI reports at the current commit — do not quote a number from this archive.
