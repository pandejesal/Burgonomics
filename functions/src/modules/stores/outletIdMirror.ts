import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { mirrorStoreOutletIds } from "./privateOutletIds";

/**
 * Safety net for the private outlet copies.
 *
 * The server writers (directory save, staff/open-close, POS status) mirror the
 * two ids inside their own transactions. A legacy client or an ops console can
 * still write `stores/{id}` / `admin_stores/{id}` directly, so this trigger
 * copies whatever the AFTER snapshot carries into `admin_stores_private/{id}`
 * and `branch_secrets/{branchId}`. The writes go to different collections, so
 * the trigger cannot re-fire itself.
 *
 * A failed mirror THROWS. Swallowing it used to leave a permanently stale
 * private copy that shadowed every subsequent public edit forever; rethrowing
 * makes Cloud Functions retry this event until the copy is current. The
 * private-first resolver also serves the fresh public value on a divergence,
 * so readers are correct even while the retry is pending.
 */
const REGION = "asia-south1";

export async function mirrorFromEvent(event: any): Promise<void> {
  const storeId = String(event?.params?.storeId || "");
  const after = event?.data?.after;
  if (!storeId || !after || after.exists === false) return;
  // No try/catch: the rejection IS the retry signal. Error messages from a
  // failed write can echo document values, so only the id is logged here.
  await mirrorStoreOutletIds(storeId, after.data?.());
}

export const onStoreOutletIdMirror = onDocumentWritten(
  { region: REGION, document: "stores/{storeId}" },
  mirrorFromEvent
);

export const onAdminStoreOutletIdMirror = onDocumentWritten(
  { region: REGION, document: "admin_stores/{storeId}" },
  mirrorFromEvent
);
