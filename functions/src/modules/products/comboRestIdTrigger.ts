import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { loadBranchSecrets } from "../branches/branchSecrets";

const REGION = "asia-south1";

/**
 * Cross-tenant catalogue injection fix.
 *
 * `products.restId` decides which outlet's CUSTOMER menu renders a product
 * (menuService queries by restId). A branch role used to be able to create a
 * combo with ANY restId, planting an attacker-priced product in another
 * outlet's customer menu. The rules now refuse a client-supplied `restId` on
 * the branch create arm, and this trigger derives the truthful value from the
 * writer's own branch secrets — the same source the Petpooja menu sync uses.
 *
 * No restId available ⇒ leave it absent (Partner-only visibility) rather than
 * invent one: a fabricated scope is the defect this closes.
 */
export const onComboProductCreatedStampRestId = onDocumentCreated(
  {
    region: REGION,
    document: "products/{productId}",
    timeoutSeconds: 60,
  },
  async (event) => {
    const snap = event.data;
    const data = snap?.data() as any;
    if (!snap || !data) return;
    if (data.isCombo !== true) return;
    if (typeof data.restId === "string" && data.restId.trim()) return;
    const branchId = typeof data.branchId === "string" ? data.branchId.trim() : "";
    if (!branchId) return;
    try {
      const secrets = await loadBranchSecrets(branchId);
      // ONLY the verified Petpooja store binding. Falling back to the legacy
      // restaurant code or our internal branchId repeats the bug menuSync
      // already fixed: an internal id is not a menu scope, so the combo would
      // never match the customer menu (and would be silently mis-scoped). No
      // binding ⇒ leave restId absent; the combo stays Partner-only.
      const restId = String(secrets.petpoojaStoreId || "").trim();
      if (!restId) return;
      // update(), not set(merge): a brand delete can race this trigger, and a
      // merge-set would resurrect the product as a restId-only ghost that then
      // matches the customer menu query. update() fails on a deleted doc.
      await snap.ref.update({ restId, updatedAt: FieldValue.serverTimestamp() });
    } catch (err: any) {
      // Rethrow-free: the combo is already written; a failed stamp leaves it
      // Partner-only (safe), and the error is logged for the operator.
      console.error(
        `[ComboRestId] failed to stamp restId for ${event.params.productId}:`,
        (err as any)?.message || err
      );
    }
  }
);
