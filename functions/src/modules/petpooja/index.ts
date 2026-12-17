/**
 * Petpooja POS module barrel (Batch 1 S1 — H11/C2).
 *
 * Canonical split modules only. The legacy `petpooja.service.ts` was deleted
 * in Batch 4 S1 after verifying zero importers (PLAN-B §4.5) — it duplicated
 * these symbols with unscoped prod_{itemid} ids and a fabricated fallback phone.
 */
export {
  syncPetpoojaMenu,
  handlePetpoojaMenuWebhook,
  extractMenuRestId,
  menuApiFailureReason,
} from "./menuSyncWebhook";
export {
  pushOrderToPetpooja,
  formatPetpoojaOrderPayload,
  wasPushDeferredBusy,
  queueOrderForPetpoojaRetry,
  PetpoojaClaimUnavailableError,
} from "./orderPush";
export {
  handlePetpoojaStockWebhook,
  pushItemStockToPetpooja,
  handlePetpoojaWebhook,
  normalizePetpoojaStatus,
  resolveBranchIdForRestId,
  // Staff review surface for the two parked inbound-event queues. Read + ACK
  // only: a review records the decision on the park document and never
  // re-applies the parked callback to an order or product.
  listUnmatchedPetpoojaOrders,
  listUnmatchedPetpoojaStock,
  reviewUnmatchedPetpoojaOrder,
  reviewUnmatchedPetpoojaStock,
  reviewUnmatchedPetpoojaSchema,
  PetpoojaUnmatchedReviewError,
} from "./item86ingSync";
export { getPetpoojaConfig } from "./client";
export { runPetpoojaTestScenario } from "./testRunner";
export {
  syncAllBranchesPetpoojaMenu,
  retryPendingPetpoojaOrdersWorker,
} from "./petpooja.scheduler";
