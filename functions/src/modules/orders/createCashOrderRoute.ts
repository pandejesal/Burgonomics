import type { Response } from "express";
import type { AuthenticatedRequest } from "../../core/middleware";
import { createCashOrder, CashOrderError } from "./createCashOrder";
import { isCouponRefusal } from "../coupons/couponAuthority";
import { isTransientDatastoreError } from "../../core/utils/firestoreErrors";

export async function handleCreateCashOrder(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    const receipt = await createCashOrder(req.user?.uid ?? "", req.body);
    res.status(receipt.replayed ? 200 : 201).json(receipt);
  } catch (error: unknown) {
    if (error instanceof CashOrderError) {
      res.status(error.statusCode).json({
        code: error.code,
        error: error.message,
        ...(error.totals ? { totals: error.totals } : {}),
      });
      return;
    }
    // A known coupon cause is the customer's to fix, never an outage. Keep the
    // authority's code even if a caller path throws before it is wrapped.
    if (isCouponRefusal(error)) {
      const refusal = error as Error & { code: string; statusCode: number };
      res.status(refusal.statusCode).json({ code: refusal.code, error: refusal.message });
      return;
    }
    // Only a genuine datastore outage is a retryable 503. An untested/untyped
    // crash must surface as a server fault instead of telling the client to
    // retry the same crashing request.
    if (!isTransientDatastoreError(error)) {
      console.error("[Cash Order] unexpected failure:", (error as Error)?.message || error);
      res.status(500).json({
        code: "CASH_ORDER_FAILED",
        error: "The cash order could not be confirmed. Retry once; if it repeats, contact support.",
      });
      return;
    }
    res
      .status(503)
      .json({ code: "CASH_ORDER_UNAVAILABLE", error: "Cash ordering is temporarily unavailable." });
  }
}
