import { FieldValue } from "firebase-admin/firestore";
import { z } from "zod";
import { serviceError } from "../../core/errors";
import { firestoreDocIdSchema, isValidFirestoreDocId } from "../../core/docIds";
import { db as defaultDb } from "../../core/firebase";
import { CONSENT_NOTICE_VERSION } from "../consent/consent";
import { WHATSAPP_CONSENT_PURPOSE } from "../consent/consentGate";
import {
  WHATSAPP_CONSENT_AT_FIELD,
  WHATSAPP_CONSENT_FIELD,
  whatsappConsentFields,
} from "../notifications/whatsappConsent";
import { isOrderOwnedByCanonicalUid } from "./orderOwnership";

/**
 * Customer order WhatsApp opt-in — POST /orders/whatsappOptIn.
 *
 * Why this exists: the Customer app used to merge-write
 * `{ whatsappOptIn, updatedAt }` straight from the browser. That left
 * `whatsappOptIn: true` with NO `whatsappOptInAt` server stamp, and the
 * sender gate (`hasWhatsappConsent` / `checkWhatsappConsent`) correctly
 * refuses an unstamped flag as legacy-default consent. Re-enabling after an
 * opt-out also never recorded a fresh consent moment.
 *
 * What the sender gate actually checks (whatsappConsent.ts):
 *   1. order-level: `order.whatsappOptIn === true` AND a usable
 *      `order.whatsappOptInAt` stamp (ISO string, epoch ms or Timestamp-like);
 *      on opt-out `whatsappOptIn: false` alone already refuses the send.
 *   2. account-level: `users/{uid}/consent_state/whatsapp_updates` — an
 *      explicit recorded `granted: false` WINS over the order flag and blocks
 *      sends for the canonical owner uid. An absent/unreadable row does not
 *      block.
 *
 * So an explicit opt-in on an order must BOTH stamp the order on the server
 * AND clear any earlier account-level `whatsapp_updates` withdrawal (otherwise
 * the customer's fresh yes would still be vetoed by `consent_state`). Both
 * writes happen in ONE transaction, together with the append-only
 * `consent_events` evidence row mirroring `consent.ts` conventions.
 *
 * Opt-out is deliberately scoped to THIS order (`whatsappOptIn: false` and
 * `whatsappOptInAt` deleted) — it never writes a global `granted: false` into
 * account settings on behalf of a per-order switch.
 */

export const whatsappOptInSchema = z
  .object({
    orderId: firestoreDocIdSchema,
    optIn: z.boolean(),
  })
  .strict();

export type WhatsappOptInRequest = z.infer<typeof whatsappOptInSchema>;

export interface SetOrderWhatsappOptInParams {
  /** Firestore client; defaults to the Admin SDK client from core/firebase. */
  db?: any;
  /** Verified ID-token uid — NEVER a body-supplied customerId. */
  customerId: string;
  orderId: string;
  optIn: boolean;
  /** True for a Firebase anonymous-auth caller (refused 403). */
  isAnonymous?: boolean;
  /** Injectable clock for tests; defaults to Date.now(). */
  nowMs?: number;
}

export interface SetOrderWhatsappOptInResult {
  success: true;
  orderId: string;
  whatsappOptIn: boolean;
}

export async function setOrderWhatsappOptIn(
  params: SetOrderWhatsappOptInParams
): Promise<SetOrderWhatsappOptInResult> {
  const customerId = typeof params?.customerId === "string" ? params.customerId.trim() : "";
  if (params?.isAnonymous === true || !customerId || customerId === "guest") {
    throw serviceError("GUEST_NOT_ALLOWED", "Sign in to manage WhatsApp updates.", 403);
  }

  const orderId = typeof params.orderId === "string" ? params.orderId.trim() : "";
  if (!orderId || orderId.length > 128 || !isValidFirestoreDocId(orderId)) {
    throw serviceError("INVALID_ORDER_ID", "A valid orderId is required.", 400);
  }
  if (typeof params.optIn !== "boolean") {
    throw serviceError("INVALID_WHATSAPP_OPT_IN", "optIn must be true or false.", 400);
  }

  const firestore = params.db ?? defaultDb;
  const optIn = params.optIn;
  const nowMs = Number.isFinite(params.nowMs) ? (params.nowMs as number) : Date.now();

  const orderRef = firestore.collection("orders").doc(orderId);

  await firestore.runTransaction(async (tx: any) => {
    const snap = await tx.get(orderRef);
    if (!snap?.exists) {
      throw serviceError("ORDER_NOT_FOUND", "Order not found.", 404);
    }
    const order = (snap.data() || {}) as Record<string, any>;
    if (!isOrderOwnedByCanonicalUid(order, customerId)) {
      throw serviceError(
        "ORDER_NOT_OWNED",
        "This order does not belong to the signed-in account.",
        403
      );
    }

    const orderPatch: Record<string, any> = {
      ...whatsappConsentFields(optIn),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (!optIn) {
      // Clear the old consent instant as well, so re-enabling later can only
      // pass the sender gate with a NEW server stamp recorded at re-enable time.
      orderPatch[WHATSAPP_CONSENT_FIELD] = false;
      orderPatch[WHATSAPP_CONSENT_AT_FIELD] = FieldValue.delete();
    }
    tx.set(orderRef, orderPatch, { merge: true });

    if (optIn) {
      // The combined sender gate refuses `consent_state.whatsapp_updates` when
      // `granted === false`. A fresh, explicit order opt-in IS a fresh grant of
      // whatsapp_updates by this account: record it atomically with the order
      // stamp (state row + append-only evidence event, same shape as consent.ts).
      const userRef = firestore.collection("users").doc(customerId);
      const row = {
        purpose: WHATSAPP_CONSENT_PURPOSE,
        granted: true,
        noticeVersion: CONSENT_NOTICE_VERSION,
        method: "order_whatsapp_optin",
        updatedAt: new Date(nowMs).toISOString(),
      };
      const stateRef = userRef.collection("consent_state").doc(WHATSAPP_CONSENT_PURPOSE);
      tx.set(stateRef, { ...row }, { merge: true });
      const eventRef = userRef
        .collection("consent_events")
        .doc(`consent_${WHATSAPP_CONSENT_PURPOSE}_${nowMs}_grant`);
      tx.set(eventRef, { ...row, at: FieldValue.serverTimestamp(), actor: "customer" });
    }
  });

  return { success: true, orderId, whatsappOptIn: optIn };
}
