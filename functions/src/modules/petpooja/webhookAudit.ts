import { db } from "../../core/firebase";
import { FieldValue } from "firebase-admin/firestore";

/** The three inbound Petpooja endpoints that must leave an audit trail. */
export type PetpoojaWebhookEndpoint =
  | "/petpooja/webhook"
  | "/petpooja/stockWebhook"
  | "/petpooja/menu-sync";

export interface PetpoojaWebhookAuditEntry {
  endpoint: PetpoojaWebhookEndpoint;
  /**
   * `partial` is its own verdict, not an `error` alias: the handler landed PART
   * of an Item On/Off batch (n/m applied) and answered the documented failure.
   * Recording it as `error` would lose the distinction between "nothing worked"
   * and "some SKUs are now wrong", which is the row ops actually has to act on.
   */
  outcome:
    | "ok"
    | "error"
    | "partial"
    // Order-webhook detailed outcomes (#18): recorded verbatim so a parked,
    // replay-suppressed or terminal-conflicting callback never reads as a
    // plain success in the audit trail. `applied` maps to `ok` at the route;
    // these carry the honest non-applied verdicts.
    | "parked"
    | "replay_ignored"
    | "untrusted_parked"
    | "terminal_conflict"
    | "ignored";
  /** Petpooja's outlet id (rest_id) — never a customer field. */
  restId?: string | null;
  /**
   * Raw inbound body, used ONLY to derive `restId` when the caller did not
   * supply one (`extractPetpoojaWebhookRestId`). Transient — never persisted,
   * so the PII boundary below still holds: the audit stores ids and handler
   * messages only.
   */
  payload?: unknown;
  /** Order id / item id from the payload — operational refs only. */
  orderId?: string | null;
  itemId?: string | null;
  /** Menu webhook: how many SKUs were re-ingested. */
  itemCount?: number;
  /**
   * Stock webhook: the `n/m` count of a batch that only PARTLY applied. Set
   * with `outcome: "partial"` so the row says how much of the kitchen's update
   * landed instead of leaving ops to reconstruct it from a message.
   */
  partial?: string | null;
  /** Handler error text (already a system message, capped defensively). */
  detail?: string;
  /**
   * Detailed handler event for the order webhook (e.g. `applied`, `parked`,
   * `lookup_unavailable`, `park_failed`). Persisted alongside `outcome` when
   * supplied so ops can group rows by the precise verdict; capped defensively.
   */
  event?: string | null;
}

/**
 * Extracts the Petpooja outlet id from an inbound webhook body, mirroring the
 * exact field order the ORDER-STATUS handler reads in
 * `item86ingSync.handlePetpoojaWebhook`:
 *
 *   payload.rest_id ?? payload.restId ?? payload.restID ?? payload.restaurantid
 *
 * A real order-status callback (2026-10-17T11:30:22Z) carried the outlet id as
 * `restID` (capital D). The route's audit call read only `rest_id` / `restId`,
 * so it recorded `restId: null` while the SAME payload parked correctly as
 * `unmatched_petpooja_orders/upo_bgx_variation_tax_1792168825392` with
 * `restId: "31z58ciw0h"` — leaving inbound calls unattributable to an outlet.
 * Returns null for a malformed body or an absent/unusable id; never throws.
 */
/**
 * Shared restID normalisation: a finite number stringifies, a string trims,
 * anything else (absent, nullish, non-finite, boolean/object) is empty.
 * Middleware extraction, the order/stock handlers and
 * `resolveBranchIdForRestId` must all agree on this, otherwise a numeric
 * restID authenticates at the gate and then parks as "unlinked outlet" in
 * the handler (the branch lookup only accepts strings).
 */
export function normalizePetpoojaRestId(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value).trim() : "";
  if (typeof value === "string") return value.trim();
  return "";
}

export type PetpoojaRestIdExtraction = {
  /** Canonical outlet id, or null when the payload names none. */
  restId: string | null;
  /**
   * True when the payload carries more than one DIFFERENT non-empty outlet id
   * across the accepted aliases. Callers must refuse such a request: accepting
   * one alias while authorising another is a cross-outlet identity confusion.
   */
  conflict: boolean;
};

/**
 * Canonical Petpooja outlet-id extraction. ONE precedence everywhere:
 *
 *   rest_id -> restId -> restID -> restaurantid -> res_id
 *           -> restaurantId -> restaurant_id
 *
 * `webhookAudit`, the auth gate, the order/stock handler and the menu handler
 * must all consume this, otherwise a token issued to outlet A can authorise a
 * payload the handler applies to outlet B.
 */
export function extractPetpoojaRestIdDetailed(payload: unknown): PetpoojaRestIdExtraction {
  if (!payload || typeof payload !== "object") return { restId: null, conflict: false };
  const p = payload as Record<string, unknown>;
  const keys = [
    "rest_id",
    "restId",
    "restID",
    "restaurantid",
    "res_id",
    "restaurantId",
    "restaurant_id",
  ] as const;
  const seen: string[] = [];
  for (const key of keys) {
    const text = normalizePetpoojaRestId(p[key]);
    if (text) seen.push(text);
  }
  const unique = [...new Set(seen)];
  if (unique.length > 1) return { restId: unique[0] ?? null, conflict: true };
  return { restId: unique[0] ?? null, conflict: false };
}

export function extractPetpoojaWebhookRestId(payload: unknown): string | null {
  return extractPetpoojaRestIdDetailed(payload).restId;
}

/**
 * Shape test for the ONE documented credential-less request: Get Store Status,
 * a bare `{"restID":"xxxx"}` with no status key and no order reference.
 *
 * Shared by the auth gate (`verifyPetpoojaAuth`) and the replay guard: the
 * auth gate admits it credential-less, and the replay guard must skip it by
 * SHAPE regardless of the authenticated flag — an authenticated bare poll is
 * the same read-only request and must not be deduped into a 409 on repeat.
 * Lives in this leaf module so neither consumer needs a circular import.
 *
 * Deliberately EXCLUDES anything carrying an order reference or a status key:
 * an order callback with no status key is still an order event. Stock-toggle
 * keys (`item_id`/`in_stock`/…) also disqualify: a stock body carries no
 * status/order key, and treating it as this read-only poll would exempt a
 * mutating 86 toggle from replay dedup on the stock route.
 */
export function looksLikePetpoojaStoreStatusRead(body: any): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const restId = normalizePetpoojaRestId(
    body.rest_id ?? body.restId ?? body.restID ?? body.restaurantid
  );
  if (!restId) return false;
  const hasStatusKey =
    body.status !== undefined ||
    body.store_status !== undefined ||
    body.storeStatus !== undefined ||
    body.order_status !== undefined ||
    body.orderStatus !== undefined;
  if (hasStatusKey) return false;
  const hasStockKey =
    body.item_id !== undefined ||
    body.itemID !== undefined ||
    body.itemId !== undefined ||
    body.in_stock !== undefined ||
    body.inStock !== undefined;
  if (hasStockKey) return false;
  const orderRef =
    body.orderID ?? body.order_id ?? body.clientOrderID ?? body.client_order_id ?? body.petpooja_order_id;
  return orderRef === undefined || orderRef === null || orderRef === "";
}

/**
 * Structured audit trail for INBOUND Petpooja webhook invocations, written to
 * Firestore `pos_webhook_audits` (server SDK — clients cannot write here).
 *
 * Scope decisions:
 * - Audits cover ADMITTED invocations only. A request that fails
 *   `verifyPetpoojaAuth` is answered 401 there and never reaches this function,
 *   so an unauthenticated caller cannot amplify into Firestore writes.
 * - Every admitted callback is recorded with `receivedAt`, including a duplicate
 *   the handler later suppresses inside its 15-minute replay window; the replay
 *   decision is logged by the handler and marked on the order document
 *   (`petpoojaLastReplayKey` / `petpoojaReplayAppliedAtMs`).
 * - PII boundary: rest/order/item ids and handler messages only — never
 *   phone numbers, addresses, or raw payload bodies.
 * - Best-effort: an audit write must never turn a valid webhook into a 5xx
 *   (Petpooja would retry the same event forever).
 */
export async function auditPetpoojaWebhook(entry: PetpoojaWebhookAuditEntry): Promise<void> {
  try {
    // An explicitly supplied `restId` still wins (menu-sync resolves a nested
    // sharing code elsewhere). Otherwise derive it from the raw body the same
    // way the handler does, so an order-status callback that carries its outlet
    // id under `restID` is attributed instead of recorded as `null`.
    const restId = entry.restId ?? extractPetpoojaWebhookRestId(entry.payload);
    await db.collection("pos_webhook_audits").doc().set({
      source: "petpooja",
      endpoint: entry.endpoint,
      outcome: entry.outcome,
      restId: restId ?? null,
      orderId: entry.orderId ?? null,
      itemId: entry.itemId ?? null,
      ...(entry.itemCount !== undefined ? { itemCount: entry.itemCount } : {}),
      ...(entry.partial ? { partial: String(entry.partial).slice(0, 32) } : {}),
      ...(entry.event ? { event: String(entry.event).slice(0, 64) } : {}),
      detail: entry.detail ? String(entry.detail).slice(0, 500) : null,
      receivedAt: FieldValue.serverTimestamp(),
    });
  } catch (err: any) {
    console.warn(
      "[Petpooja Webhook Audit] persist failed (non-blocking):",
      err?.message || err
    );
  }
}
