import { FieldValue } from "firebase-admin/firestore";
import {
  WHATSAPP_CONSENT_PURPOSE,
  readConsentDecision,
  type ConsentDecision,
} from "../consent/consentGate";
import { resolveOrderOwnership } from "../orders/orderOwnership";

/**
 * Owner decision 2026-11-25 #3 (preprod audit cycle 11) — WhatsApp consent.
 *
 * OFF by default, and consent exists only when the CUSTOMER explicitly said yes
 * AND the server recorded WHEN. Both creators used to write
 * `whatsappOptIn: input.whatsappOptIn !== false`, i.e. `true` whenever the field
 * was omitted — a consent record nobody gave (the Customer app never asked).
 *
 * The rules of this module:
 *   1. an omitted / null / non-boolean value is NOT consent — it stores `false`;
 *   2. only a literal `true` from the customer stores `true`, together with a
 *      SERVER stamp in `whatsappOptInAt` (a client-supplied timestamp is never
 *      read, so it can neither backdate nor forge consent);
 *   3. a stored `true` WITHOUT a stamp is a legacy default and is NOT consent,
 *      which is why every sender must ask `hasWhatsappConsent`, never the bare
 *      boolean;
 *   4. (W7-R5-F1) the ORDER flag is only half the test. The account-level
 *      decision in `users/{uid}/consent_state/whatsapp_updates` is the durable
 *      evidence behind the app's settings toggle, and an explicit recorded
 *      `granted: false` wins over an older order flag: `assertWhatsappConsent` /
 *      `hasEffectiveWhatsappConsent` refuse that account rows. The owner uid is
 *      resolved CANONICALLY (`customerId`, legacy `userId` fallback), so an
 *      order whose aliases disagree can never borrow the other account's
 *      consent. An ABSENT state row does not block (fail-open by absence): the
 *      order flag remains the customer's decision for accounts that never
 *      opened the settings toggle.
 *
 * There is no WhatsApp sender in this repo yet; the guard exists so the first
 * one cannot be written against the bare flag OR ignore the recorded state.
 */
export const WHATSAPP_CONSENT_FIELD = "whatsappOptIn";
export const WHATSAPP_CONSENT_AT_FIELD = "whatsappOptInAt";

/**
 * The exact fields a creator writes. Explicit `true` + a server stamp; anything
 * else is a plain, stamped `false` with no consent record.
 */
export function whatsappConsentFields(raw: unknown): Record<string, any> {
  if (raw === true) {
    return {
      [WHATSAPP_CONSENT_FIELD]: true,
      [WHATSAPP_CONSENT_AT_FIELD]: FieldValue.serverTimestamp(),
    };
  }
  return { [WHATSAPP_CONSENT_FIELD]: false };
}

/** True only for a value that can be a real consent instant. */
function isConsentStamp(value: unknown): boolean {
  if (typeof value === "string") return Number.isFinite(Date.parse(value));
  if (typeof value === "number") return Number.isFinite(value) && value > 0;
  if (value && typeof value === "object") {
    const stamp = value as any;
    if (typeof stamp.toMillis === "function") {
      const ms = Number(stamp.toMillis());
      return Number.isFinite(ms) && ms > 0;
    }
    if (typeof stamp.toDate === "function") {
      const date = stamp.toDate();
      return date instanceof Date && Number.isFinite(date.getTime());
    }
    if (typeof stamp.seconds === "number") return stamp.seconds > 0;
    if (typeof stamp._seconds === "number") return stamp._seconds > 0;
    return false;
  }
  return false;
}

/**
 * THE order-level consent question. A sender must never gate on
 * `order.whatsappOptIn` alone: a legacy document carries `true` because the old
 * default wrote it, not because anybody agreed.
 */
export function hasWhatsappConsent(order: any): boolean {
  if (!order || typeof order !== "object") return false;
  if (order[WHATSAPP_CONSENT_FIELD] !== true) return false;
  return isConsentStamp(order[WHATSAPP_CONSENT_AT_FIELD]);
}

export interface WhatsappConsentGateOptions {
  /** Firestore client or fake. Defaults to the lazy Admin SDK client. */
  db?: unknown;
}

export type WhatsappConsentReason =
  | "allowed"
  | "order_opt_in_missing"
  | "consent_state_withdrawn";

export interface WhatsappConsentGateResult {
  allowed: boolean;
  reason: WhatsappConsentReason;
  /** Canonical owner uid whose consent_state was consulted (null = none). */
  ownerUid: string | null;
  /**
   * Account-level decision actually read. `absent`/`unreadable` never block;
   * they are surfaced so a caller can tell "no recorded decision" from
   * "withdrawn".
   */
  consentState: ConsentDecision;
}

/**
 * The combined gate: order evidence AND the account's recorded state.
 *
 * Refuses when either layer says no, and is deliberately TOTAL (never throws
 * for an unreadable state row — it reports `unreadable` and allows, see
 * consentGate.ts).
 */
export async function checkWhatsappConsent(
  order: any,
  options: WhatsappConsentGateOptions = {}
): Promise<WhatsappConsentGateResult> {
  const ownership = resolveOrderOwnership(order);
  const ownerUid = ownership.ownerUid;

  if (!hasWhatsappConsent(order)) {
    return {
      allowed: false,
      reason: "order_opt_in_missing",
      ownerUid,
      consentState: "absent",
    };
  }

  const consentState = await readConsentDecision(
    ownerUid,
    WHATSAPP_CONSENT_PURPOSE,
    { db: options.db }
  );
  if (consentState === "withdrawn") {
    return {
      allowed: false,
      reason: "consent_state_withdrawn",
      ownerUid,
      consentState,
    };
  }

  return { allowed: true, reason: "allowed", ownerUid, consentState };
}

/** Boolean form of the combined gate, for `if (...)` call sites. */
export async function hasEffectiveWhatsappConsent(
  order: any,
  options: WhatsappConsentGateOptions = {}
): Promise<boolean> {
  return (await checkWhatsappConsent(order, options)).allowed;
}

/**
 * Fail-closed wrapper for the first WhatsApp sender. A missing consent throws
 * instead of quietly skipping, so a bug in the caller is visible rather than
 * silent. ASYNC by necessity: the account-level withdrawal lives in Firestore,
 * so a caller that does not await this guard is not gated at all.
 *
 * Codes: `WHATSAPP_CONSENT_MISSING` (no usable order opt-in) and
 * `WHATSAPP_CONSENT_WITHDRAWN` (the account explicitly withdrew
 * `whatsapp_updates` after the order flag was recorded). Both are 403.
 */
export async function assertWhatsappConsent(
  order: any,
  orderId: string,
  options: WhatsappConsentGateOptions = {}
): Promise<void> {
  const gate = await checkWhatsappConsent(order, options);
  if (gate.allowed) return;
  const withdrawn = gate.reason === "consent_state_withdrawn";
  const err: any = new Error(
    withdrawn
      ? `Account ${gate.ownerUid ?? "(unknown)"} has withdrawn WhatsApp updates; refusing to send a WhatsApp message for order ${orderId}.`
      : `Order ${orderId} has no recorded WhatsApp consent; refusing to send a WhatsApp message.`
  );
  err.code = withdrawn ? "WHATSAPP_CONSENT_WITHDRAWN" : "WHATSAPP_CONSENT_MISSING";
  err.statusCode = 403;
  throw err;
}
