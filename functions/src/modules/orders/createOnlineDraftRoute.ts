import type { Response } from "express";
import type { AuthenticatedRequest } from "../../core/middleware";
import { createOnlineDraft, OnlineDraftError, retireOnlineDraft } from "./createOnlineDraft";
import { isCouponRefusal } from "../coupons/couponAuthority";
import { isTransientDatastoreError } from "../../core/utils/firestoreErrors";

export async function handleCreateOnlineDraft(req: AuthenticatedRequest, res: Response): Promise<void> {
  try {
    if (req.body?.operation === "retire") {
      res.status(200).json(await retireOnlineDraft(req.user?.uid ?? "", req.body));
      return;
    }
    const receipt = await createOnlineDraft(req.user?.uid ?? "", req.body);
    res.status(receipt.replayed ? 200 : 201).json(receipt);
  } catch (error: unknown) {
    if (error instanceof OnlineDraftError) {
      res.status(error.statusCode).json({ code: error.code, error: error.message });
      return;
    }
    if (isCouponRefusal(error)) {
      const refusal = error as Error & { code: string; statusCode: number };
      res.status(refusal.statusCode).json({ code: refusal.code, error: refusal.message });
      return;
    }
    // assertServerOnlineDraft (e.g. via retire) throws a plain 409
    // ORDER_DRAFT_INVALID rather than OnlineDraftError; map it explicitly
    // instead of letting it fall through to 503.
    if ((error as { code?: unknown } | null)?.code === "ORDER_DRAFT_INVALID") {
      const refusal = error as Error;
      res.status(409).json({
        code: "ORDER_DRAFT_INVALID",
        error: refusal.message || "This order was not created by the server checkout draft path.",
      });
      return;
    }
    if (!isTransientDatastoreError(error)) {
      console.error("[Online Draft] unexpected failure:", (error as Error)?.message || error);
      res.status(500).json({
        code: "ONLINE_DRAFT_FAILED",
        error: "The checkout draft could not be confirmed. Retry once; if it repeats, contact support.",
      });
      return;
    }
    res.status(503).json({ code: "ONLINE_DRAFT_UNAVAILABLE", error: "Online checkout is temporarily unavailable." });
  }
}
