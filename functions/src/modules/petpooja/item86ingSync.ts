import { db } from "../../core/firebase";
import { captureErrorSnapshot } from "../../core/errors";
import { config, assertLivePetpoojaContext } from "../../config/env";
import { getPetpoojaConfig, assertPetpoojaEnabled } from "./client";
import { FieldValue } from "firebase-admin/firestore";
import { assertBranchAccess, type StaffCaller } from "../../core/middleware";
import { isSafeDocId } from "../../core/security";
import {
  dedupeDocIds,
  getAllDocs,
  snapshotsById,
  type DocumentSnapshotLike,
} from "../../core/utils/firestoreBatchReads";
import { createHash } from "crypto";
import {
  resolveStorefrontForBranch,
  staffCloseOverrideInForce,
  type StorefrontMatch,
} from "../stores/storeStatus";
import { mirrorStoreOutletIds } from "../stores/privateOutletIds";
import {
  enqueuePosCancelSideEffectsTx,
  enqueuePosCancelSideEffects,
  processPosCancelSideEffectObligation,
} from "./cancelSideEffectsObligation";
import {
  loadBranchSecrets,
  findBranchIdByPetpoojaStoreId,
} from "../branches/branchSecrets";
import { COMPLETED_STATUS_CODES } from "../orders/orderStatus";
import { applyProviderDeliveredCashSettlementInTx } from "../orders/settlements/providerDeliveredCash";
import { logCashCompletionAfterStatement } from "../settlements/cashCompletion";
import {
  stockTripletPatch,
  stockTripletMatches,
} from "../products/stockVersionTrigger";

/** P2/r2: how long a stock-push claim blocks an overlapping vendor send. */
const STOCK_PUSH_CLAIM_TTL_MS = 10 * 60 * 1000;

/**
 * A `lastUpdateTime` precondition is evaluated at transaction COMMIT, not by
 * `tx.update` — so the try/catch around `tx.update` never sees it. The outer
 * catch must map it to `stale_conflict`, or the raw FAILED_PRECONDITION
 * message skips the stale-conflict handling downstream.
 */
function conflictReasonForTxError(err: any, fallback: string): string {
  if (err && (err.code === 9 || err.code === "9" || err.code === "FAILED_PRECONDITION")) {
    return "stale_conflict";
  }
  const text = `${err?.code ?? ""} ${err?.message ?? ""} ${err?.status ?? ""}`;
  return /FAILED_PRECONDITION|precondition/i.test(text)
    ? "stale_conflict"
    : err?.message || fallback;
}

/** Numeric-first read of a claim timestamp (serverTimestamp sentinels are not 0). */
function numberFieldForStock(raw: any): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (raw && typeof raw.toMillis === "function") {
    const ms = Number(raw.toMillis());
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

/** r3: release a stock-push claim only if we still own it. */
async function releaseStockPushClaimIfOwned(
  productId: string,
  token: string,
): Promise<void> {
  if (!db || typeof (db as any).runTransaction !== "function") return;
  try {
    await (db as any).runTransaction(async (tx: any) => {
      const ref = db.collection("products").doc(productId);
      const snap = await tx.get(ref);
      const data = (snap.exists ? snap.data() : undefined) as any;
      if (!data || data.stockPushClaim?.token !== token) return;
      tx.set(ref, { stockPushClaim: null }, { merge: true });
    });
  } catch {
    // The claim lease expires on its own; a stale token cannot clear a newer one.
  }
}

/**
 * Computes a deterministic, bounded, Firestore-safe document ID for quarantined 86ing payloads.
 * Never interpolates unsafe restId (slashes, path escapes, unbounded length) into Firestore paths.
 */
export function computeStockQuarantineDocId(restId: any, itemId: any): string {
  const normRest =
    typeof restId === "string"
      ? restId.trim()
      : restId != null
        ? String(restId).trim()
        : "unlinked";
  const normItem =
    typeof itemId === "string"
      ? itemId.trim()
      : itemId != null
        ? String(itemId).trim()
        : "";
  const rawKey = `${normRest}:::${normItem}`;
  const hash = createHash("sha256").update(rawKey).digest("hex").slice(0, 32);
  return `ups_${hash}`;
}

/**
 * Bounds an untrusted callback string before it is written to the review
 * queue — an unauthenticated caller must not be able to store an unbounded
 * field. Numbers keep their string form; null/undefined stay null.
 */
const PARKED_STATUS_MAX_CHARS = 200;
const PARKED_REF_MAX_CHARS = 200;
function boundedParkedString(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? value : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * Deterministic doc id for a parked review record. A value that fits keeps the
 * plain `prefix<value>` id (existing dedupe unchanged); a TRUNCATED value also
 * gets a short hash of the FULL raw value, so two distinct refs sharing their
 * first 200 chars produce two records instead of one merge-overwritten event.
 * The whole id stays within PARKED_REF_MAX_CHARS.
 */
function parkedDocId(prefix: "upo_" | "ss_", raw: unknown): string {
  const text =
    raw === undefined || raw === null
      ? ""
      : typeof raw === "string"
        ? raw
        : String(raw);
  const bounded = boundedParkedString(text, PARKED_REF_MAX_CHARS) || "unknown";
  if (text.length <= PARKED_REF_MAX_CHARS) return `${prefix}${bounded}`;
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const capped = bounded.slice(0, PARKED_REF_MAX_CHARS - hash.length - 1);
  return `${prefix}${capped}_${hash}`;
}

/**
 * Deterministic JSON (object keys sorted) so a re-delivered body always hashes
 * to the same string regardless of property order.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value ?? null) ?? "null";
  if (Array.isArray(value))
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const body = Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",");
  return `{${body}}`;
}

/**
 * Replay-suppression window for vendor callbacks. Petpooja sends NO event ids
 * (confirmed 2026-12), so the dedupe key is derived from the callback itself.
 * A repeat outside the window re-applies idempotently (the status-rank and
 * terminal guards keep it safe); a repeat inside it must not re-run side
 * effects such as refund-request parking.
 */
const PETPOOJA_REPLAY_WINDOW_MS = 15 * 60 * 1000;

/**
 * Dedupe key for one admitted callback: restID + order reference + normalized
 * intent + a hash of the whole payload. Two legitimately DIFFERENT callbacks
 * (different intent, or any different field) therefore never collide, while an
 * exact vendor redelivery always does.
 */
export function petpoojaReplayKey(params: {
  restId: string;
  orderId: string;
  intent: string;
  payload: unknown;
}): string {
  const material = JSON.stringify([
    params.restId,
    params.orderId,
    params.intent,
    stableStringify(params.payload),
  ]);
  return `pr_${createHash("sha256").update(material).digest("hex")}`;
}

/**
 * Normalizes Petpooja order status codes into canonical Burgonomics order statuses.
 */
export function normalizePetpoojaStatus(rawStatus: any): string {
  if (rawStatus === null || rawStatus === undefined) {
    return "unknown";
  }

  const statusStr = String(rawStatus).toUpperCase().trim();

  // Numeric codes
  if (statusStr === "-1") return "cancelled";
  if (statusStr === "1" || statusStr === "2" || statusStr === "3")
    return "accepted";
  if (statusStr === "4") return "out_for_delivery";
  if (statusStr === "5") return "ready";
  if (statusStr === "10") return "delivered";

  // Named constants
  if (statusStr.includes("CANCEL")) return "cancelled";
  if (statusStr.includes("ACCEPT") || statusStr.includes("KITCHEN"))
    return "accepted";
  if (statusStr.includes("READY")) return "ready";
  if (statusStr.includes("DISPATCH") || statusStr.includes("OUT_FOR_DELIVERY"))
    return "out_for_delivery";
  if (statusStr.includes("DELIVER")) return "delivered";

  return "unknown";
}

/**
 * Forward-only rank of the canonical order lifecycle
 * (`references/order_flow.md` §1; `PARTNER_TO_DELIVERY`/`ALIAS_TO_CANONICAL` in
 * `modules/orders/orderStatus.ts`). READY_TO_SERVE is the dine-in fork of the
 * READY rank, so a generic READY must not overwrite it. Terminal codes
 * (DELIVERED/CANCELLED) and unknown/legacy literals are deliberately unranked:
 * they keep their existing handling rather than acquiring an invented position.
 */
const CANONICAL_STATUS_RANK: Record<string, number> = {
  PLACED: 0,
  PENDING: 0,
  CONFIRMED: 1,
  PREPARING: 2,
  READY_FOR_PICKUP: 3,
  READY_TO_SERVE: 3,
  OUT_FOR_DELIVERY: 4,
};

/** Rank of a canonical status code, or null when the vocabulary does not rank it. */
function canonicalStatusRank(code: unknown): number | null {
  if (typeof code !== "string") return null;
  const rank = CANONICAL_STATUS_RANK[code.trim().toUpperCase()];
  return typeof rank === "number" ? rank : null;
}

/**
 * Outcome of an inbound 86ing webhook.
 *
 * `retryable` is the ONLY signal the route uses to answer non-2XX: a
 * version-conflict (or an unclassified local write failure) means the toggle
 * was NOT applied and nothing in-process will ever drain the park document, so
 * Petpooja must redeliver. Answering 200 for that shape is a silent 86ing loss
 * — the item stays orderable on the customer app while the kitchen believes it
 * is out.
 */
export interface PetpoojaStockWebhookResult {
  /**
   * `partial` means some ids in the batch landed and some were parked
   * permanently. It is NOT a success: the reply is the documented failure body
   * and the audit row records `partial` with the n/m count, because a caller
   * told "success" would never learn that part of the batch was dropped.
   */
  outcome: "applied" | "ignored" | "retry" | "partial";
  retryable: boolean;
  reason?: string;
}

const stockIgnored = (reason?: string): PetpoojaStockWebhookResult => ({
  outcome: "ignored",
  retryable: false,
  ...(reason ? { reason } : {}),
});

const stockRetry = (reason: string): PetpoojaStockWebhookResult => ({
  outcome: "retry",
  retryable: true,
  reason,
});

/**
 * Documented Item On/Off success and failure bodies (vendor 200 OK section).
 * The vendor's own example pairs the failure body with HTTP 400, so the route
 * answers 200 + success only when the toggle actually landed.
 */
export const PETPOOJA_STOCK_OK = {
  code: 200,
  status: "success",
  message: "Stock status updated successfully",
} as const;

export const PETPOOJA_STOCK_FAILED = {
  code: 400,
  status: "failed",
  message: "Stock status not updated successfully",
} as const;

/**
 * Maps a handler outcome onto the documented reply. A redelivery request keeps
 * the fail-closed non-2XX (503) it has always had — the vendor must resend —
 * but the body is the documented failure body rather than an internal marker.
 */
export function stockWebhookReply(result: PetpoojaStockWebhookResult): {
  httpStatus: number;
  body: typeof PETPOOJA_STOCK_OK | typeof PETPOOJA_STOCK_FAILED;
} {
  if (result?.retryable === true) {
    return { httpStatus: 503, body: PETPOOJA_STOCK_FAILED };
  }
  if (result?.outcome === "applied") {
    return { httpStatus: 200, body: PETPOOJA_STOCK_OK };
  }
  return { httpStatus: 200, body: PETPOOJA_STOCK_FAILED };
}

/**
 * The documented `itemID` is an ARRAY of ids ("itemID": ["7532306", "7865402"]).
 * Older payloads and our own route contract used a single scalar. Normalise
 * both to a bounded list of trimmed strings; anything else is "no reference".
 * A non-string entry is dropped rather than stringified into a fake id.
 *
 * `total` counts every usable id the caller sent, so a caller that exceeds the
 * cap can be TOLD so. Truncating and still answering success would silently
 * leave part of the kitchen's update unapplied.
 */
export const MAX_STOCK_BATCH = 200;

/**
 * How many ids one stock webhook applies at a time. The ids are independent
 * documents, but a 200-id batch firing 200 write transactions at once would
 * stampede the collection; ten at a time keeps the batch bounded without
 * serialising it back into a per-item round trip.
 */
const ITEM_CONCURRENCY = 10;

export interface NormalizedStockIds {
  ids: string[];
  /** Every usable id the caller sent (may exceed `ids.length`). */
  total: number;
  /** True when `ids` was capped below `total`. */
  truncated: boolean;
}

export function normalizeStockItemIds(raw: unknown): NormalizedStockIds {
  const asArray = Array.isArray(raw)
    ? raw
    : raw === undefined || raw === null
      ? []
      : [raw];
  const ids: string[] = [];
  let total = 0;
  for (const entry of asArray) {
    let value: string | null = null;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed) value = trimmed;
    } else if (typeof entry === "number" && Number.isFinite(entry)) {
      value = String(entry);
    }
    if (value === null) continue;
    total++;
    if (ids.length < MAX_STOCK_BATCH) ids.push(value);
  }
  return { ids, total, truncated: total > ids.length };
}

/**
 * A bounded, human-readable reference for the audit row. The raw `itemID` is
 * caller-controlled and unbounded, so it must NEVER be stored whole: a 5,000-id
 * array would be a payload-sized write into `pos_webhook_audits`. One id passes
 * through (truncated); several are summarised as `first…+N more`.
 */
export function summariseStockItemRef(raw: unknown): string | null {
  const { ids, total } = normalizeStockItemIds(raw);
  if (ids.length === 0) return null;
  if (ids.length === 1) return ids[0].slice(0, 64);
  const extra = total - 1;
  return `${ids[0].slice(0, 48)}…+${extra} more`.slice(0, 96);
}

/**
 * The `pos_webhook_audits.outcome` for a stock toggle. A batch that only PARTLY
 * applied is recorded as `partial` (not `ok`, which would hide the dropped ids,
 * and not plain `error`, which would hide that some SKUs DID change) so the row
 * carries both the verdict and the `n/m` count.
 */
export function stockAuditOutcome(
  result: PetpoojaStockWebhookResult,
): "ok" | "error" | "partial" {
  if (result?.outcome === "applied") return "ok";
  if (result?.outcome === "partial") return "partial";
  return "error";
}

/**
 * The `n/m` slice of a partial batch's reason (`"3/5 applied (...)"` → `"3/5"`),
 * for the audit row. Null when the result is not partial.
 */
export function stockAuditPartialCount(
  result: PetpoojaStockWebhookResult,
): string | null {
  if (result?.outcome !== "partial") return null;
  const match = /(\d+)\/(\d+)/.exec(result.reason || "");
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * True ONLY when the verified webhook context proves the caller presented the
 * credential `verifyPetpoojaAuth` accepted — the static Bearer token. Petpooja
 * sends no HMAC-signed callbacks, so there is no signature path.
 *
 * Default-deny: an omitted context (`{}` by default), `null`, a non-object, a
 * non-boolean `authenticated`, or an explicit `false` is UNTRUSTED. A caller
 * cannot opt in with a truthy string/number — only the boolean `true` the
 * middleware itself sets authorises canonical writes.
 */
export function isTrustedPetpoojaAuth(auth: unknown): boolean {
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false;
  return (auth as { authenticated?: unknown }).authenticated === true;
}

/**
 * A POS-originated stock toggle SUPERSEDES any app-side sold-out timer.
 *
 * The Partner app's 86 drawer stores a deadline in `disabledUntil` and the
 * 5-minute `restoreDueSoldOutItems` scheduler (modules/menu/soldOutTimer.scheduler.ts)
 * restores the item when it arrives. If the POS itself takes the item off sale
 * (or puts it back), the POS owns that decision while the outlet is linked —
 * leaving the old deadline behind would let the timer resurrect an item the
 * kitchen just 86'd at the till, i.e. sell food that does not exist.
 *
 * Cleared in the SAME merge as `inStock`, so the two can never disagree.
 */
const POS_STOCK_SUPERSEDES_TIMER = {
  disabledUntil: null,
  eightSixDuration: null,
  eightSixReason: null,
} as const;

/**
 * True when an app-side sold-out timer is still on the product doc.
 *
 * Checked on the FRESH read inside the toggle transaction: a POS 86 that
 * arrives while the item is ALREADY `inStock:false` takes the idempotent
 * "unchanged" path, and skipping the timer clear there would leave a deadline
 * behind for `restoreDueSoldOutItems` to act on — resurrecting an item the till
 * just took off sale.
 */
function hasAppSoldOutTimer(product: any): boolean {
  return product?.disabledUntil != null || product?.eightSixDuration != null;
}

/**
 * Instant stock-out (86ing) webhook handler from Petpooja physical POS.
 *
 * Default-deny: `auth` is the verified context from `verifyPetpoojaAuth`.
 * Without an explicit `authenticated: true` the toggle is recorded as a hint
 * row for review and NO product stock is written.
 */
export async function handlePetpoojaStockWebhook(
  payload: any,
  auth: unknown = {},
): Promise<PetpoojaStockWebhookResult> {
  // Field-name tolerance: the published callback samples and our own route
  // contract disagree on `rest_id`/`restID` and `in_stock`/`inStock`. Read
  // both so a rename on Petpooja's side can never silently drop an 86ing
  // toggle (the payload still has to authenticate through verifyPetpoojaAuth).
  const p = payload || {};
  // Same precedence as the bearer gate (extractPetpoojaWebhookRestId):
  // rest_id -> restId -> restID -> restaurantid. A different order let a body
  // name outlet A in one spelling and outlet B in another, so the token was
  // validated for B while the write landed on A.
  const rest_id = p.rest_id ?? p.restId ?? p.restID ?? p.restaurantid;
  const rawItemRef = p.item_id ?? p.itemID ?? p.itemId;
  const in_stock = p.in_stock ?? p.inStock;

  // The documented Item On/Off payload carries `itemID` as an ARRAY of ids.
  // Older callers sent one scalar. Both are accepted; every listed id is
  // applied, and a caller cannot smuggle a batch past the doc-id guard because
  // each id is validated individually below.
  const batch = normalizeStockItemIds(rawItemRef);
  const itemIds = batch.ids;

  if (!isTrustedPetpoojaAuth(auth)) {
    // Hint row only. An unverified caller must not 86 (or un-86) a live item:
    // a wrong "available" sells food the kitchen cannot make, and a wrong
    // "86" hides sellable inventory. `isSafeDocId` is enforced because the id
    // comes straight from the payload; an unsafe id gets a fixed marker.
    const hinted = itemIds.filter((id) => isSafeDocId(id));
    const hintKeys = hinted.length > 0 ? hinted : [null];
    for (const hintItemId of hintKeys) {
      try {
        await db
          .collection("petpooja_stock_hints")
          .doc(`sh_${hintItemId ?? "unidentified"}`)
          .set(
            {
              restId: boundedParkedString(
                rest_id ?? null,
                PARKED_REF_MAX_CHARS,
              ),
              itemId: boundedParkedString(hintItemId, PARKED_REF_MAX_CHARS),
              rawInStock:
                typeof in_stock === "object" ? null : (in_stock ?? null),
              trusted: false,
              reason:
                "unauthenticated Petpooja 86ing webhook — stock not applied",
              receivedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
      } catch (err: any) {
        console.warn(
          "[Petpooja 86ing] failed to record unauthenticated hint:",
          err?.message || err,
        );
      }
    }
    console.warn(
      `[Petpooja 86ing] REFUSED unauthenticated stock toggle item=${
        hinted.join(",") || "unknown"
      } rest=${rest_id ?? "unknown"} — hint recorded, stock unchanged`,
    );
    return stockIgnored("unauthenticated");
  }

  if (itemIds.length === 0) {
    // Loop 6: a malformed 86ing payload (no item_id) used to log-and-drop —
    // silent stock-toggle loss. Snapshot loud so ops sees it; return (no
    // throw — the payload will never become valid on retry).
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message:
        "Petpooja 86ing webhook arrived without item_id — stock toggle dropped, manual review required",
    });
    return stockIgnored("missing item_id");
  }

  // Addon toggles (`type: "addon"`) name an ADD-ON id, not a product: add-ons
  // live inside a product's `customizations[].options[]`, never as a
  // `products/*` doc. Resolving one as a product would either park a phantom
  // SKU or — worse, when an addon id collides with a product id — 86/re-list
  // the wrong item. They are resolved against customization options below,
  // after the stock flag and the branch are known; a missing `type` keeps the
  // legacy item behaviour.
  const stockPayloadType = String(
    p.type ?? p.item_type ?? p.itemType ?? "",
  )
    .trim()
    .toLowerCase();
  const isAddonToggle = stockPayloadType === "addon";

  if (batch.truncated) {
    // NEVER answer success for a batch we did not fully process. Applying the
    // first MAX_STOCK_BATCH ids and replying `success` would leave the rest of
    // the kitchen's update silently unapplied — the exact "mock-as-live" class
    // of lie this integration is supposed to avoid. Refuse the whole batch
    // with the documented failure body; the vendor splits it, and nothing is
    // half-applied.
    console.error(
      `[Petpooja 86ing] REFUSED a ${batch.total}-id batch (cap ${MAX_STOCK_BATCH}) — no id applied, documented failure answered`,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message: `Petpooja 86ing webhook carried ${batch.total} item ids, over the ${MAX_STOCK_BATCH} cap — batch refused, nothing applied`,
    });
    return stockIgnored(
      `batch of ${batch.total} item ids exceeds the ${MAX_STOCK_BATCH} cap — nothing applied`,
    );
  }

  // §22 encoding: 1 = In Stock, 0 = Out Of Stock, 2 = Do Not Track. Only an
  // EXPLICIT available (1/"1"/true) or unavailable (0/"0"/false) value may
  // assert a stock state; 2 and every unknown/omitted value assert NOTHING
  // and keep current state, like 2. Coercing "not 1" to out-of-stock
  // mass-86'd every item in a real captured payload (which carries "2" on
  // every line).
  const flagIsAvailable = in_stock === 1 || in_stock === "1" || in_stock === true;
  const flagIsUnavailable =
    in_stock === 0 || in_stock === "0" || in_stock === false;
  if (!flagIsAvailable && !flagIsUnavailable) {
    return stockIgnored(
      "stock flag is Do Not Track or unrecognised — the vendor made no stock assertion, nothing applied"
    );
  }
  const inStockBool = flagIsAvailable;

  // Rest-id resolution is a live `branch_secrets` query, and every id in one
  // payload shares the same rest_id — so it is resolved ONCE here instead of
  // re-querying the same key for every item in the batch.
  const branchId = await resolveBranchIdForRestId(rest_id);

  // Addon ids resolve through `customizations[].options[]` on the branch's
  // products, never through a `products/*` doc of their own.
  if (isAddonToggle) {
    return applyStockTogglesForIds(itemIds, (item_id) =>
      applyAddonStockToggleForItem(
        rest_id,
        item_id,
        in_stock,
        inStockBool,
        branchId,
      ),
    );
  }

  // The product docs are read in ONE batch, deduped, and only for ids that
  // survive the doc-id guard: an id with a slash must never reach a path.
  // These snapshots feed the per-item pre-checks only; each write is still
  // guarded by the fresh read + version precondition inside its transaction.
  let productSnapshots = new Map<string, DocumentSnapshotLike>();
  if (branchId) {
    const readableItemIds = dedupeDocIds(itemIds).filter((itemId) =>
      isSafeDocId(String(itemId)),
    );
    productSnapshots = snapshotsById(
      readableItemIds,
      await getAllDocs(
        db,
        readableItemIds.map((itemId) =>
          db.collection("products").doc(`prod_${branchId}_${itemId}`),
        ),
      ),
    );
  }

  // Every listed id is applied independently: one unknown SKU must not discard
  // the rest of the batch, and one failing SKU must not turn a landed toggle
  // into a silent success. The caller sees one aggregate outcome.
  return applyStockTogglesForIds(itemIds, (item_id) =>
    applyStockToggleForItem(
      rest_id,
      item_id,
      in_stock,
      inStockBool,
      branchId,
      productSnapshots.get(item_id),
    ),
  );
}

/**
 * Applies one toggle per distinct id with bounded concurrency and folds the
 * per-id outcomes into the batch result.
 *
 * Ids are DEDUPED before they are applied. A payload that lists the same id
 * twice used to launch two write transactions on the same document from the
 * same snapshot: the first committed, the second's version precondition then
 * failed and the whole batch answered retry. One document is written at most
 * once per payload, and every listed id is mapped back onto that single
 * outcome.
 *
 * Bounded concurrency: up to MAX_STOCK_BATCH distinct ids are walked in groups
 * of ITEM_CONCURRENCY so a wide batch does not open 200 simultaneous write
 * transactions. Outcomes are keyed by id rather than collected in completion
 * order, so the aggregate reads exactly as it did sequentially.
 */
async function applyStockTogglesForIds(
  itemIds: string[],
  apply: (itemId: string) => Promise<PetpoojaStockWebhookResult>,
): Promise<PetpoojaStockWebhookResult> {
  const uniqueIds = dedupeDocIds(itemIds);
  const uniqueOutcomes = new Map<string, PetpoojaStockWebhookResult>();
  for (let index = 0; index < uniqueIds.length; index += ITEM_CONCURRENCY) {
    const slice = uniqueIds.slice(index, index + ITEM_CONCURRENCY);
    const settled = await Promise.allSettled(
      slice.map((item_id) => apply(item_id)),
    );
    slice.forEach((item_id, position) => {
      const result = settled[position];
      if (result.status === "fulfilled") {
        uniqueOutcomes.set(item_id, result.value);
        return;
      }
      // A throw is a toggle that did NOT land. Settling it as a retry keeps the
      // fail-closed contract: the vendor redelivers instead of the whole batch
      // 500ing, and nothing is reported as applied that was not.
      console.warn(
        "[Petpooja 86ing] Stock toggle threw — asking Petpooja to redeliver:",
        (result.reason as any)?.message || result.reason,
      );
      uniqueOutcomes.set(item_id, stockRetry("stock toggle failed"));
    });
  }
  // Dedupe preserves every distinct payload id, so this lookup cannot miss; the
  // fallback is fail-closed (retry) rather than a silent success.
  const outcomes: PetpoojaStockWebhookResult[] = itemIds.map(
    (item_id) =>
      uniqueOutcomes.get(item_id) ?? stockRetry("stock toggle failed"),
  );

  const retry = outcomes.find((o) => o.retryable);
  if (retry) return retry;
  const applied = outcomes.filter((o) => o.outcome === "applied").length;
  if (applied === outcomes.length)
    return { outcome: "applied", retryable: false };
  if (applied > 0) {
    // Partial: at least one id landed, at least one was parked/failed
    // permanently. Redelivery cannot fix the parked one, so this is not
    // retryable — but it is also NOT a clean success, and it is not reported as
    // one (`partial` in the audit, documented failure body to the caller).
    return {
      outcome: "partial",
      retryable: false,
      reason: `${applied}/${outcomes.length} applied (${outcomes
        .map((o) => o.reason || o.outcome)
        .join("; ")})`,
    };
  }
  return outcomes[0] ?? stockIgnored("stock toggle not applied");
}

/**
 * Applies one documented stock toggle to one branch-scoped product.
 * Split out of the batch handler so every id goes through the SAME identity,
 * ownership, version-precondition and parking rules.
 */
async function applyStockToggleForItem(
  rest_id: any,
  item_id: string,
  in_stock: any,
  inStockBool: boolean,
  branchId: string | null,
  prodSnap: DocumentSnapshotLike | undefined,
): Promise<PetpoojaStockWebhookResult> {
  // Fail-closed id shape: item_id comes from the POS vendor — slashes or
  // empties would throw/path-escape the doc write below and 500-retry.
  if (!isSafeDocId(String(item_id))) {
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message:
        "Petpooja 86ing webhook arrived with an unsafe item_id — stock toggle dropped, manual review required",
    });
    return stockIgnored("unsafe item_id");
  }

  // `branchId` is resolved once per payload by the caller and passed in, so the
  // doc-id guard above still runs BEFORE anything is built from this id.
  if (!branchId) {
    console.warn(
      `[Petpooja 86ing] rest_id ${rest_id || "(empty)"} unlinked — capturing review evidence, no canonical mutation`,
    );
    const qDocId = computeStockQuarantineDocId(rest_id, item_id);
    await db
      .collection("unmatched_petpooja_stock")
      .doc(qDocId)
      .set(
        {
          restId:
            typeof rest_id === "string"
              ? rest_id.slice(0, 128)
              : rest_id != null
                ? String(rest_id).slice(0, 128)
                : null,
          branchId: null,
          itemId: String(item_id).slice(0, 128),
          inStock: inStockBool,
          rawInStock:
            in_stock !== undefined
              ? typeof in_stock === "object"
                ? null
                : in_stock
              : null,
          status: "needs_review",
          reason: `restID ${typeof rest_id === "string" ? rest_id.slice(0, 64) : "(empty)"} did not resolve to a linked branch`,
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message: `Petpooja 86ing webhook for unlinked outlet ${typeof rest_id === "string" ? rest_id.slice(0, 64) : "(empty)"} item ${item_id} parked for review — no canonical inventory mutated`,
    });
    return stockIgnored("unlinked outlet");
  }

  const productId = `prod_${branchId}_${item_id}`;
  const productRef = db.collection("products").doc(productId);
  // Pre-check snapshot from the caller's batched read. The write below re-reads
  // the doc fresh inside its transaction; that read and its version
  // precondition (not this snapshot) are what guard the commit.
  if (!prodSnap?.exists) {
    console.warn(
      `[Petpooja 86ing] Product ${productId} does not exist at branch ${branchId} — parked for review, no orphan created`,
    );
    const qDocId = computeStockQuarantineDocId(branchId, item_id);
    await db
      .collection("unmatched_petpooja_stock")
      .doc(qDocId)
      .set(
        {
          restId:
            typeof rest_id === "string"
              ? rest_id.slice(0, 128)
              : rest_id != null
                ? String(rest_id).slice(0, 128)
                : null,
          branchId,
          itemId: String(item_id).slice(0, 128),
          inStock: inStockBool,
          rawInStock:
            in_stock !== undefined
              ? typeof in_stock === "object"
                ? null
                : in_stock
              : null,
          status: "needs_review",
          reason: `product ${productId} does not exist in canonical products`,
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message: `Petpooja 86ing webhook for missing product ${productId} parked for review — no orphan created`,
      branchId,
    });
    return stockIgnored("product does not exist");
  }

  const prodData = prodSnap.data() || {};
  const branchMismatch = !prodData.branchId || prodData.branchId !== branchId;
  const itemMismatch =
    (prodData.petpoojaItemId &&
      String(prodData.petpoojaItemId) !== String(item_id)) ||
    (prodData.itemId && String(prodData.itemId) !== String(item_id));

  if (branchMismatch || itemMismatch) {
    console.warn(
      `[Petpooja 86ing] Incoming stock webhook product ownership mismatch for ${productId} (doc branch: ${prodData.branchId}, item: ${prodData.petpoojaItemId || prodData.itemId}) — parking for review, refusing to overwrite ownership`,
    );
    const qDocId = computeStockQuarantineDocId(branchId, item_id);
    await db
      .collection("unmatched_petpooja_stock")
      .doc(qDocId)
      .set(
        {
          restId:
            typeof rest_id === "string"
              ? rest_id.slice(0, 128)
              : rest_id != null
                ? String(rest_id).slice(0, 128)
                : null,
          branchId,
          itemId: String(item_id).slice(0, 128),
          inStock: inStockBool,
          rawInStock:
            in_stock !== undefined
              ? typeof in_stock === "object"
                ? null
                : in_stock
              : null,
          status: "needs_review",
          reason: `product ${productId} ownership mismatch (branch: ${prodData.branchId} vs ${branchId}, item: ${prodData.petpoojaItemId || prodData.itemId} vs ${item_id})`,
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja 86ing webhook for product ${productId} has contradictory ownership — parked for review, no ownership overwritten`,
      branchId,
    });
    return stockIgnored("ownership mismatch");
  }

  const initialUpdateTime = prodSnap.updateTime;
  let committed = false;
  let unchangedOnCommit = false;
  let conflictReason: string | null = null;

  if (db && typeof (db as any).runTransaction === "function") {
    try {
      const txOutcome = await (db as any).runTransaction(async (tx: any) => {
        const freshSnap = await tx.get(productRef);
        if (!freshSnap.exists) {
          return "missing";
        }
        const freshData = freshSnap.data() || {};
        const freshBranchMismatch =
          !freshData.branchId || freshData.branchId !== branchId;
        const freshItemMismatch =
          (freshData.petpoojaItemId &&
            String(freshData.petpoojaItemId) !== String(item_id)) ||
          (freshData.itemId && String(freshData.itemId) !== String(item_id));
        if (freshBranchMismatch || freshItemMismatch) {
          return "ownership_mismatch";
        }

        const freshUpdateTime = freshSnap.updateTime;
        const versionMatches =
          initialUpdateTime && freshUpdateTime
            ? typeof initialUpdateTime.isEqual === "function"
              ? initialUpdateTime.isEqual(freshUpdateTime)
              : initialUpdateTime === freshUpdateTime
            : true;

        if (!versionMatches) {
          return "stale_conflict";
        }

        const updateData = {
          petpoojaItemId: String(item_id),
          branchId,
          restId:
            typeof rest_id === "string"
              ? rest_id.slice(0, 128)
              : (rest_id ?? null),
          // Triplet together: Partner ANDs inStock/isAvailable/available, so
          // writing only `inStock` cannot undo a staff 86 in the siblings.
          ...stockTripletPatch(inStockBool),
          // Fence for menuSyncWebhook: a menu merge that snapshotted the
          // pre-86 state must see this bump and never write its stale
          // `inStock` back over this toggle.
          stockVersion: Number(freshData.stockVersion || 0) + 1,
          // The POS owns stock while the outlet is linked: an app-side
          // sold-out timer must not resurrect what the till just 86'd.
          ...POS_STOCK_SUPERSEDES_TIMER,
          lastPetpoojaSync: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };

        // Idempotence: the TRIPLET already held by the canonical doc is the
        // requested one, so there is nothing to commit. Compared on the FRESH
        // read (not the outer snapshot) so a concurrent staff write is still
        // seen as a version conflict above, never silently "already applied".
        // A replayed toggle must not bump updatedAt/lastPetpoojaSync, which
        // would invalidate concurrent readers' version preconditions and
        // re-drive downstream listeners for a state change that did not happen.
        // `inStock` alone matching is NOT idempotent: a sibling still holding
        // the opposite value (a staff 86) must be rewritten by this toggle.
        if (stockTripletMatches(freshData, inStockBool)) {
          // Idempotent replay — EXCEPT for a lingering app-side timer. The POS
          // owns stock now, so `disabledUntil` must go even when the triplet
          // already matches; otherwise the sold-out worker would later
          // resurrect an item the till just 86'd. Clearing the timer IS a
          // state change, so it is committed under the same precondition; a
          // replay with no timer still writes nothing.
          if (hasAppSoldOutTimer(freshData)) {
            const timerPatch = {
              ...stockTripletPatch(inStockBool),
              ...POS_STOCK_SUPERSEDES_TIMER,
              stockVersion: Number(freshData.stockVersion || 0) + 1,
              updatedAt: FieldValue.serverTimestamp(),
            };
            if (initialUpdateTime) {
              tx.update(productRef, timerPatch, {
                lastUpdateTime: initialUpdateTime,
              });
            } else {
              tx.update(productRef, timerPatch);
            }
            return "committed";
          }
          return "unchanged";
        }

        // F6: the version precondition is the whole point of this commit. The
        // old code caught a rejected precondition and re-issued an UNCONDITIONAL
        // tx.update, which silently overwrote the fresher local toggle the check
        // had just refused to clobber. A rejected precondition must surface as a
        // conflict (→ retryable), never be retried without it.
        if (initialUpdateTime) {
          tx.update(productRef, updateData, {
            lastUpdateTime: initialUpdateTime,
          });
        } else {
          tx.update(productRef, updateData);
        }
        return "committed";
      });

      if (txOutcome === "committed") {
        committed = true;
      } else if (txOutcome === "unchanged") {
        unchangedOnCommit = true;
      } else {
        conflictReason = txOutcome;
      }
    } catch (txErr: any) {
      console.warn(
        `[Petpooja 86ing] Transaction update failed for ${productId}:`,
        txErr?.message || txErr,
      );
      conflictReason = conflictReasonForTxError(txErr, "transaction_failed");
    }
  } else {
    // Fallback path without runTransaction: check updateTime / precondition
    try {
      const freshSnap = await productRef.get();
      if (!freshSnap.exists) {
        conflictReason = "missing";
      } else {
        const freshData = freshSnap.data() || {};
        const freshBranchMismatch =
          !freshData.branchId || freshData.branchId !== branchId;
        const freshItemMismatch =
          (freshData.petpoojaItemId &&
            String(freshData.petpoojaItemId) !== String(item_id)) ||
          (freshData.itemId && String(freshData.itemId) !== String(item_id));
        if (freshBranchMismatch || freshItemMismatch) {
          conflictReason = "ownership_mismatch";
        } else {
          const freshUpdateTime = freshSnap.updateTime;
          const versionMatches =
            initialUpdateTime && freshUpdateTime
              ? typeof initialUpdateTime.isEqual === "function"
                ? initialUpdateTime.isEqual(freshUpdateTime)
                : initialUpdateTime === freshUpdateTime
              : true;

          if (!versionMatches) {
            conflictReason = "stale_conflict";
          } else if (stockTripletMatches(freshData, inStockBool)) {
            // Same rule as the transactional path above (triplet compare):
            // an idempotent toggle still clears a lingering app-side timer.
            if (hasAppSoldOutTimer(freshData)) {
              const timerPatch = {
                ...stockTripletPatch(inStockBool),
                ...POS_STOCK_SUPERSEDES_TIMER,
                stockVersion: Number(freshData.stockVersion || 0) + 1,
                updatedAt: FieldValue.serverTimestamp(),
              };
              if (initialUpdateTime) {
                await productRef.update(timerPatch, {
                  lastUpdateTime: initialUpdateTime,
                });
              } else {
                await productRef.update(timerPatch);
              }
              committed = true;
            } else {
              unchangedOnCommit = true;
            }
          } else {
            const updateData = {
              petpoojaItemId: String(item_id),
              branchId,
              restId:
                typeof rest_id === "string"
                  ? rest_id.slice(0, 128)
                  : (rest_id ?? null),
              // Triplet together, as in the transactional path above.
              ...stockTripletPatch(inStockBool),
              // Same menu-merge fence as the transactional path above.
              stockVersion: Number(freshData.stockVersion || 0) + 1,
              // Same rule as the transactional path above: the POS toggle
              // cancels any app-side sold-out timer.
              ...POS_STOCK_SUPERSEDES_TIMER,
              lastPetpoojaSync: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            };
            if (initialUpdateTime) {
              await productRef.update(updateData, {
                lastUpdateTime: initialUpdateTime,
              });
            } else {
              await productRef.update(updateData);
            }
            committed = true;
          }
        }
      }
    } catch (updateErr: any) {
      conflictReason = updateErr?.message || "update_failed";
    }
  }

  if (committed) {
    console.log(
      `[Petpooja 86ing] Item ${item_id} at branch ${rest_id} set inStock=${inStockBool}`,
    );
    return { outcome: "applied", retryable: false };
  }

  if (unchangedOnCommit) {
    // Already in the requested state: a successful no-op, not a rewrite.
    console.log(
      `[Petpooja 86ing] Item ${item_id} at branch ${rest_id} already inStock=${inStockBool} — nothing to write`,
    );
    return { outcome: "applied", retryable: false };
  }

  if (
    conflictReason === "stale_conflict" ||
    (conflictReason && conflictReason.includes("PRECONDITION")) ||
    (conflictReason && conflictReason.includes("conflict"))
  ) {
    console.warn(
      `[Petpooja 86ing] Concurrent stock update detected for ${productId} — parking webhook for review AND asking Petpooja to redeliver (a 200 here would silently drop the 86ing)`,
    );
    const qDocId = computeStockQuarantineDocId(branchId, item_id);
    await db
      .collection("unmatched_petpooja_stock")
      .doc(qDocId)
      .set(
        {
          restId:
            typeof rest_id === "string"
              ? rest_id.slice(0, 128)
              : rest_id != null
                ? String(rest_id).slice(0, 128)
                : null,
          branchId,
          itemId: String(item_id).slice(0, 128),
          inStock: inStockBool,
          rawInStock:
            in_stock !== undefined
              ? typeof in_stock === "object"
                ? null
                : in_stock
              : null,
          status: "needs_review",
          reason: "concurrent stock update",
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    await captureErrorSnapshot({
      source: "petpooja",
      // The toggle did NOT land. The park doc is evidence for an operator; the
      // vendor redelivery is what actually repairs it, so this is not a silent
      // success and not a silent drop.
      severity: "high",
      message: `Petpooja 86ing webhook for product ${productId} conflicted with concurrent stock update — not applied, quarantined and answered retryable for redelivery`,
      branchId,
    });
    return stockRetry("concurrent stock update — redeliver");
  }

  if (conflictReason === "ownership_mismatch") {
    const qDocId = computeStockQuarantineDocId(branchId, item_id);
    await db
      .collection("unmatched_petpooja_stock")
      .doc(qDocId)
      .set(
        {
          restId:
            typeof rest_id === "string"
              ? rest_id.slice(0, 128)
              : rest_id != null
                ? String(rest_id).slice(0, 128)
                : null,
          branchId,
          itemId: String(item_id).slice(0, 128),
          inStock: inStockBool,
          rawInStock:
            in_stock !== undefined
              ? typeof in_stock === "object"
                ? null
                : in_stock
              : null,
          status: "needs_review",
          reason: `product ${productId} ownership mismatch on write`,
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja 86ing webhook for product ${productId} rejected — ownership mismatch on write`,
      branchId,
    });
    // Redelivery cannot fix contradictory ownership; an operator has to.
    return stockIgnored("ownership mismatch on write");
  }

  // F6 (previously a SILENT DROP): `missing` (the doc vanished between the two
  // reads) and any unclassified transaction/update failure reached here and fell
  // off the end of the function — no write, no park, no retry, and the route
  // still answered 200. Ask for a redelivery: the next attempt re-reads the
  // product (a genuinely deleted SKU then parks as "does not exist") and a
  // transient datastore error simply clears.
  console.warn(
    `[Petpooja 86ing] Could not apply stock toggle for ${productId} (${conflictReason || "unknown"}) — asking Petpooja to redeliver`,
  );
  await captureErrorSnapshot({
    source: "petpooja",
    severity: "high",
    message: `Petpooja 86ing webhook for product ${productId} was NOT applied (${conflictReason || "unknown failure"}) — answered retryable for redelivery`,
    branchId,
  });
  return stockRetry(conflictReason || "stock toggle not applied");
}

/** True when any customization option on the product carries `optionId`. */
function customizationsContainOption(
  customizations: unknown,
  optionId: string,
): boolean {
  if (!Array.isArray(customizations)) return false;
  return customizations.some((group: any) =>
    (Array.isArray(group?.options) ? group.options : []).some(
      (option: any) => String(option?.id ?? "").trim() === optionId,
    ),
  );
}

/**
 * Rewrites `customizations` so every option carrying `optionId` holds
 * `isAvailable = inStockBool`. Returns `next: null` when the option is no
 * longer declared (a concurrent menu merge rewrote the array) and
 * `changed: false` when every occurrence already holds the requested state
 * (idempotent replay).
 */
function setOptionAvailability(
  customizations: unknown,
  optionId: string,
  inStockBool: boolean,
): { next: any[] | null; changed: boolean } {
  if (!Array.isArray(customizations)) return { next: null, changed: false };
  let found = false;
  let changed = false;
  const next = customizations.map((group: any) => {
    const options = Array.isArray(group?.options) ? group.options : [];
    let groupChanged = false;
    const nextOptions = options.map((option: any) => {
      if (String(option?.id ?? "").trim() !== optionId) return option;
      found = true;
      if (option.isAvailable === inStockBool) return option;
      groupChanged = true;
      changed = true;
      return { ...option, isAvailable: inStockBool };
    });
    return groupChanged ? { ...group, options: nextOptions } : group;
  });
  return { next: found ? next : null, changed };
}

/**
 * Branch products whose stored `customizations[].options[]` declare
 * `optionId`. Add-ons are shared group rows, so several products can carry the
 * same option id; every one of them must follow the POS toggle. Paginated like
 * the menu-sync catalogue walk so a large branch is never silently truncated.
 */
async function findBranchProductsDeclaringOption(
  branchId: string,
  optionId: string,
): Promise<Array<{ ref: any; data: any }>> {
  const matches: Array<{ ref: any; data: any }> = [];
  const PAGE = 500;
  let lastDoc: any = null;
  for (;;) {
    let pageQuery: any = db
      .collection("products")
      .where("branchId", "==", branchId)
      .orderBy("__name__")
      .limit(PAGE);
    if (lastDoc && typeof pageQuery.startAfter === "function") {
      pageQuery = pageQuery.startAfter(lastDoc);
    }
    const snap = await pageQuery.get();
    const docs = snap?.docs || [];
    for (const doc of docs) {
      const data =
        (typeof doc?.data === "function" ? doc.data() : undefined) || {};
      if (customizationsContainOption(data.customizations, optionId)) {
        matches.push({
          ref: doc?.ref ?? db.collection("products").doc(String(doc?.id ?? "")),
          data,
        });
      }
    }
    if (docs.length < PAGE) break;
    lastDoc = docs[docs.length - 1];
    if (!lastDoc || typeof pageQuery.startAfter !== "function") break;
  }
  return matches;
}

/**
 * Flipped `isAvailable` for one option id inside one product, transactionally.
 * The version bump is the same fence the product-level toggles use, so a menu
 * merge that snapshotted the pre-toggle customizations can never write its
 * stale group back over this flip.
 */
async function flipAddonAvailability(
  ref: any,
  optionId: string,
  inStockBool: boolean,
): Promise<
  "applied" | "unchanged" | "missing" | "option_gone" | "no_transaction"
> {
  if (!db || typeof (db as any).runTransaction !== "function") {
    return "no_transaction";
  }
  return await (db as any).runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (!snap?.exists) return "missing";
    const data =
      (typeof snap.data === "function" ? snap.data() : undefined) || {};
    const { next, changed } = setOptionAvailability(
      data.customizations,
      optionId,
      inStockBool,
    );
    if (next === null) return "option_gone";
    if (!changed) return "unchanged";
    tx.update(ref, {
      customizations: next,
      stockVersion: Number(data.stockVersion || 0) + 1,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return "applied";
  });
}

/**
 * Parks a stock toggle that could not be applied to any product in the
 * existing `unmatched_petpooja_stock` review queue. Same composition as the
 * missing-product path so operators read one shape for every unmatched toggle.
 */
async function parkUnmatchedStockToggle(params: {
  rest_id: any;
  branchId: string | null;
  item_id: unknown;
  in_stock: any;
  inStockBool: boolean;
  reason: string;
}): Promise<void> {
  const { rest_id, branchId, item_id, in_stock, inStockBool, reason } = params;
  const qDocId = computeStockQuarantineDocId(branchId ?? rest_id, item_id);
  await db
    .collection("unmatched_petpooja_stock")
    .doc(qDocId)
    .set(
      {
        restId:
          typeof rest_id === "string"
            ? rest_id.slice(0, 128)
            : rest_id != null
              ? String(rest_id).slice(0, 128)
              : null,
        branchId,
        itemId: String(item_id).slice(0, 128),
        inStock: inStockBool,
        rawInStock:
          in_stock !== undefined
            ? typeof in_stock === "object"
              ? null
              : in_stock
            : null,
        status: "needs_review",
        reason,
        receivedAt: FieldValue.serverTimestamp(),
      },
      { merge: true },
    );
}

/**
 * Applies one `type:"addon"` toggle: resolves the branch products declaring the
 * option id and flips `isAvailable` on every occurrence in a transaction.
 * Unresolvable toggles are PARKED with evidence rather than ignored, mirroring
 * the missing-product path.
 */
async function applyAddonStockToggleForItem(
  rest_id: any,
  item_id: string,
  in_stock: any,
  inStockBool: boolean,
  branchId: string | null,
): Promise<PetpoojaStockWebhookResult> {
  if (!isSafeDocId(String(item_id))) {
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message:
        "Petpooja addon 86ing webhook arrived with an unsafe item_id — stock toggle dropped, manual review required",
    });
    return stockIgnored("unsafe item_id");
  }

  if (!branchId) {
    console.warn(
      `[Petpooja 86ing] rest_id ${rest_id || "(empty)"} unlinked — capturing addon review evidence, no canonical mutation`,
    );
    await parkUnmatchedStockToggle({
      rest_id,
      branchId: null,
      item_id,
      in_stock,
      inStockBool,
      reason: `restID ${typeof rest_id === "string" ? rest_id.slice(0, 64) : "(empty)"} did not resolve to a linked branch`,
    });
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message: `Petpooja addon 86ing webhook for unlinked outlet ${typeof rest_id === "string" ? rest_id.slice(0, 64) : "(empty)"} option ${item_id} parked for review — no canonical inventory mutated`,
    });
    return stockIgnored("unlinked outlet");
  }

  let matches: Array<{ ref: any; data: any }>;
  try {
    matches = await findBranchProductsDeclaringOption(branchId, item_id);
  } catch (err: any) {
    console.warn(
      `[Petpooja 86ing] addon option lookup failed for ${item_id} at branch ${branchId}:`,
      err?.message || err,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja addon 86ing lookup failed for option ${item_id} at branch ${branchId}: ${err?.message || err} — asking Petpooja to redeliver`,
      branchId,
    });
    return stockRetry("addon option lookup failed");
  }

  if (matches.length === 0) {
    console.warn(
      `[Petpooja 86ing] addon option ${item_id} is not declared by any product at branch ${branchId} — parked for review, no stock changed`,
    );
    await parkUnmatchedStockToggle({
      rest_id,
      branchId,
      item_id,
      in_stock,
      inStockBool,
      reason: `addon option ${item_id} is not declared in any product customizations at branch ${branchId}`,
    });
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "medium",
      message: `Petpooja addon 86ing for option ${item_id} at branch ${branchId} matched no product customization — parked for review, no stock changed`,
      branchId,
    });
    return stockIgnored("addon option not found");
  }

  let settledCount = 0;
  for (const match of matches) {
    try {
      const outcome = await flipAddonAvailability(
        match.ref,
        item_id,
        inStockBool,
      );
      if (outcome === "applied" || outcome === "unchanged") {
        settledCount++;
        continue;
      }
      if (outcome === "missing" || outcome === "option_gone") {
        // This product no longer declares the option (deleted or rewritten by
        // a menu merge). Other declaring products may still hold it.
        continue;
      }
      return stockRetry(
        `addon option update for ${item_id} did not commit (${outcome})`,
      );
    } catch (err: any) {
      console.warn(
        `[Petpooja 86ing] addon option update failed for ${item_id}:`,
        err?.message || err,
      );
      return stockRetry("addon option update failed");
    }
  }

  if (settledCount > 0) return { outcome: "applied", retryable: false };
  return stockRetry(
    `addon option ${item_id} vanished from every declaring product before the update`,
  );
}

/**
 * Distinct stock-push outcome for the POS-MANAGED mode.
 *
 * Petpooja owns item availability while the outlet is linked (their integration
 * consumes our stock webhook and toggles happen at the POS), so an outbound
 * push is a deliberate no-op. A bare `true` would claim the POS was synced and a
 * bare `false` would look like a rejected toggle the KDS must retry; callers
 * must be able to tell the three apart.
 */
export const STOCK_PUSH_POS_MANAGED = "pos-managed" as const;

/** `true` = pushed and acknowledged, `false` = failed, string = vendor-managed no-op. */
export type StockPushResult = boolean | typeof STOCK_PUSH_POS_MANAGED;

/** True when the push was skipped because Petpooja manages item availability. */
export function isPosManagedStockPush(
  result: StockPushResult,
): result is typeof STOCK_PUSH_POS_MANAGED {
  return result === STOCK_PUSH_POS_MANAGED;
}

/**
 * Outgoing stock toggle from Partner POS App to Petpooja Cloud API.
 * Resolves the branch's Petpooja restID (ops-linked) — never sends the
 * internal branchId as rest_id.
 *
 * VENDOR-MANAGED BY DEFAULT: with `stockPushEnabled` off this returns
 * `STOCK_PUSH_POS_MANAGED` before any provider call, claim or failure snapshot.
 */
export async function pushItemStockToPetpooja(
  branchId: string,
  itemId: string,
  inStock: boolean,
  caller?: StaffCaller,
  /** P2/r2: version captured with the local availability; a later edit invalidates the send. */
  expectedVersion?: number | null,
  /** P2/r2: unique token for this send; overlapping sends for one version are deduped. */
  pushToken?: string,
  /** Internal: a reconciliation send must not recurse into another reconciliation. */
  isReconcile?: boolean,
): Promise<StockPushResult> {
  // Validate safe branch/item identifiers before vendor I/O
  if (
    !branchId ||
    typeof branchId !== "string" ||
    !isSafeDocId(branchId) ||
    !itemId ||
    typeof itemId !== "string" ||
    !isSafeDocId(itemId)
  ) {
    console.warn(
      `[Petpooja Stock Push] Invalid or unsafe identifiers: branchId=${branchId}, itemId=${itemId}`,
    );
    return false;
  }

  // Staff boundary: branch-A staff cannot 86 Branch-B's items.
  if (caller) assertBranchAccess(caller, branchId);

  // VENDOR-MANAGED STOCK (Petpooja instruction, 2026-12): the POS owns item
  // availability. Their integration consumes our stock webhook and toggles
  // happen at the POS, so we must NOT call update_item_stock. Deliberately
  // ahead of the zero-mock gate and the bridge-off refusal: in this mode there
  // is no outbound work at all, so neither a mutable mock flag nor a disabled
  // bridge can turn it into a failed POS sync (which the Partner app would
  // record as a divergence row for stock the POS already owns). Identifier
  // validation and the staff branch boundary still run first.
  if (!config.petpooja.stockPushEnabled) {
    console.log(
      `[Petpooja Stock Push] POS-managed stock: no push for branch ${branchId} item ${itemId} ` +
        `(PETPOOJA_STOCK_PUSH_ENABLED is not "true")`,
    );
    return STOCK_PUSH_POS_MANAGED;
  }

  // ZERO-MOCK runtime gate: a declared-production process must never "push"
  // a toggle it never sent (the mock branch below would return true).
  assertLivePetpoojaContext(`stock push for branch ${branchId} item ${itemId}`);

  const prefix = `prod_${branchId}_`;
  const rawItemId = itemId.startsWith(prefix)
    ? itemId.slice(prefix.length)
    : itemId;
  const productId = itemId.startsWith(prefix)
    ? itemId
    : `prod_${branchId}_${itemId}`;

  if (!isSafeDocId(rawItemId) || !isSafeDocId(productId)) {
    console.warn(
      `[Petpooja Stock Push] Unsafe normalized identifier: raw=${rawItemId}, prod=${productId}`,
    );
    return false;
  }

  // DISABLED BRIDGE: PETPOOJA_ENABLED=false must not reach the vendor NOR
  // write a local stock stamp. Placed after identifier validation, the staff
  // branch boundary and the zero-mock production gate (so an invalid id, a
  // cross-branch caller or a production mock still get their existing answer
  // first) and BEFORE the mock branch and every branch/product read — a
  // disabled integration therefore costs no vendor POST and leaves the product
  // doc's inStock/lastPetpoojaStockPush untouched. Throwing is deliberate: this
  // is the outbound push, and a silent `false` would read as "rejected toggle"
  // rather than "capability off". Authenticated INBOUND 86ing
  // (handlePetpoojaStockWebhook) is a different entrypoint and is NOT gated.
  assertPetpoojaEnabled(`stock push for branch ${branchId} item ${itemId}`);

  if (config.mock.petpoojaPos) {
    console.log(
      `[Mock Petpooja 86ing] Pushed branch=${branchId} item=${rawItemId} inStock=${inStock}`,
    );
    try {
      const prodSnap = await db.collection("products").doc(productId).get();
      if (prodSnap.exists) {
        await db.collection("products").doc(productId).update({
          ...stockTripletPatch(inStock),
          lastPetpoojaStockPush: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }
    } catch {
      // Best-effort in mock mode
    }
    return true;
  }

  try {
    let linked: string | null = null;
    try {
      // SEC-11: the outlet binding lives in the brand-only
      // `branch_secrets/{branchId}`; `branches` stays the legacy fallback.
      linked = (await loadBranchSecrets(branchId)).petpoojaStoreId || null;
    } catch (err: any) {
      console.warn(
        `[Petpooja Stock Push] Branch lookup failed for ${branchId}:`,
        err?.message || err,
      );
      // Fail-closed AND loud: the KDS reports this toggle as not synced,
      // so ops needs an alert (not a log line nobody reads).
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Stock push for item ${rawItemId} aborted — branch lookup failed for ${branchId}: ${err?.message || err}`,
        branchId,
      });
      return false;
    }
    if (!linked) {
      console.warn(
        `[Petpooja Stock Push] Branch ${branchId} has no linked outlet — refusing wrong-outlet toggle (link per Runbook §5)`,
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Stock push for item ${rawItemId} refused — branch ${branchId} has no linked Petpooja outlet (link per Runbook §5)`,
        branchId,
      });
      return false;
    }
    const restId = linked;

    // Guard branch/product ownership & missing product BEFORE vendor I/O
    const productRef = db.collection("products").doc(productId);
    let initialProductSnap: any;
    try {
      initialProductSnap = await productRef.get();
    } catch (err: any) {
      console.warn(
        `[Petpooja Stock Push] Product read failed for ${productId}:`,
        err?.message || err,
      );
      return false;
    }
    if (!initialProductSnap.exists) {
      console.warn(
        `[Petpooja Stock Push] Product ${productId} does not exist — refusing stock push (no orphan/partial doc creation)`,
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Stock push for item ${rawItemId} refused — product ${productId} does not exist at branch ${branchId}`,
        branchId,
      });
      return false;
    }
    const prodData = initialProductSnap.data() || {};
    // Require matching branch and vendor-item ownership BEFORE wire
    if (!prodData.branchId || prodData.branchId !== branchId) {
      console.warn(
        `[Petpooja Stock Push] Product ${productId} missing or mismatched branch ownership (${prodData.branchId} vs ${branchId}) — refusing`,
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Stock push for item ${rawItemId} refused — product ${productId} missing or mismatched branch ownership (${prodData.branchId} vs ${branchId})`,
        branchId,
      });
      return false;
    }
    if (
      (prodData.petpoojaItemId &&
        String(prodData.petpoojaItemId) !== String(rawItemId)) ||
      (prodData.itemId && String(prodData.itemId) !== String(rawItemId))
    ) {
      console.warn(
        `[Petpooja Stock Push] Product ${productId} contradictory vendor-item ownership (${prodData.petpoojaItemId || prodData.itemId} vs ${rawItemId}) — refusing`,
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Stock push for item ${rawItemId} refused — product ${productId} contradictory vendor-item ownership (${prodData.petpoojaItemId || prodData.itemId} vs ${rawItemId})`,
        branchId,
      });
      return false;
    }

    // P2/r2: re-read the product immediately before the vendor call. A local
    // sell-out / manual toggle between our decision and the POST must stop the
    // stale send; a later version invalidates an older queued send entirely.
    let freshForSend: any = prodData;
    try {
      const freshSnap = await productRef.get();
      if (freshSnap?.exists) freshForSend = freshSnap.data() || prodData;
    } catch (err: any) {
      console.warn(
        `[Petpooja Stock Push] pre-send read failed for ${productId}:`,
        err?.message || err,
      );
      return false;
    }
    if (
      expectedVersion != null &&
      Number(freshForSend.stockVersion || 0) !== expectedVersion
    ) {
      console.warn(
        `[Petpooja Stock Push] skipping stale send for ${productId}: version ${Number(freshForSend.stockVersion || 0)} != ${expectedVersion}`,
      );
      return false;
    }
    const currentAvailable =
      freshForSend.inStock !== false &&
      freshForSend.isAvailable !== false &&
      freshForSend.available !== false &&
      freshForSend.delistedFromPos !== true &&
      freshForSend.ghostRetired !== true &&
      freshForSend.deleted !== true;
    // Only an auto-restore (which supplies a version) is bound to the decision
    // it made inside its transaction. A direct staff 86/relist legitimately
    // sends the OPPOSITE of the current local state — that is the whole point
    // of an outbound toggle — so it must not be blocked here.
    if (expectedVersion != null && currentAvailable !== inStock) {
      console.warn(
        `[Petpooja Stock Push] skipping stale send for ${productId}: current availability ${currentAvailable} != requested ${inStock}`,
      );
      return false;
    }
    // r3: the claim is taken atomically AFTER re-checking the version and
    // availability, and returns the claimed version from the COMMITTED attempt
    // only. Writing the claim must NOT bump stockVersion, or our own ACK would
    // fail its version fence.
    let claimedVersion = expectedVersion;
    if (pushToken && db && typeof (db as any).runTransaction === "function") {
      type StockClaim = { version: number } | null;
      let claim: StockClaim = null;
      try {
        claim = await (db as any).runTransaction(
          async (tx: any): Promise<StockClaim> => {
            const snap = await tx.get(productRef);
            const data = (snap.exists ? snap.data() : undefined) as any;
            if (!data) return null;
            const version = Number(data.stockVersion || 0);
            if (expectedVersion != null && version !== expectedVersion)
              return null;
            const available =
              data.inStock !== false &&
              data.isAvailable !== false &&
              data.available !== false &&
              data.delistedFromPos !== true &&
              data.ghostRetired !== true &&
              data.deleted !== true;
            if (expectedVersion != null && available !== inStock) return null;
            const other = data.stockPushClaim;
            const otherAt = numberFieldForStock(other?.at);
            if (
              other?.token &&
              other.token !== pushToken &&
              otherAt > 0 &&
              Date.now() - otherAt < STOCK_PUSH_CLAIM_TTL_MS
            ) {
              return null;
            }
            tx.set(
              productRef,
              { stockPushClaim: { token: pushToken, at: Date.now(), version } },
              { merge: true },
            );
            return { version };
          },
        );
      } catch (err: any) {
        console.warn(
          `[Petpooja Stock Push] claim failed for ${productId}:`,
          err?.message || err,
        );
        return false;
      }
      if (!claim) return false;
      claimedVersion = claim.version;
      freshForSend = { ...freshForSend, stockVersion: claimedVersion };
    }

    const requestInitiatedAt = Date.now();
    const petpoojaConfig = getPetpoojaConfig();
    const response = await fetch(petpoojaConfig.stockUrl, {
      method: "POST",
      // Loop: hung gateway held the function until platform timeout.
      signal: AbortSignal.timeout(15_000),
      headers: {
        "Content-Type": "application/json",
        // Legacy headers (Content_key + Bearer) AND the documented
        // app-key/app-secret/access-token trio: the published
        // update_item_stock contract authenticates with the latter, our
        // integration shipped with the former. Dual-send until the sandbox
        // probe pins exactly one — an 86 that never lands is a lie to the
        // kitchen either way.
        Content_key: petpoojaConfig.appKey,
        "app-key": petpoojaConfig.appKey,
        "app-secret": petpoojaConfig.appSecret,
        "access-token": petpoojaConfig.accessToken,
        Authorization: `Bearer ${petpoojaConfig.accessToken}`,
      },
      body: JSON.stringify({
        app_key: petpoojaConfig.appKey,
        app_secret: petpoojaConfig.appSecret,
        access_token: petpoojaConfig.accessToken,
        // Dual key spelling (rest_id/restID, item_id/itemID, in_stock/inStock,
        // scalar + array item id) — same values, whichever the POS reads.
        rest_id: restId,
        restID: restId,
        item_id: rawItemId,
        itemID: [rawItemId],
        in_stock: inStock ? 1 : 0,
        inStock: inStock,
        type: "item",
      }),
    });

    const result: any = await response.json().catch(() => null);
    // Petpooja acks vary (success:"1"/1/true or status:"success") — accept
    // all documented forms, like orderPush does. Anything else (HTTP error,
    // empty/garbage body, explicit reject) is a FAILURE, and a failure must
    // leave an alert behind: the KDS is about to show "not synced".
    //
    // The same contradiction the KOT path vetoes applies here: a body that
    // says `status:"success"` but carries `success:"0"/0/false` (or an HTTP
    // error code) is a REFUSAL, not an acknowledgement. Accepting it would
    // commit the local stock triplet while the POS kept the item live.
    const explicitNegativeSuccess =
      result?.success === "0" ||
      result?.success === 0 ||
      result?.success === false ||
      (typeof result?.code === "number" && result.code >= 400);
    const acked =
      response.ok &&
      !!result &&
      !explicitNegativeSuccess &&
      (result.success === "1" ||
        result.success === 1 ||
        result.success === true ||
        result.status === "success");
    if (!acked) {
      if (pushToken) await releaseStockPushClaimIfOwned(productId, pushToken);
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message:
          `Petpooja stock push rejected/unreachable — branch ${branchId} item ${rawItemId} inStock=${inStock} ` +
          `(HTTP ${response.status}${result?.message ? `: ${result.message}` : ""})`,
        branchId,
      });
      return false;
    }

    // On acknowledged live POS success, atomically verify version/precondition and commit
    const initialUpdateTime = initialProductSnap.updateTime;
    let committed = false;
    let conflictReason: string | null = null;

    if (db && typeof (db as any).runTransaction === "function") {
      try {
        const txOutcome = await (db as any).runTransaction(async (tx: any) => {
          const freshSnap = await tx.get(productRef);
          if (!freshSnap.exists) {
            return "missing";
          }
          const freshData = freshSnap.data() || {};
          if (!freshData.branchId || freshData.branchId !== branchId) {
            return "ownership_mismatch";
          }
          if (pushToken && freshData.stockPushClaim?.token !== pushToken) {
            return "claim_lost";
          }
          if (
            (freshData.petpoojaItemId &&
              String(freshData.petpoojaItemId) !== String(rawItemId)) ||
            (freshData.itemId && String(freshData.itemId) !== String(rawItemId))
          ) {
            return "ownership_mismatch";
          }

          // r3: fenced sends use the claimed version (the claim write moves
          // updateTime, so an updateTime fence would reject our own ACK). A
          // direct staff toggle has no claim and still uses updateTime.
          if (pushToken) {
            if (
              claimedVersion != null &&
              Number(freshData.stockVersion || 0) !== claimedVersion
            ) {
              return "stale_conflict";
            }
          } else {
            const freshUpdateTime = freshSnap.updateTime;
            const versionMatches =
              initialUpdateTime && freshUpdateTime
                ? typeof initialUpdateTime.isEqual === "function"
                  ? initialUpdateTime.isEqual(freshUpdateTime)
                  : initialUpdateTime === freshUpdateTime
                : true;
            if (!versionMatches) return "stale_conflict";
          }
          const freshAvailable =
            freshData.inStock !== false &&
            freshData.isAvailable !== false &&
            freshData.available !== false &&
            freshData.delistedFromPos !== true &&
            freshData.ghostRetired !== true &&
            freshData.deleted !== true;
          if (claimedVersion != null && freshAvailable !== inStock) {
            return "stale_conflict";
          }

          const updateData = {
            // Triplet together, so the ACK mirror cannot leave a sibling
            // holding a staff toggle the POS has just superseded.
            ...stockTripletPatch(inStock),
            // The menu-sync fence reads ONLY stockVersion. A successful POS
            // 86 ACK must bump it, otherwise the next hourly feed can re-list
            // an item the kitchen just 86'd.
            stockVersion: FieldValue.increment(1),
            lastPetpoojaStockPush: FieldValue.serverTimestamp(),
            lastPetpoojaSync: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };

          if (pushToken) {
            // The claim token is the fence, and releasing it here reconciles
            // overlapping sends without an updateTime precondition invalidated
            // by the claim write itself.
            tx.update(productRef, { ...updateData, stockPushClaim: null });
          } else if (initialUpdateTime) {
            try {
              tx.update(productRef, updateData, {
                lastUpdateTime: initialUpdateTime,
              });
            } catch {
              // A rejected precondition means a newer local write landed while
              // the POST was in flight. Never retry unconditionally — that is
              // exactly how a fresh 86 gets clobbered.
              return "stale_conflict";
            }
          } else {
            tx.update(productRef, updateData);
          }
          return "committed";
        });

        if (txOutcome === "committed") {
          committed = true;
        } else {
          conflictReason = txOutcome;
        }
      } catch (txErr: any) {
        console.warn(
          `[Petpooja Stock Push] Transaction commit failed for ${productId}:`,
          txErr?.message || txErr,
        );
        conflictReason = conflictReasonForTxError(txErr, "transaction_failed");
      }
    } else {
      // Fallback path without runTransaction
      try {
        const freshSnap = await productRef.get();
        if (!freshSnap.exists) {
          conflictReason = "missing";
        } else {
          const freshData = freshSnap.data() || {};
          if (!freshData.branchId || freshData.branchId !== branchId) {
            conflictReason = "ownership_mismatch";
          } else {
            const freshUpdateTime = freshSnap.updateTime;
            const versionMatches =
              initialUpdateTime && freshUpdateTime
                ? typeof initialUpdateTime.isEqual === "function"
                  ? initialUpdateTime.isEqual(freshUpdateTime)
                  : initialUpdateTime === freshUpdateTime
                : true;

            if (!versionMatches) {
              conflictReason = "stale_conflict";
            } else {
              const updateData = {
                ...stockTripletPatch(inStock),
                // Same menu-merge fence as the transactional ACK above: a
                // successful POS 86 ACK must bump stockVersion, otherwise
                // the next menu merge can re-list the 86'd item.
                stockVersion: FieldValue.increment(1),
                lastPetpoojaStockPush: FieldValue.serverTimestamp(),
                lastPetpoojaSync: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              };
              if (initialUpdateTime) {
                await productRef.update(updateData, {
                  lastUpdateTime: initialUpdateTime,
                });
              } else {
                await productRef.update(updateData);
              }
              committed = true;
            }
          }
        }
      } catch (updateErr: any) {
        conflictReason = updateErr?.message || "update_failed";
      }
    }

    if (committed) {
      return true;
    }

    // r3: a failed or conflicted ACK must not hold the claim for its whole TTL.
    if (pushToken) await releaseStockPushClaimIfOwned(productId, pushToken);

    if (conflictReason === "stale_conflict") {
      console.warn(
        `[Petpooja Stock Push] Newer stock toggle detected for ${productId} (version conflict) — skipping stale POS ack overwrite`,
      );
      // P2/r2: our send already reached the POS, but a newer local toggle won
      // the ack race. Re-assert the CURRENT availability so the vendor cannot
      // keep the state we sent. One bounded reconciliation; never recurse.
      // Vendor-managed mode never reaches this path (the entry guard returns
      // first), and the explicit check keeps the reconciliation a no-op if the
      // mode is flipped while a send is in flight.
      if (!isReconcile && config.petpooja.stockPushEnabled) {
        try {
          const currentSnap = await productRef.get();
          const current = currentSnap?.exists ? currentSnap.data() || {} : null;
          if (current) {
            const currentAvailable =
              current.inStock !== false &&
              current.isAvailable !== false &&
              current.available !== false &&
              current.delistedFromPos !== true &&
              current.ghostRetired !== true &&
              current.deleted !== true;
            await pushItemStockToPetpooja(
              branchId,
              itemId,
              currentAvailable,
              caller,
              Number(current.stockVersion || 0),
              `reconcile_${productId}_${Date.now()}`,
              true,
            );
          }
        } catch (err: any) {
          console.warn(
            `[Petpooja Stock Push] reconciliation failed for ${productId}:`,
            err?.message || err,
          );
        }
      }
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `Petpooja POS acknowledged stock push for item ${rawItemId} at branch ${branchId}, but local product ${productId} was updated concurrently — POS reconciled to current local availability`,
        branchId,
      });
      return false;
    }

    if (conflictReason === "missing") {
      console.warn(
        `[Petpooja Stock Push] Product ${productId} vanished after POS ack — reconciliation warning`,
      );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "high",
        message: `POS acknowledged stock push for item ${rawItemId} at branch ${branchId}, but local product ${productId} vanished — manual reconciliation required`,
        branchId,
      });
      return false;
    }

    if (conflictReason === "ownership_mismatch") {
      console.warn(
        `[Petpooja Stock Push] Product ${productId} ownership mismatch on write — refusing`,
      );
      return false;
    }

    console.error(
      `[Petpooja Stock Push] POS acknowledged but local write failed for ${productId}: ${conflictReason}`,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja POS acknowledged stock push for item ${rawItemId} at branch ${branchId}, but local product write failed: ${conflictReason} — manual reconciliation required`,
      branchId,
    });
    return false;
  } catch (err: any) {
    // r4: the claim is taken before config resolution and the vendor POST. A
    // fault anywhere after it (including getPetpoojaConfig or fetch) must
    // release the lease, or the next versioned send is blocked for the TTL.
    if (pushToken) await releaseStockPushClaimIfOwned(productId, pushToken);
    console.warn(
      `[Petpooja Stock Push Error] Failed for item ${itemId}:`,
      err.message,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja stock push failed for item ${itemId} at branch ${branchId}: ${err?.message || err}`,
      branchId,
    });
    return false;
  }
}

/**
 * Handles incoming order lifecycle webhook updates (e.g. food ready, driver assigned, cancellation).
 *
 * Petpooja identifies outlets by restID, not our branchId. Resolve it through
 * branches/{petpoojaStoreId} FIRST — using rest_id as branchId writes orders
 * no branch-scoped view can ever find.
 */
export async function resolveBranchIdForRestId(
  restId: string,
): Promise<string | null> {
  if (!restId) return null;
  // SEC-11: canonical source is `branch_secrets.petpoojaStoreId` (brand-only);
  // the helper falls back to the legacy `branches` field until the migration
  // lands. Both are single-field equality queries (limit 1), never a scan.
  return findBranchIdByPetpoojaStoreId(restId);
}

/** Documented 200 body for Get Store Status (vendor 200 OK section). */
export const PETPOOJA_STORE_STATUS_FETCHED_MESSAGE =
  "Store Delivery Status fetched successfully";

/**
 * Cap on the caller-controlled `turn_on_time` we persist. The vendor sends a
 * datetime; anything longer is not a datetime, it is payload padding that would
 * otherwise be written whole into the branch document.
 */
export const MAX_TURN_ON_TIME_CHARS = 64;

export interface PetpoojaStoreStatusReply {
  kind: "get" | "update";
  httpStatus: number;
  body: Record<string, any>;
}

/**
 * The storefront document the CUSTOMER app gates ordering on.
 *
 * `branches/{id}.acceptingOrdersStatus` is the Partner-app flag, and NO
 * customer ordering path reads it — the live gate is `stores/{id}.isOpen`
 * (`storesService.mapStoreDoc` → `PaymentRepository` closed-store gate →
 * checkout/cart `kitchen.isOpen` disabled states). Writing only the branch flag
 * left customers able to order from an outlet the POS had closed, so the POS
 * update has to land HERE.
 *
 * Resolution and the staff-override predicate live in `../stores/storeStatus`
 * so the Partner open/close route resolves the SAME storefront with the SAME
 * rules: two implementations would drift, and drift here means the POS and the
 * operator disagree about which document stops ordering.
 */
export {
  resolveStorefrontForBranch,
  staffCloseOverrideInForce,
  type StorefrontMatch,
} from "../stores/storeStatus";

/**
 * The vendor's documented store-status encoding: `"1"` is open/accepting,
 * `"0"` is closed. Derived from the storefront the customer app reads (falling
 * back to the branch flags when no storefront is linked) — never from the
 * request — so a merchant reading us back sees what we would actually serve.
 */
/**
 * The vendor's documented store-status encoding: `"1"` open, `"0"` closed.
 * Derived from stored state — never from the request.
 *
 * CLOSED WINS. Two independent signals can say "closed": the branch lifecycle /
 * Partner flag (`branches/*`) and the storefront gate the customer app reads
 * (`stores/*.isOpen`). If either says closed we answer `0`, because an outlet
 * that any authoritative signal has closed must never be advertised to the POS
 * as open — a wrong "1" invites orders we would then have to reject.
 */
function storeStatusFromState(storefront: any, branch: any): "1" | "0" {
  if (branch && typeof branch === "object") {
    if (branch.active === false) return "0";
    const lifecycle =
      typeof branch.status === "string"
        ? branch.status.trim().toLowerCase()
        : "";
    if (lifecycle === "paused" || lifecycle === "inactive") return "0";
    const accepting =
      typeof branch.acceptingOrdersStatus === "string"
        ? branch.acceptingOrdersStatus.trim().toLowerCase()
        : "";
    if (accepting === "closed") return "0";
  }

  // The storefront doc is the gate the customer app actually reads.
  if (
    storefront &&
    typeof storefront === "object" &&
    typeof storefront.isOpen === "boolean"
  ) {
    if (storefront.isOpen === false) return "0";
  }
  return "1";
}

/** `"0"`/`"1"` as sent by the vendor, or null when the value is undocumented. */
function normalizeStoreStatusValue(raw: unknown): "0" | "1" | null {
  if (raw === 0 || raw === "0") return "0";
  if (raw === 1 || raw === "1") return "1";
  return null;
}

function storeStatusFailure(
  message: string,
  kind: "get" | "update",
  reason?: string,
): PetpoojaStoreStatusReply {
  return {
    kind,
    httpStatus: 200,
    body: {
      http_code: 400,
      status: "failed",
      store_status: "",
      message,
      ...(reason ? { reason } : {}),
    },
  };
}

/** The capped `turn_on_time`, or null when absent/unusable. */
export function normalizeTurnOnTime(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_TURN_ON_TIME_CHARS);
}

/**
 * Get / Update Store Status callbacks (vendor documents them as
 * `{ restID }` and `{ restID, store_status, turn_on_time, reason }`).
 *
 * Returns `null` when the payload is NOT one of those two shapes — an order
 * callback (it carries an order reference), a bare legacy `{ restID, status }`
 * ping, or anything without a restID — so the caller keeps its existing path:
 * the legacy ping stays "recorded, not applied" (its encoding was never
 * confirmed) and an order event still reaches the order-lifecycle handler.
 *
 * Default-deny is preserved: an update is APPLIED only with a verified auth
 * context. Without one the callback is recorded (so real traffic is visible)
 * and answered with the failure body, and no branch is touched.
 */
export async function handlePetpoojaStoreStatus(
  payload: any,
  auth: unknown = {},
): Promise<PetpoojaStoreStatusReply | null> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;

  // An order event also carries restID (+ status) — it is never a store ping.
  const orderRef =
    payload.orderID ??
    payload.order_id ??
    payload.clientOrderID ??
    payload.client_order_id ??
    payload.petpooja_order_id;
  if (orderRef !== undefined && orderRef !== null && orderRef !== "")
    return null;

  const restIdClaim =
    payload.restID ?? payload.rest_id ?? payload.restId ?? payload.restaurantid;
  if (restIdClaim === undefined || restIdClaim === null) return null;
  const restIdText = String(restIdClaim).trim();
  if (!restIdText) return null;

  const hasStoreStatus =
    Object.prototype.hasOwnProperty.call(payload, "store_status") ||
    Object.prototype.hasOwnProperty.call(payload, "storeStatus");
  const hasLegacyStatus = Object.prototype.hasOwnProperty.call(
    payload,
    "status",
  );

  // Legacy `{ restID, status }` ping — handed back to the caller's
  // record-only path on purpose.
  if (!hasStoreStatus && hasLegacyStatus) return null;

  // A bare `{ restID }` is the documented Get Store Status request.
  if (!hasStoreStatus) {
    // Read-only by construction: this branch answers from stored state and
    // never writes a branch/store/product. `trusted` is the REAL auth verdict —
    // the documented request arrives without a credential, so a hardcoded
    // `true` would forge trust in the evidence row.
    const trustedRead = isTrustedPetpoojaAuth(auth);
    const branchId = await resolveBranchIdForRestId(restIdText);
    if (!branchId) {
      console.warn(
        `[Petpooja Store Status] GET for unlinked outlet ${boundedParkedString(
          restIdText,
          PARKED_REF_MAX_CHARS,
        )} — answering the failure body, no state claimed`,
      );
      await recordStoreStatusEvent(restIdText, null, null, trustedRead);
      return storeStatusFailure(
        `Store ${boundedParkedString(restIdText, PARKED_REF_MAX_CHARS)} is not linked to a branch`,
        "get",
      );
    }
    let branchData: any = null;
    try {
      const snap = await db.collection("branches").doc(branchId).get();
      branchData = snap?.exists ? snap.data() : null;
    } catch (err: any) {
      console.warn(
        `[Petpooja Store Status] GET could not read branch ${branchId}:`,
        err?.message || err,
      );
      await recordStoreStatusEvent(restIdText, branchId, null, trustedRead);
      return storeStatusFailure("Store status could not be read", "get");
    }
    // Report the state the CUSTOMER is actually served: the storefront gate
    // first, the branch flags only as a fallback when no storefront is linked.
    let storefrontData: any = null;
    try {
      const resolved = await resolveStorefrontForBranch(branchId, restIdText);
      storefrontData = resolved.match?.data ?? null;
    } catch (err: any) {
      // A lookup failure must not be reported as "closed" — fall through to the
      // branch flags, which are readable state, and let the branch answer.
      console.warn(
        `[Petpooja Store Status] GET storefront lookup failed for branch ${branchId}:`,
        err?.message || err,
      );
    }
    const storeStatus = storeStatusFromState(storefrontData, branchData);
    await recordStoreStatusEvent(
      restIdText,
      branchId,
      storeStatus,
      trustedRead,
    );
    return {
      kind: "get",
      httpStatus: 200,
      body: {
        http_code: 200,
        status: "success",
        store_status: storeStatus,
        message: PETPOOJA_STORE_STATUS_FETCHED_MESSAGE,
      },
    };
  }

  const rawStatus = payload.store_status ?? payload.storeStatus;
  const requested = normalizeStoreStatusValue(rawStatus);
  const trusted = isTrustedPetpoojaAuth(auth);

  if (requested === null) {
    await recordStoreStatusEvent(
      restIdText,
      null,
      boundedParkedString(rawStatus ?? null, PARKED_STATUS_MAX_CHARS),
      trusted,
    );
    return storeStatusFailure(
      `Unsupported store_status ${JSON.stringify(
        boundedParkedString(rawStatus ?? null, PARKED_STATUS_MAX_CHARS),
      )} — documented values are 0 (closed) and 1 (open)`,
      "update",
    );
  }

  const branchId = await resolveBranchIdForRestId(restIdText);
  if (!branchId) {
    await recordStoreStatusEvent(restIdText, null, requested, trusted);
    return storeStatusFailure(
      `Store ${boundedParkedString(restIdText, PARKED_REF_MAX_CHARS)} is not linked to a branch`,
      "update",
    );
  }

  if (!trusted) {
    // Recorded, not applied: closing a live outlet is a canonical write and
    // only a verified credential may make it.
    console.warn(
      `[Petpooja Store Status] REFUSED unauthenticated update rest=${boundedParkedString(
        restIdText,
        PARKED_REF_MAX_CHARS,
      )} requested=${requested} — recorded for review, branch unchanged`,
    );
    await recordStoreStatusEvent(restIdText, branchId, requested, false);
    return storeStatusFailure(
      "Store status update requires a verified Petpooja credential",
      "update",
    );
  }

  const acceptingOrdersStatus = requested === "1" ? "open" : "closed";
  const turnOnAt = normalizeTurnOnTime(payload.turn_on_time);
  const reason =
    typeof payload.reason === "string" && payload.reason.trim()
      ? payload.reason.trim().slice(0, 500)
      : null;

  // Which document actually stops ordering? The storefront (`stores/{id}.isOpen`).
  // Resolve it BEFORE any write so an unlinked or ambiguous outlet fails cleanly
  // instead of half-applying the branch flag.
  let branchData: Record<string, any> = {};
  try {
    const branchSnap = await db.collection("branches").doc(branchId).get();
    branchData = branchSnap?.exists ? branchSnap.data() || {} : {};
  } catch (err: any) {
    // The branch read is only needed for the staff-override check below. A
    // failure must not silently treat an override as absent (that would let a
    // POS open undo a staff close), so refuse and touch nothing.
    console.warn(
      `[Petpooja Store Status] could not read branch ${branchId}:`,
      err?.message || err,
    );
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return storeStatusFailure("Store status could not be updated", "update");
  }

  let storefront: StorefrontMatch | null = null;
  let ambiguous = false;
  try {
    const resolved = await resolveStorefrontForBranch(branchId, restIdText);
    storefront = resolved.match;
    ambiguous = resolved.ambiguous;
  } catch (err: any) {
    console.warn(
      `[Petpooja Store Status] storefront lookup failed for branch ${branchId}:`,
      err?.message || err,
    );
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return storeStatusFailure("Store status could not be updated", "update");
  }

  if (ambiguous) {
    // Two storefronts claim this outlet/branch. Closing the wrong outlet is a
    // worse outcome than a failed callback, so refuse and leave both untouched.
    console.error(
      `[Petpooja Store Status] AMBIGUOUS storefront for branch ${branchId} / rest ${boundedParkedString(
        restIdText,
        PARKED_REF_MAX_CHARS,
      )} — update refused, nothing written`,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja store-status update refused: more than one store doc claims branch ${branchId} / rest ${restIdText}`,
      branchId,
    });
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return storeStatusFailure(
      `Store ${boundedParkedString(restIdText, PARKED_REF_MAX_CHARS)} resolves to more than one storefront — update refused`,
      "update",
    );
  }

  if (!storefront) {
    // "Success" here would be the exact bug this follow-up fixes: the POS thinks
    // it closed the outlet while customers keep ordering. Answer the documented
    // failure and leave the branch flag alone so nothing is half-applied.
    console.error(
      `[Petpooja Store Status] no storefront linked to branch ${branchId} (rest ${boundedParkedString(
        restIdText,
        PARKED_REF_MAX_CHARS,
      )}) — update refused, nothing written`,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja store-status update refused: no stores/* doc carries branch ${branchId} or rest ${restIdText}; customers would still be able to order`,
      branchId,
    });
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return storeStatusFailure(
      `Store ${boundedParkedString(restIdText, PARKED_REF_MAX_CHARS)} is not linked to a storefront — update refused`,
      "update",
    );
  }

  const desiredOpen = requested === "1";

  // RULE C (owner decision 2026-11-20): a staff "close" in the Partner app wins
  // until staff reopen. The override is stamped by the Partner open/close route
  // on both the storefront and the branch, and ONLY a staff reopen clears it —
  // so a POS "open" must not undo it. A POS "close" while the override stands is
  // a no-op agreement: it keeps the override AND must not rewrite the gate, or
  // its own idempotence would erase the staff reason.
  const staffClosed = staffCloseOverrideInForce(storefront.data, branchData);
  if (staffClosed && desiredOpen) {
    console.warn(
      `[Petpooja Store Status] POS open REFUSED for branch ${branchId}: a staff close is in force (override set)`,
    );
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return storeStatusFailure(
      `Store ${boundedParkedString(
        restIdText,
        PARKED_REF_MAX_CHARS,
      )} was closed from the Burgonomics Partner app — reopen it there before accepting orders`,
      "update",
    );
  }

  if (staffClosed) {
    // Staff already closed it and the POS agrees. Touch NOTHING: rewriting the
    // gate with `storeStatusSource: "petpooja"` would relabel a staff decision
    // as a POS one and could drop the staff reason on a later replay.
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return {
      kind: "update",
      httpStatus: 200,
      body: {
        http_code: 200,
        status: "success",
        message: `Store Status updated successfully for store ${boundedParkedString(
          restIdText,
          PARKED_REF_MAX_CHARS,
        )}`,
      },
    };
  }

  // A3: BOTH writes and the override re-check happen in ONE transaction. The
  // early checks above are only a fast path; the authoritative decision is the
  // fresh re-read inside the callback. Re-reading the storefront makes Firestore
  // retry if a staff close commits after this callback resolved — and on retry
  // the override is visible, so a late authenticated POS open cannot leave
  // `isOpen: true` while a staff close is in force.
  let lateCloseRefusal = false;
  try {
    if (!db || typeof (db as any).runTransaction !== "function") {
      throw new Error("store-status update requires an atomic datastore");
    }
    await (db as any).runTransaction(async (tx: any) => {
      // A retried callback starts clean: no decision may leak from an attempt
      // that Firestore discarded.
      lateCloseRefusal = false;
      const storeRef = db
        .collection(storefront.collection)
        .doc(storefront.storeId);
      const branchRef = db.collection("branches").doc(branchId);
      // A3/r2: the Partner directory mirror is read and written INSIDE this
      // transaction, so a delayed mirror write cannot undo a newer close.
      const adminRef = db.collection("admin_stores").doc(storefront.storeId);
      // All reads before any write (real Firestore rejects a read after a write).
      const [storeSnap, branchSnap, adminSnap] = await Promise.all([
        tx.get(storeRef),
        tx.get(branchRef),
        storefront.collection === "admin_stores"
          ? Promise.resolve(null)
          : tx.get(adminRef),
      ]);
      const freshStore = storeSnap?.exists ? storeSnap.data() || {} : null;
      const freshBranch = branchSnap?.exists ? branchSnap.data() || {} : {};

      const staffClosed = staffCloseOverrideInForce(freshStore, freshBranch);
      if (staffClosed && desiredOpen) {
        lateCloseRefusal = true;
        return; // no writes; the staff close wins
      }
      if (staffClosed) return; // no-op agreement: touch nothing
      if (freshStore === null) {
        // The storefront vanished after resolution — fail closed rather than
        // fabricate a new gate document with a POS callback.
        throw new Error(`storefront ${storefront.storeId} no longer linked`);
      }

      // Keep the private copies in step with this write (same transaction), so
      // a POS status change can never leave an older outlet binding behind.
      await mirrorStoreOutletIds(storefront.storeId, freshStore, {
        branchId,
        reader: tx,
        writer: tx,
      });

      // (1) The customer gate. `isOpen` is the single field the customer app
      //     reads, written to the SAME collection the storefront resolved from.
      const storeUnchanged =
        freshStore.isOpen === desiredOpen &&
        freshStore.storeStatusSource === "petpooja" &&
        (turnOnAt === null
          ? true
          : (freshStore.storeTurnOnAt ?? null) === turnOnAt) &&
        (reason === null
          ? true
          : (freshStore.storeStatusReason ?? null) === reason);
      if (!storeUnchanged) {
        tx.set(
          storeRef,
          {
            isOpen: desiredOpen,
            storeStatusSource: "petpooja",
            storeStatusReason: reason,
            storeTurnOnAt: turnOnAt,
            storeStatusUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }

      // (2) The Partner-app flag, kept in step so a stale "open" there is never
      //     what a human trusts over the real gate. Idempotent by design.
      const unchanged =
        freshBranch.acceptingOrdersStatus === acceptingOrdersStatus &&
        (turnOnAt === null
          ? true
          : (freshBranch.turnOnAt ?? null) === turnOnAt) &&
        (reason === null
          ? true
          : (freshBranch.storeStatusReason ?? null) === reason);
      if (!unchanged) {
        tx.set(
          branchRef,
          {
            acceptingOrdersStatus,
            turnOnAt,
            storeStatusReason: reason,
            storeStatusSource: "petpooja",
            storeStatusUpdatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      }
      if (adminSnap?.exists) {
        const adminCurrent = adminSnap.data() || {};
        if (
          adminCurrent.isOpen !== desiredOpen ||
          adminCurrent.storeStatusSource !== "petpooja"
        ) {
          tx.set(
            adminRef,
            {
              isOpen: desiredOpen,
              storeStatusSource: "petpooja",
              storeStatusUpdatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
        }
      }
    });

    if (lateCloseRefusal) {
      await recordStoreStatusEvent(restIdText, branchId, requested, true);
      return storeStatusFailure(
        `Store ${boundedParkedString(
          restIdText,
          PARKED_REF_MAX_CHARS,
        )} was closed from the Burgonomics Partner app — reopen it there before accepting orders`,
        "update",
      );
    }
  } catch (err: any) {
    console.warn(
      `[Petpooja Store Status] update failed for branch ${branchId}:`,
      err?.message || err,
    );
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Petpooja store-status update for branch ${branchId} could not be applied`,
      branchId,
    });
    await recordStoreStatusEvent(restIdText, branchId, requested, true);
    return storeStatusFailure("Store status could not be updated", "update");
  }

  await recordStoreStatusEvent(restIdText, branchId, requested, true);
  return {
    kind: "update",
    httpStatus: 200,
    body: {
      http_code: 200,
      status: "success",
      message: `Store Status updated successfully for store ${boundedParkedString(
        restIdText,
        PARKED_REF_MAX_CHARS,
      )}`,
    },
  };
}

/** Non-blocking evidence row; a recording failure must never fail the reply. */
async function recordStoreStatusEvent(
  restIdClaim: string,
  branchId: string | null,
  storeStatus: string | null,
  trusted: boolean,
): Promise<void> {
  try {
    // An unauthenticated caller controls `restID`, so a per-claim doc id lets
    // it create unbounded distinct documents. Untrusted calls share one audit
    // row instead; the payload is still bounded and recorded.
    const docId = trusted ? parkedDocId("ss_", restIdClaim) : "ss_untrusted";
    await db
      .collection("petpooja_store_status_events")
      .doc(docId)
      .set(
        {
          restId: boundedParkedString(restIdClaim, PARKED_REF_MAX_CHARS),
          branchId,
          storeStatus,
          trusted,
          receivedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
  } catch (err: any) {
    console.warn(
      "[Petpooja Store Status] failed to record event:",
      err?.message || err,
    );
  }
}

/**
 * Petpooja's Configuration page points BOTH "Get Store Status" and "Update
 * Store Status" at this same webhook, and those payloads carry no order id —
 * e.g. `{"restID":"31z58ciw0h","status":"1"}`. Recognise that shape so the
 * order-lifecycle path does not throw on it (it used to answer HTTP 500, which
 * Petpooja reads as a broken webhook and retries or disables).
 *
 * Only consulted when no order id is present: a real order event also carries
 * `restID` + `status`, so this must never be allowed to shadow one.
 */
function isStoreStatusPayload(payload: any): boolean {
  if (!payload || typeof payload !== "object") return false;
  const restId =
    payload.rest_id ?? payload.restId ?? payload.restID ?? payload.restaurantid;
  const status = payload.status ?? payload.store_status ?? payload.storeStatus;
  return (
    Boolean(restId) && status !== undefined && status !== null && status !== ""
  );
}

/**
 * Resolve an order from the POS-assigned id Petpooja sends in the callback's
 * `orderID` field.
 *
 * The inbound handler previously never read that key, and nothing in the
 * codebase was keyed on `petpoojaOrderId` (only the outbound success branch ever
 * wrote it), so a genuine status update could not find the order it referred to.
 *
 * Single-field equality only — `petpoojaOrderId` needs no composite index. When
 * the callback also names a resolvable branch, a match outside that branch is
 * refused rather than applied, so a POS id cannot be used to move another
 * outlet's order.
 */
async function resolveOrderByPosOrderId(
  posOrderId: string,
  branchId: string | null,
): Promise<any> {
  if (!posOrderId) return null;
  try {
    const col = db.collection("orders") as any;
    if (typeof col.where !== "function") return null;
    const snap = await col
      .where("petpoojaOrderId", "==", posOrderId)
      .limit(5)
      .get();
    const docs = snap.docs || [];
    if (!docs.length) return null;
    // Fail CLOSED when the branch cannot be resolved: a bare `orderID` with no
    // usable `restID` must not be able to reach an arbitrary outlet's order.
    // Genuine callbacks always carry restID — the middleware gate requires it.
    if (!branchId) {
      console.warn(
        `[Petpooja Webhook] POS id ${posOrderId} refused: restID unresolved, cannot scope to an outlet`,
      );
      return null;
    }
    const matches = docs.filter(
      (d: any) => ((d.data() || {}) as any).branchId === branchId,
    );
    if (matches.length === 0) {
      console.warn(
        `[Petpooja Webhook] POS id ${posOrderId} matched only orders outside branch ${branchId} — refused`,
      );
      return null;
    }
    // TWO orders in one branch can carry the same POS id (an
    // `accepted_unconfirmed` order stamped from a callback, plus a retry that
    // recorded the same id). Picking the first cancelled/refunded the wrong
    // order; ambiguity must park, exactly like conflicting client refs.
    if (matches.length > 1) {
      console.warn(
        `[Petpooja Webhook] POS id ${posOrderId} is ambiguous inside branch ${branchId} (${matches.length} orders) — refused`,
      );
      return null;
    }
    return matches[0];
  } catch (err) {
    console.warn(
      `[Petpooja Webhook] POS-id lookup failed for ${posOrderId}:`,
      (err as any)?.message || err,
    );
    return null;
  }
}

/**
 * The verified auth context callers SHOULD pass. The handlers accept `unknown`
 * at the parameter boundary so a malformed value cannot bypass the runtime
 * default-deny check (a compile-time-only contract would not protect a
 * JavaScript caller or an untyped route).
 */
export interface PetpoojaWebhookAuth {
  /**
   * True ONLY when `verifyPetpoojaAuth` admitted the caller with the static
   * bearer token. Every other value — omitted, `{}`, `null`, a non-boolean, or
   * an explicit false — is UNTRUSTED and may not write canonical state.
   *
   * Defence in depth: the middleware now 401s every non-GetStoreStatus callback
   * without the token, so an untrusted context here means a wiring bug or a
   * direct call. The default-deny below still refuses to touch the order.
   */
  authenticated?: boolean;
}

export async function handlePetpoojaWebhook(
  payload: any,
  auth: unknown = {},
): Promise<PetpoojaStoreStatusReply | void> {
  // Default-deny. This used to read `auth.authenticated === false`, so an
  // omitted/empty/malformed auth context fell through to the trusted path and
  // could rewrite canonical order status, POS acceptance, refunds and payment
  // facts. Only the boolean `true` set after verification is trusted.
  const trusted = isTrustedPetpoojaAuth(auth);
  const untrusted = !trusted;
  // Documented Get / Update Store Status callbacks share this route. The
  // handler returns their documented reply (or null when the payload is not
  // one of those shapes), so the route can answer with the vendor's body.
  const storeStatusReply = await handlePetpoojaStoreStatus(payload, auth);
  if (storeStatusReply) return storeStatusReply;
  // Our own order references. `order_id` / `clientOrderID` are the legacy
  // client fields. The documented order-status callback instead carries
  // `orderID` = "Unique client order id which is used to update order status at
  // client side" (vendor Apiary V2.1 blueprint), so it is a CLIENT reference
  // first — not automatically the POS's own id.
  const legacyClientRef =
    payload.order_id || payload.clientOrderID || payload.client_order_id;
  const callbackOrderId =
    payload.orderID != null && payload.orderID !== ""
      ? String(payload.orderID)
      : "";
  // Explicit POS id field, when the vendor sends one.
  const explicitPosOrderId =
    payload.petpooja_order_id != null && payload.petpooja_order_id !== ""
      ? String(payload.petpooja_order_id)
      : "";
  // Candidate POS id: the callback `orderID` is only treated as POS-issued when
  // the POS-id fallback below proves it (a matching branch-scoped order), or
  // when the payload carries the explicit petpooja_order_id field.
  const posOrderId = callbackOrderId || explicitPosOrderId;
  let orderId = legacyClientRef;

  // A payload carrying a POS order id is an ORDER event, never a store-status
  // ping, so it must not be swallowed by the store-status branch below. (A real
  // order event also carries restID + status, which is that branch's shape.)
  if (!orderId && !posOrderId && isStoreStatusPayload(payload)) {
    const restIdClaim = String(
      payload.rest_id ??
        payload.restId ??
        payload.restID ??
        payload.restaurantid,
    );
    // Caller-controlled: look up with the exact claim (a padded id must not
    // collide with a real outlet) but store a bounded copy and doc id.
    const restId =
      boundedParkedString(restIdClaim, PARKED_REF_MAX_CHARS) || "(absent)";
    const rawStatus =
      payload.status ?? payload.store_status ?? payload.storeStatus;
    const branchId = await resolveBranchIdForRestId(restIdClaim);
    console.log(
      `[Petpooja Webhook] Store-status ping restID=${restId} status=${JSON.stringify(
        boundedParkedString(rawStatus ?? null, PARKED_STATUS_MAX_CHARS),
      )} ${branchId ? `branch=${branchId}` : "branch=UNLINKED"}`,
    );
    // Recorded, not applied. Petpooja's status encoding for this webhook is
    // unverified, and closing a live outlet on a guessed value is worse than
    // not acting; the recording gives the real encoding to confirm against.
    try {
      await db
        .collection("petpooja_store_status_events")
        .doc(parkedDocId("ss_", restIdClaim))
        .set(
          {
            restId,
            branchId: branchId ?? null,
            rawStatus: boundedParkedString(
              rawStatus ?? null,
              PARKED_STATUS_MAX_CHARS,
            ),
            // A hint row is allowed for an unverified caller (it changes no
            // canonical state), but triage must be able to tell them apart.
            trusted,
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
    } catch (err) {
      console.warn(
        "[Petpooja Webhook] Failed to record store-status event:",
        (err as any)?.message || err,
      );
    }
    return;
  }

  if (!orderId && !posOrderId) {
    throw new Error(
      "Missing order_id / orderID in Petpooja status webhook payload",
    );
  }

  const restIdRaw = String(
    payload.rest_id ??
      payload.restId ??
      payload.restID ??
      payload.restaurantid ??
      "",
  );

  // Resolve the order: CLIENT references first (the documented callback shape),
  // then the POS-assigned id. The POS path stays for callbacks that genuinely
  // carry a POS id, but it must not be used to bypass a contradictory client
  // reference — an id that names another outlet's order is a contradiction, not
  // a miss. Every reference is branch-scoped by the callback's restID.
  let orderDoc: any = null;
  let resolvedBy: "client-callback" | "client-legacy" | "pos" | null = null;
  let parkReason: string | null = null;
  const scopedBranchId = restIdRaw
    ? await resolveBranchIdForRestId(restIdRaw)
    : null;

  // A callback that CLAIMS an outlet we cannot resolve must not fall back to an
  // unscoped client lookup: the claim cannot be verified, so park it. (A payload
  // with no restID at all keeps the legacy behaviour below; the store-status
  // shape was already handled above.)
  if (restIdRaw && !scopedBranchId) {
    parkReason = `restID ${boundedParkedString(
      restIdRaw,
      PARKED_REF_MAX_CHARS,
    )} did not resolve to a linked branch`;
  }

  const clientCandidates: Array<{
    ref: string;
    kind: "client-callback" | "client-legacy";
  }> = [];
  if (legacyClientRef != null && legacyClientRef !== "") {
    clientCandidates.push({
      ref: String(legacyClientRef),
      kind: "client-legacy",
    });
  }
  // The documented `orderID` client ref is only resolvable when the callback
  // names an outlet we can scope it to; a bare id must never reach an order.
  if (
    callbackOrderId &&
    scopedBranchId &&
    !clientCandidates.some((candidate) => candidate.ref === callbackOrderId)
  ) {
    clientCandidates.push({ ref: callbackOrderId, kind: "client-callback" });
  }

  const clientMatches: Array<{
    doc: any;
    kind: "client-callback" | "client-legacy";
  }> = [];
  // ONE batched read for every client reference the callback carries: they used
  // to be fetched one at a time, on a path that runs for every POS callback.
  // `getAllDocs` preserves request order (and degrades to per-ref reads where
  // getAll is unavailable), so the pairing below is positional.
  const clientRefs = clientCandidates.map((candidate) =>
    db.collection("orders").doc(candidate.ref),
  );
  const clientSnaps: Array<DocumentSnapshotLike | undefined> = await getAllDocs(
    db,
    clientRefs,
  );
  for (let index = 0; index < clientCandidates.length; index++) {
    const candidate = clientCandidates[index];
    const snap = clientSnaps[index];
    if (!snap || !snap.exists) continue;
    const docBranch = String(((snap.data() || {}) as any).branchId ?? "");
    if (scopedBranchId && docBranch !== scopedBranchId) {
      // Contradictory client ref/outlet: PARK. Falling through to the POS-id
      // path could apply this callback to a different outlet's order.
      parkReason = `client ref ${boundedParkedString(
        candidate.ref,
        PARKED_REF_MAX_CHARS,
      )} belongs to branch ${docBranch || "none"}, outside callback outlet ${scopedBranchId}`;
      clientMatches.length = 0;
      break;
    }
    clientMatches.push({ doc: snap, kind: candidate.kind });
  }

  if (!parkReason && clientMatches.length > 0) {
    const distinct = new Set(
      clientMatches.map((match) => match.doc.id || match.doc.ref?.id),
    );
    if (distinct.size > 1) {
      // Two references naming two different orders is ambiguous — never pick.
      parkReason = `conflicting client refs ${[...distinct]
        .map((ref) => boundedParkedString(ref, PARKED_REF_MAX_CHARS))
        .join(", ")} in one callback`;
    } else {
      orderDoc = clientMatches[0].doc;
      resolvedBy = clientMatches[0].kind;
    }
  }

  if (!orderDoc && !parkReason && posOrderId) {
    orderDoc = await resolveOrderByPosOrderId(posOrderId, scopedBranchId);
    if (orderDoc) {
      resolvedBy = "pos";
    } else {
      console.warn(
        `[Petpooja Webhook] POS id ${posOrderId} did not match a tracked order (restID ${
          restIdRaw || "absent"
        }, ${scopedBranchId ? `branch ${scopedBranchId}` : "UNLINKED"})`,
      );
    }
  }

  if (!orderDoc) {
    const refKeyRaw = orderId || callbackOrderId || posOrderId;
    // Caller-controlled reference: bound the log, the parked fields and the
    // deterministic doc id so an oversized id cannot fail or abuse the write.
    const refKey =
      boundedParkedString(refKeyRaw, PARKED_REF_MAX_CHARS) || "unknown";
    console.warn(
      `[Petpooja Webhook] Order ${refKey} not resolved${
        parkReason ? ` (${parkReason})` : ""
      }.`,
    );
    try {
      await db
        .collection("unmatched_petpooja_orders")
        .doc(parkedDocId("upo_", refKeyRaw))
        .set(
          {
            orderId: boundedParkedString(orderId ?? null, PARKED_REF_MAX_CHARS),
            // Never label a client ref as a POS id in the review queue.
            posOrderId: boundedParkedString(
              (resolvedBy === "pos" ? posOrderId : explicitPosOrderId) || null,
              PARKED_REF_MAX_CHARS,
            ),
            callbackOrderId: boundedParkedString(
              callbackOrderId || null,
              PARKED_REF_MAX_CHARS,
            ),
            rawStatus: boundedParkedString(
              payload.status || payload.order_status || null,
              PARKED_STATUS_MAX_CHARS,
            ),
            restId: boundedParkedString(
              restIdRaw || null,
              PARKED_REF_MAX_CHARS,
            ),
            status: "needs_review",
            trusted,
            reason: parkReason,
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      await captureErrorSnapshot({
        source: "petpooja",
        severity: "medium",
        message: `Petpooja webhook for ${
          parkReason ? "conflicting/unknown" : "unknown"
        } order ${refKey} parked for review${parkReason ? `: ${parkReason}` : ""}`,
        orderId: refKey,
      });
    } catch (err) {
      console.warn(
        `[Petpooja Webhook] Failed to park unknown order ${refKey}:`,
        (err as any)?.message || err,
      );
    }
    return;
  }

  // Everything downstream keys on OUR order id (refund lookups, doc writes), so
  // normalise to the resolved document's id now that the order is known. `ref.id`
  // is the fallback for a snapshot whose `id` is absent.
  const resolvedOrderId: string =
    orderDoc.id || orderDoc.ref?.id || String(orderId ?? posOrderId);
  orderId = resolvedOrderId;

  const claimedBranch = scopedBranchId;

  // ---- Default-deny gate ----
  // Only a VERIFIED auth context may reach canonical writes. Everything else
  // (omitted auth, `{}`, a malformed value, or an explicit false) is a HINT: the
  // event is parked for human review and returns here — before status, POS
  // acceptance, refunds, payment facts or any other canonical field can be
  // touched. With the bearer contract the middleware already 401s such a
  // callback, so this is the second line of defence, not the gate.
  // The store-status recording above is unchanged because it changes no
  // canonical state.
  if (!trusted) {
    const terminalIntent =
      normalizePetpoojaStatus(payload.status || payload.order_status) ===
        "cancelled" ||
      normalizePetpoojaStatus(payload.status || payload.order_status) ===
        "delivered";
    console.warn(
      `[Petpooja Webhook] UNTRUSTED callback for order ${boundedParkedString(
        resolvedOrderId,
        PARKED_REF_MAX_CHARS,
      )} — hint recorded, canonical state unchanged`,
    );
    try {
      await db
        .collection("unmatched_petpooja_orders")
        .doc(`upo_${resolvedOrderId}`)
        .set(
          {
            orderId: boundedParkedString(resolvedOrderId, PARKED_REF_MAX_CHARS),
            // Same rule as the primary park: a client ref is never labelled a
            // POS id in the review queue.
            posOrderId: boundedParkedString(
              (resolvedBy === "pos" ? posOrderId : explicitPosOrderId) || null,
              PARKED_REF_MAX_CHARS,
            ),
            callbackOrderId: boundedParkedString(
              callbackOrderId || null,
              PARKED_REF_MAX_CHARS,
            ),
            rawStatus: boundedParkedString(
              payload.status || payload.order_status || null,
              PARKED_STATUS_MAX_CHARS,
            ),
            restId: boundedParkedString(
              restIdRaw || null,
              PARKED_REF_MAX_CHARS,
            ),
            status: "needs_review",
            trusted: false,
            // POS-03's machine-readable label is kept for terminal intents
            // (operators/tests key on it); every other unverified event gets
            // the neutral label. Either way NOTHING canonical is written.
            reason: terminalIntent
              ? "untrusted_terminal_status"
              : "unauthenticated_callback",
            detail: terminalIntent
              ? `unauthenticated terminal status "${String(
                  boundedParkedString(
                    payload.status || payload.order_status,
                    PARKED_STATUS_MAX_CHARS,
                  ),
                )}" refused — a credential is required to complete or cancel an order`
              : "unauthenticated Petpooja callback — canonical state not applied",
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
    } catch (err) {
      console.warn(
        `[Petpooja Webhook] Failed to park untrusted order ${resolvedOrderId}:`,
        (err as any)?.message || err,
      );
    }
    return;
  }

  // First PRESENT status wins. `||` dropped a real `0` (a vendor code, not
  // absence) and let an empty string shadow a populated `order_status`;
  // `??` alone would let `""` shadow it instead. Absence - both keys
  // missing, null, or empty - is `null`, never `undefined`, because an
  // explicitly-undefined value fails the whole Firestore write below.
  const pickStatus = (value: any): any =>
    value !== undefined && value !== null && value !== "" ? value : null;
  const rawStatus =
    pickStatus(payload.status) ?? pickStatus(payload.order_status);
  const canonicalStatus = normalizePetpoojaStatus(rawStatus);

  // Replay identity for THIS admitted callback. The vendor sends no event id, so
  // the key is derived from the callback: outlet + order + normalized intent +
  // payload hash. An exact redelivery inside the freshness window is suppressed
  // inside the same transaction that would apply it; anything different is a
  // distinct callback and must never be dropped.
  const replayKey = petpoojaReplayKey({
    restId: restIdRaw,
    orderId: resolvedOrderId,
    intent: canonicalStatus,
    payload,
  });

  const docTarget = db.collection("orders").doc(resolvedOrderId);
  const orderRef =
    orderDoc.ref && typeof orderDoc.ref.get === "function"
      ? orderDoc.ref
      : docTarget;

  // SECURITY (POS-03, belt-and-braces): an unverified callback must never apply a
  // TERMINAL status. CANCELLED would cancel a real order and park a refund;
  // DELIVERED would close it. The default-deny gate above already returns for
  // every untrusted caller, so this is reached only if that gate is ever relaxed
  // — it parks the event for review and leaves the order untouched. Non-terminal
  // claims are NOT applied for an unverified caller either.
  if (
    untrusted &&
    (canonicalStatus === "cancelled" || canonicalStatus === "delivered")
  ) {
    console.warn(
      `[Petpooja Webhook] untrusted callback for order ${boundedParkedString(
        resolvedOrderId,
        PARKED_REF_MAX_CHARS,
      )} carried terminal status "${String(
        boundedParkedString(rawStatus, PARKED_STATUS_MAX_CHARS),
      )}" (${canonicalStatus}) — parked, order untouched`,
    );
    try {
      await db
        .collection("unmatched_petpooja_orders")
        .doc(`upo_${resolvedOrderId}`)
        .set(
          {
            orderId: boundedParkedString(resolvedOrderId, PARKED_REF_MAX_CHARS),
            posOrderId: boundedParkedString(
              (resolvedBy === "pos" ? posOrderId : explicitPosOrderId) || null,
              PARKED_REF_MAX_CHARS,
            ),
            callbackOrderId: boundedParkedString(
              callbackOrderId || null,
              PARKED_REF_MAX_CHARS,
            ),
            rawStatus: boundedParkedString(
              rawStatus ?? null,
              PARKED_STATUS_MAX_CHARS,
            ),
            restId: boundedParkedString(
              restIdRaw || null,
              PARKED_REF_MAX_CHARS,
            ),
            status: "needs_review",
            reason: "untrusted_terminal_status",
            detail: `unauthenticated terminal status "${String(
              boundedParkedString(rawStatus, PARKED_STATUS_MAX_CHARS),
            )}" refused — a credential is required to complete or cancel an order`,
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
    } catch (err) {
      console.warn(
        `[Petpooja Webhook] Failed to park untrusted terminal event for order ${boundedParkedString(
          resolvedOrderId,
          PARKED_REF_MAX_CHARS,
        )}:`,
        (err as any)?.message || err,
      );
    }
    return;
  }

  // ---- Replay defense (finding: duplicate POS redeliveries) ----
  // When the POS supplies an event id, an id already processed on this order
  // within the freshness window is a REDelivery — applying it again re-runs
  // side effects (refund-request parking) and rewrites status. The window
  // bounds how long the marker is authoritative (same convention as the
  // dispatch webhook freshness guard).
  const eventId =
    payload.id != null && payload.id !== ""
      ? String(payload.id)
      : typeof payload.event_id === "string" && payload.event_id
        ? payload.event_id
        : null;
  const EVENT_FRESHNESS_MS = PETPOOJA_REPLAY_WINDOW_MS;

  // Canonical object form (both apps + triggers accept it; bare strings with
  // lowercase codes break Delivery tracking).
  const statusMeta: Record<
    string,
    { code: string; label: string; kind: string; terminal: boolean }
  > = {
    accepted: {
      code: "CONFIRMED",
      label: "Order confirmed",
      kind: "upcoming",
      terminal: false,
    },
    ready: {
      code: "READY_FOR_PICKUP",
      label: "Ready for pickup",
      kind: "in_progress",
      terminal: false,
    },
    out_for_delivery: {
      code: "OUT_FOR_DELIVERY",
      label: "Out for delivery",
      kind: "in_progress",
      terminal: false,
    },
    delivered: {
      code: "DELIVERED",
      label: "Delivered",
      kind: "completed",
      terminal: true,
    },
    cancelled: {
      code: "CANCELLED",
      label: "Cancelled",
      kind: "cancelled",
      terminal: true,
    },
  };

  interface PlanStatusUpdateParams {
    freshOrderData: Record<string, any>;
    payload: any;
    canonicalStatus: string;
    rawStatus: any;
    eventId: string | null;
    eventFreshnessMs: number;
    replayKey: string;
    resolvedOrderId: string;
    resolvedBy: "client-callback" | "client-legacy" | "pos" | null;
    posOrderId: string;
    explicitPosOrderId: string;
    callbackOrderId: string;
    claimedBranch: string | null;
    untrusted: boolean;
    hasExistingPendingRefund: boolean;
    statusMeta: Record<
      string,
      { code: string; label: string; kind: string; terminal: boolean }
    >;
  }

  type StatusPlanResult =
    | {
        action: "untrusted_branch_mismatch";
        claimedBranch: string | null;
        orderBranch: string;
      }
    | {
        action: "untrusted_terminal_refused";
        canonicalStatus: string;
        claimedBranch: string | null;
      }
    | {
        action: "pos_binding_mismatch";
        posOrderId: string;
        currentPosOrderId: string;
      }
    | { action: "replay_ignored"; eventId: string }
    | { action: "terminal_ignored"; currentCode?: string; currentKind?: string }
    | {
        action: "apply";
        updateData: Record<string, any>;
        refundData: Record<string, any> | null;
        untrustedCancellation: boolean;
        statementFlag?: any;
      };

  const planStatusUpdate = (
    params: PlanStatusUpdateParams,
  ): StatusPlanResult => {
    const {
      freshOrderData,
      payload,
      canonicalStatus,
      rawStatus,
      eventId,
      eventFreshnessMs,
      replayKey,
      resolvedOrderId,
      resolvedBy,
      posOrderId,
      explicitPosOrderId,
      callbackOrderId,
      claimedBranch,
      untrusted,
      hasExistingPendingRefund,
      statusMeta,
    } = params;

    // 1. Untrusted branch re-check on fresh snapshot:
    // An unauthenticated callback must not steer an order re-linked concurrently to another branch
    if (untrusted) {
      const freshOrderBranch = String(freshOrderData.branchId ?? "");
      if (
        !claimedBranch ||
        !freshOrderBranch ||
        freshOrderBranch !== claimedBranch
      ) {
        return {
          action: "untrusted_branch_mismatch",
          claimedBranch,
          orderBranch: freshOrderBranch,
        };
      }
    }

    // 2. F8 (terminal-flip integrity): a caller WITHOUT a verified credential
    // could still mark an order DELIVERED or CANCELLED. A terminal flip is
    // irreversible here (the terminal guard refuses every later callback, and a
    // cancel additionally parks a refund), so an unverified caller must not be
    // able to end a live order. Since the bearer contract this branch is only
    // reachable through a wiring bug or a direct call — the middleware 401s such
    // callbacks before the handler — but it stays as the second line of defence.
    if (untrusted && statusMeta[canonicalStatus]?.terminal === true) {
      return {
        action: "untrusted_terminal_refused",
        canonicalStatus,
        claimedBranch,
      };
    }

    // 3. POS binding re-check on fresh snapshot:
    // An order resolved purely by POS id must still be bound to that exact POS id
    if (resolvedBy === "pos") {
      const freshPosId = String(freshOrderData.petpoojaOrderId ?? "");
      if (freshPosId !== posOrderId) {
        return {
          action: "pos_binding_mismatch",
          posOrderId,
          currentPosOrderId: freshPosId,
        };
      }
    }

    // 3. Replay defense on fresh snapshot
    if (eventId) {
      const lastId = freshOrderData.petpoojaWebhookEventId;
      const lastRaw = freshOrderData.petpoojaWebhookReceivedAtMs;
      const lastMs =
        typeof lastRaw === "number" && Number.isFinite(lastRaw)
          ? lastRaw
          : lastRaw && typeof lastRaw.toMillis === "function"
            ? lastRaw.toMillis()
            : 0;
      if (
        lastId === eventId &&
        lastMs > 0 &&
        Date.now() - lastMs < eventFreshnessMs
      ) {
        return { action: "replay_ignored", eventId };
      }
    }

    // 3b. Replay defense for vendors that send NO event id (Petpooja today).
    // The derived key covers outlet + order + intent + full payload, so only an
    // EXACT redelivery is suppressed, and only inside the freshness window. The
    // marker is written in the same transaction as the effect it guards, so a
    // suppressed duplicate cannot run refund parking or status writes twice.
    {
      const lastKey = freshOrderData.petpoojaLastReplayKey;
      const lastRaw = freshOrderData.petpoojaReplayAppliedAtMs;
      const lastMs =
        typeof lastRaw === "number" && Number.isFinite(lastRaw)
          ? lastRaw
          : lastRaw && typeof lastRaw.toMillis === "function"
            ? lastRaw.toMillis()
            : 0;
      if (
        lastKey === replayKey &&
        lastMs > 0 &&
        Date.now() - lastMs < eventFreshnessMs
      ) {
        return { action: "replay_ignored", eventId: replayKey };
      }
    }

    // 4. Terminal-state guard on fresh snapshot
    const currentStatus = freshOrderData.status;
    const currentCode =
      typeof currentStatus === "string"
        ? currentStatus
        : (currentStatus?.code as string | undefined);
    const currentKind =
      typeof currentStatus === "object" && currentStatus
        ? (currentStatus.kind as string | undefined)
        : undefined;
    const terminalNow =
      (typeof currentStatus === "object" && currentStatus?.terminal === true) ||
      // bumpStatus (orderStatus.ts) also freezes a top-level `terminal`
      // stamp; a doc carrying only that flag must not be rewound either.
      freshOrderData.terminal === true ||
      currentKind === "completed" ||
      currentKind === "cancelled" ||
      currentKind === "failed" ||
      // COMPLETED (dine-in delivered) and PICKED_UP (takeaway delivered) are
      // the other terminal codes in this repository; they come from the ONE
      // canonical completed family (orderStatus.ts) — never re-list them here.
      // Keep this in step with `isCancelledOrTerminal` (orderPush.ts) AND the
      // terminal list in bumpStatus (orderStatus.ts): CANCELED is the US
      // spelling routeTransfers/razorpay also store, and REFUNDED/FAILED are
      // terminal there — a row carrying only the code (legacy bare-string
      // statuses included), no `kind`, no `terminal` flag, must still not be
      // rewound by a late vendor callback (which would also re-park refunds
      // and re-settle COD cash on a finished order).
      (typeof currentCode === "string" &&
        [
          ...COMPLETED_STATUS_CODES,
          "CANCELLED",
          "CANCELED",
          "REFUNDED",
          "FAILED",
        ].includes(currentCode.trim().toUpperCase())) ||
      String(freshOrderData.deliveryStatus ?? "")
        .trim()
        .toLowerCase() === "delivered";

    if (terminalNow) {
      return { action: "terminal_ignored", currentCode, currentKind };
    }

    // 5. Mutation & refund planning on fresh snapshot
    // A callback that resolved to a real order but carried NO status field (or
    // only empty-string status keys) must not plant `undefined` here: the Admin
    // SDK rejects an explicitly-undefined value anywhere in the merged payload,
    // so the WHOLE write throws, the webhook answers 500, and every vendor
    // redelivery fails identically - the order never even records
    // `petpoojaWebhookEventId`. Absence is recorded as `null` (a value that
    // says "the POS sent no status"), and a falsy-but-real `0` is preserved.
    const updateData: Record<string, any> = {
      petpoojaKitchenStatus: rawStatus ?? null,
      updatedAt: FieldValue.serverTimestamp(),
    };

    const accepting =
      canonicalStatus !== "cancelled" && canonicalStatus !== "unknown";
    // An accepted-but-id-less order (POS-01) holds no POS id yet. It is already
    // at the POS, so a later CREDENTIALED callback that supplies the POS id can
    // only add traceability — it can never drop a genuinely un-pushed order from
    // the retry queue, because no retry exists for this state.
    const acceptedUnconfirmed =
      freshOrderData.petpoojaStatus === "accepted_unconfirmed";
    // Only an id the lookup PROVED may be stamped. An explicit field is a claim:
    // it is accepted only when it already equals this order's stored POS id, or
    // when the order is accepted_unconfirmed and the id arrives on an
    // authenticated callback (explicit POS-id field, never the client-ref field).
    const posDerivedId =
      resolvedBy === "pos"
        ? freshOrderData.petpoojaOrderId === posOrderId
          ? posOrderId
          : ""
        : explicitPosOrderId &&
            (freshOrderData.petpoojaOrderId === explicitPosOrderId ||
              acceptedUnconfirmed)
          ? explicitPosOrderId
          : "";

    if (
      !untrusted &&
      posDerivedId &&
      (freshOrderData.petpoojaOrderId !== posDerivedId ||
        acceptedUnconfirmed) &&
      accepting
    ) {
      updateData.petpoojaOrderId = posDerivedId;
      updateData.petpoojaStatus = "synced";
      updateData.petpoojaSyncStatus = "synced";
    } else if (
      !untrusted &&
      accepting &&
      !freshOrderData.petpoojaOrderId &&
      (resolvedBy === "client-callback" ||
        (resolvedBy === "client-legacy" && callbackOrderId))
    ) {
      updateData.petpoojaAcceptedNoId = true;
      updateData.petpoojaAcceptedNoIdAt = FieldValue.serverTimestamp();
      updateData.petpoojaCallbackAck = JSON.stringify(payload).slice(0, 500);
      updateData.petpoojaAcceptedNoIdSource =
        resolvedBy === "client-callback"
          ? "callback_client_ref"
          : "callback_unproven_id";
      updateData.petpoojaStatus = "synced";
      updateData.petpoojaSyncStatus = "synced";
      if (resolvedBy === "client-callback") {
        updateData.petpoojaCallbackClientRef = callbackOrderId;
        if (explicitPosOrderId) {
          updateData.petpoojaCallbackOrderId = explicitPosOrderId;
        }
      } else if (callbackOrderId) {
        updateData.petpoojaCallbackOrderId = callbackOrderId;
      }
    } else if (untrusted) {
      const claimedId =
        posDerivedId ||
        (callbackOrderId && resolvedBy !== "client-callback"
          ? callbackOrderId
          : "");
      if (claimedId && freshOrderData.petpoojaOrderId !== claimedId) {
        updateData.petpoojaCallbackOrderId = claimedId;
      } else if (resolvedBy === "client-callback" && callbackOrderId) {
        updateData.petpoojaCallbackClientRef = callbackOrderId;
      }
    }

    if (eventId) {
      updateData.petpoojaWebhookEventId = eventId;
      updateData.petpoojaWebhookReceivedAtMs = Date.now();
    }

    // Replay marker: recorded with the effect it guards, so the next identical
    // delivery inside the window is suppressed and a later one (outside it) is
    // a fresh, idempotent application.
    updateData.petpoojaLastReplayKey = replayKey;
    updateData.petpoojaReplayAppliedAtMs = Date.now();

    // Stale vendor status is not applied (F4): an authenticated but delayed
    // callback must not rewind the kitchen lifecycle. `currentCode` is read from
    // the FRESH transactional snapshot above; when both codes are ranked, a
    // same-or-lower incoming rank leaves `status` untouched (the raw kitchen
    // status, event marker and POS binding above are still recorded). A code the
    // vocabulary does not rank — legacy/unknown current, or an unranked vendor
    // status — keeps the existing apply behaviour.
    if (canonicalStatus !== "unknown" && statusMeta[canonicalStatus]) {
      const incomingRank = canonicalStatusRank(
        statusMeta[canonicalStatus].code,
      );
      const currentRank = canonicalStatusRank(currentCode);
      if (
        incomingRank === null ||
        currentRank === null ||
        incomingRank > currentRank
      ) {
        updateData.status = statusMeta[canonicalStatus];
      }
    }

    let refundData: Record<string, any> | null = null;
    if (canonicalStatus === "cancelled") {
      updateData.cancelledAt = FieldValue.serverTimestamp();
      updateData.cancellationReason =
        payload.cancel_reason ||
        payload.reason ||
        "Cancelled by kitchen operator in Petpooja POS";

      if (!untrusted) {
        const payment = freshOrderData.payment;
        const alreadyRefunded =
          freshOrderData.refundStatus === "refunded" ||
          payment?.refunded === true;
        if (
          payment?.razorpayPaymentId &&
          !alreadyRefunded &&
          !hasExistingPendingRefund
        ) {
          const amountPaise =
            typeof payment?.amount === "number"
              ? payment.amount
              : typeof freshOrderData.pricing?.grandTotal === "number"
                ? Math.round(freshOrderData.pricing.grandTotal * 100)
                : null;
          refundData = {
            // Canonical machine-row identity, mirroring the row
            // cancelRefundObligation writes: consumers key off these fields
            // (`isMachineRefund` gates brand-only disposal on
            // ownership/source, the console renders paymentId/gatewayStatus,
            // the alert claim counts alertAttempts). Without them this row
            // read as a human-created request a branch operator could reject.
            id: `refund_pos_cancel_${resolvedOrderId}`,
            orderId: resolvedOrderId,
            branchId: freshOrderData.branchId ?? null,
            paymentId: payment.razorpayPaymentId,
            razorpayPaymentId: payment.razorpayPaymentId,
            amountPaise,
            currency: "INR",
            reason: "POS_CANCELLED",
            detail:
              payload.cancel_reason ||
              payload.reason ||
              "Cancelled by kitchen operator in Petpooja POS",
            status: "PENDING",
            source: "petpooja_pos_cancel",
            ownership: "machine",
            processedBy: null,
            gatewayStatus:
              amountPaise === null
                ? "awaiting_amount_reconciliation"
                : "awaiting_approval",
            alertAttempts: 0,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };
          // NESTED map, not a dotted key: `set(..., {merge:true})` treats a
          // dotted key as a literal field name, so the real
          // `payment.refundStatus` readers never saw the pending marker.
          updateData.payment = {
            ...(updateData.payment && typeof updateData.payment === "object"
              ? updateData.payment
              : {}),
            refundStatus: "PENDING_APPROVAL",
          };
        }
      }
    }

    return {
      action: "apply",
      updateData,
      refundData,
      untrustedCancellation: untrusted && canonicalStatus === "cancelled",
    };
  };

  /**
   * F8: park + alert a terminal status we refused because the caller presented
   * no credential. Kept out of the transaction (a refusal must never write to
   * the order) and best-effort so a park failure cannot turn a refusal into a 5xx.
   */
  const parkUntrustedTerminal = async (
    refusedStatus: string,
  ): Promise<void> => {
    console.warn(
      `[Petpooja Webhook] untrusted callback for order ${boundedParkedString(
        resolvedOrderId,
        PARKED_REF_MAX_CHARS,
      )} refused: terminal status "${String(
        boundedParkedString(refusedStatus, PARKED_STATUS_MAX_CHARS),
      )}" requires an authenticated caller — no status change applied`,
    );
    try {
      await db
        .collection("unmatched_petpooja_orders")
        .doc(`upo_${resolvedOrderId}`)
        .set(
          {
            orderId: boundedParkedString(resolvedOrderId, PARKED_REF_MAX_CHARS),
            posOrderId: boundedParkedString(
              (resolvedBy === "pos" ? posOrderId : explicitPosOrderId) || null,
              PARKED_REF_MAX_CHARS,
            ),
            callbackOrderId: boundedParkedString(
              callbackOrderId || null,
              PARKED_REF_MAX_CHARS,
            ),
            rawStatus: boundedParkedString(
              payload.status || payload.order_status || null,
              PARKED_STATUS_MAX_CHARS,
            ),
            restId: boundedParkedString(
              restIdRaw || null,
              PARKED_REF_MAX_CHARS,
            ),
            status: "needs_review",
            // POS-03: the review queue's terminal-refusal label (unchanged for
            // operators/tests); the human detail rides alongside it.
            reason: "untrusted_terminal_status",
            detail: `unauthenticated terminal status "${String(
              boundedParkedString(refusedStatus, PARKED_STATUS_MAX_CHARS),
            )}" refused — a credential is required to complete or cancel an order`,
            receivedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
    } catch (err) {
      console.warn(
        `[Petpooja Webhook] Failed to park refused unauthenticated terminal status for ${boundedParkedString(
          resolvedOrderId,
          PARKED_REF_MAX_CHARS,
        )}:`,
        (err as any)?.message || err,
      );
    }
    await captureErrorSnapshot({
      source: "petpooja",
      severity: "high",
      message: `Unauthenticated Petpooja callback attempted a terminal status "${refusedStatus}" for order ${resolvedOrderId} — refused and parked for review`,
      orderId: resolvedOrderId,
    });
  };

  // P3: a verified cancellation coming FROM the POS still needs the shared
  // coupon/courier cleanup. That obligation is persisted with the transition.
  const posOriginatedCancellation =
    canonicalStatus === "cancelled" && !untrusted;

  if (db && typeof (db as any).runTransaction === "function") {
    const txOutcome = await (db as any).runTransaction(async (tx: any) => {
      // 1. ALL READS FIRST: Fresh snapshot of the order document
      const freshSnap = await tx.get(orderRef);
      if (!freshSnap.exists) {
        return { action: "not_found" as const };
      }
      const freshOrderData = (freshSnap.data() || {}) as Record<string, any>;

      // Read existing pending refunds if cancellation (all reads before writes)
      let hasExistingPendingRefund = false;
      const refundDocRef = db
        .collection("refunds")
        .doc(`refund_pos_cancel_${resolvedOrderId}`);

      if (canonicalStatus === "cancelled" && !untrusted) {
        const payment = freshOrderData.payment;
        const alreadyRefunded =
          freshOrderData.refundStatus === "refunded" ||
          payment?.refunded === true;
        if (payment?.razorpayPaymentId && !alreadyRefunded) {
          const existingRefundSnap = await tx.get(refundDocRef);
          hasExistingPendingRefund = existingRefundSnap.exists;
          if (!hasExistingPendingRefund) {
            // NO try-catch: if index missing or datastore down, error propagates to abort tx (fail closed)
            const pendingQuery = db
              .collection("refunds")
              .where("orderId", "==", resolvedOrderId)
              .where("status", "==", "PENDING")
              .limit(1);
            const querySnap = await tx.get(pendingQuery);
            if (querySnap && !querySnap.empty) {
              hasExistingPendingRefund = true;
            }
          }
        }
      }

      // 2. Evaluate plan on fresh snapshot
      const plan = planStatusUpdate({
        freshOrderData,
        payload,
        canonicalStatus,
        rawStatus,
        eventId,
        eventFreshnessMs: EVENT_FRESHNESS_MS,
        replayKey,
        resolvedOrderId,
        resolvedBy,
        posOrderId,
        explicitPosOrderId,
        callbackOrderId,
        claimedBranch,
        untrusted,
        hasExistingPendingRefund,
        statusMeta,
      });

      if (plan.action !== "apply") {
        return plan;
      }

      // P3: persist the shared cancel obligation WITH the status transition,
      // still before any write in this transaction (Firestore forbids a read
      // after a write). A crash after commit leaves a durable cleanup to drain.
      if (posOriginatedCancellation) {
        const branch =
          typeof freshOrderData.branchId === "string" && freshOrderData.branchId
            ? freshOrderData.branchId
            : claimedBranch || null;
        await enqueuePosCancelSideEffectsTx(tx, resolvedOrderId, branch);
      }

      // COD cash: settle a POS DELIVERED in THIS transaction, before writes.
      let statementFlag: any = null;
      if (canonicalStatus === "delivered") {
        const cashSettlement = await applyProviderDeliveredCashSettlementInTx(tx, freshOrderData, resolvedOrderId);
        statementFlag = cashSettlement.statementFlag;
        Object.assign(plan.updateData, cashSettlement.patch);
      }

      // 3. ALL WRITES AFTER ALL READS
      if (plan.refundData) {
        tx.set(refundDocRef, plan.refundData);
      }
      tx.set(orderRef, plan.updateData, { merge: true });

      return { ...plan, statementFlag };
    });

    // Logging & side-effects outside retryable transaction
    if (txOutcome.action === "not_found") {
      return;
    }
    if (txOutcome.action === "untrusted_terminal_refused") {
      await parkUntrustedTerminal(txOutcome.canonicalStatus);
      return;
    }
    if (txOutcome.action === "untrusted_branch_mismatch") {
      console.warn(
        `[Petpooja Webhook] untrusted callback for order ${resolvedOrderId} refused: restID ${restIdRaw || "absent"} resolves to ${
          txOutcome.claimedBranch || "UNLINKED"
        }, order belongs to ${txOutcome.orderBranch || "none"}`,
      );
      try {
        await db
          .collection("unmatched_petpooja_orders")
          .doc(`upo_${resolvedOrderId}`)
          .set(
            {
              orderId: resolvedOrderId,
              posOrderId:
                (resolvedBy === "pos" ? posOrderId : explicitPosOrderId) ||
                null,
              callbackOrderId: callbackOrderId || null,
              rawStatus: payload.status || payload.order_status || null,
              restId: restIdRaw || null,
              status: "needs_review",
              reason: `order belongs to branch ${txOutcome.orderBranch || "none"}, outside callback outlet ${txOutcome.claimedBranch || "UNLINKED"}`,
              receivedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
      } catch (err) {
        console.warn(
          `[Petpooja Webhook] Failed to park refused untrusted order ${resolvedOrderId}:`,
          (err as any)?.message || err,
        );
      }
      return;
    }
    if (txOutcome.action === "pos_binding_mismatch") {
      console.warn(
        `[Petpooja Webhook] POS id ${txOutcome.posOrderId} no longer bound to order ${resolvedOrderId} (current: ${
          txOutcome.currentPosOrderId || "none"
        }) — ignored`,
      );
      try {
        await db
          .collection("unmatched_petpooja_orders")
          .doc(`upo_${txOutcome.posOrderId || resolvedOrderId}`)
          .set(
            {
              orderId: resolvedOrderId,
              posOrderId: txOutcome.posOrderId || null,
              callbackOrderId: callbackOrderId || null,
              rawStatus: payload.status || payload.order_status || null,
              restId: restIdRaw || null,
              status: "needs_review",
              reason: `POS id ${txOutcome.posOrderId} binding mismatch in transaction (current: ${txOutcome.currentPosOrderId || "none"})`,
              receivedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
      } catch (err) {
        console.warn(
          `[Petpooja Webhook] Failed to park POS binding mismatch order ${resolvedOrderId}:`,
          (err as any)?.message || err,
        );
      }
      return;
    }
    if (txOutcome.action === "replay_ignored") {
      console.warn(
        `[Petpooja Webhook] Replay of callback ${txOutcome.eventId} for order ${resolvedOrderId} inside freshness window — suppressed`,
      );
      return;
    }
    if (txOutcome.action === "terminal_ignored") {
      console.warn(
        `[Petpooja Webhook] Ignoring kitchen status "${String(rawStatus)}" for TERMINAL order ${resolvedOrderId} ` +
          `(current: ${txOutcome.currentCode || txOutcome.currentKind || "unknown"}) — no rewind, no refund side effects`,
      );
      return;
    }
    if (txOutcome.action === "apply") {
      if ((txOutcome as any).statementFlag) logCashCompletionAfterStatement((txOutcome as any).statementFlag);
      if (txOutcome.untrustedCancellation) {
        console.warn(
          `[Petpooja Webhook] Unauthenticated cancellation for order ${resolvedOrderId} — refund injection refused`,
        );
      }
      // P3: run the persisted shared cleanup (coupon release + courier cleanup)
      // exactly once, with NO outbound POS cancel for a POS-originated event.
      if (posOriginatedCancellation) {
        await processPosCancelSideEffectObligation(resolvedOrderId).catch(
          (err: any) => {
            console.warn(
              `[Petpooja Webhook] POS cancel side-effect drain failed for ${resolvedOrderId}:`,
              err?.message || err,
            );
          },
        );
      }
      return;
    }

    // CRITICAL: UNCONDITIONAL RETURN — NEVER FALL THROUGH TO PLAIN WRITE
    return;
  } else {
    // Shim/no-tx fallback ONLY for datastores without runTransaction
    const freshSnap =
      orderRef && typeof orderRef.get === "function"
        ? await orderRef.get()
        : typeof docTarget.get === "function"
          ? await docTarget.get()
          : orderDoc;

    if (!freshSnap?.exists) {
      return;
    }
    const freshOrderData = (freshSnap.data() || {}) as Record<string, any>;

    let hasExistingPendingRefund = false;
    const refundDocRef = db
      .collection("refunds")
      .doc(`refund_pos_cancel_${resolvedOrderId}`);

    if (canonicalStatus === "cancelled" && !untrusted) {
      const payment = freshOrderData.payment;
      const alreadyRefunded =
        freshOrderData.refundStatus === "refunded" ||
        payment?.refunded === true;
      if (payment?.razorpayPaymentId && !alreadyRefunded) {
        try {
          const existingRefundSnap = await refundDocRef.get();
          hasExistingPendingRefund = existingRefundSnap.exists;
          if (!hasExistingPendingRefund) {
            const pendingQuery = db
              .collection("refunds")
              .where("orderId", "==", resolvedOrderId)
              .where("status", "==", "PENDING")
              .limit(1);
            const querySnap = await pendingQuery.get();
            if (querySnap && !querySnap.empty) {
              hasExistingPendingRefund = true;
            }
          }
        } catch (err) {
          console.error(
            `Refund-request lookup failed on Petpooja cancel for ${resolvedOrderId}:`,
            (err as any)?.message || err,
          );
        }
      }
    } else {
      console.warn(
        `[Petpooja Webhook] Unauthenticated cancellation for order ${orderId} — refund injection refused`,
      );
    }

    const plan = planStatusUpdate({
      freshOrderData,
      payload,
      canonicalStatus,
      rawStatus,
      eventId,
      eventFreshnessMs: EVENT_FRESHNESS_MS,
      replayKey,
      resolvedOrderId,
      resolvedBy,
      posOrderId,
      explicitPosOrderId,
      callbackOrderId,
      claimedBranch,
      untrusted,
      hasExistingPendingRefund,
      statusMeta,
    });

    if (plan.action === "apply") {
      // COD cash settlement on the no-transaction shim path (test datastores).
      if (canonicalStatus === "delivered") {
        const cashSettlement = await applyProviderDeliveredCashSettlementInTx(
          { get: (ref: any) => ref.get(), set: (ref: any, data: any, opts?: any) => ref.set(data, opts) },
          freshOrderData,
          resolvedOrderId
        );
        if (cashSettlement.statementFlag) logCashCompletionAfterStatement(cashSettlement.statementFlag);
        Object.assign(plan.updateData, cashSettlement.patch);
      }
      if (plan.refundData) {
        await refundDocRef.set(plan.refundData);
      }
      if (orderDoc.ref && typeof orderDoc.ref.set === "function") {
        await orderDoc.ref.set(plan.updateData, { merge: true });
      } else {
        await docTarget.set(plan.updateData, { merge: true });
      }
      if (plan.untrustedCancellation) {
        console.warn(
          `[Petpooja Webhook] Unauthenticated cancellation for order ${resolvedOrderId} — refund injection refused`,
        );
      }
      // P3: same durable obligation on the no-transaction shim path.
      if (posOriginatedCancellation) {
        const branch =
          typeof freshOrderData.branchId === "string" && freshOrderData.branchId
            ? freshOrderData.branchId
            : claimedBranch || null;
        await enqueuePosCancelSideEffects(resolvedOrderId, branch).catch(
          () => undefined,
        );
        await processPosCancelSideEffectObligation(resolvedOrderId).catch(
          () => undefined,
        );
      }
      return;
    } else if (plan.action === "untrusted_terminal_refused") {
      await parkUntrustedTerminal(plan.canonicalStatus);
      return;
    } else if (plan.action === "untrusted_branch_mismatch") {
      console.warn(
        `[Petpooja Webhook] untrusted callback for order ${resolvedOrderId} refused: restID ${restIdRaw || "absent"} resolves to ${
          plan.claimedBranch || "UNLINKED"
        }, order belongs to ${plan.orderBranch || "none"}`,
      );
      try {
        await db
          .collection("unmatched_petpooja_orders")
          .doc(`upo_${resolvedOrderId}`)
          .set(
            {
              orderId: resolvedOrderId,
              posOrderId:
                (resolvedBy === "pos" ? posOrderId : explicitPosOrderId) ||
                null,
              callbackOrderId: callbackOrderId || null,
              rawStatus: payload.status || payload.order_status || null,
              restId: restIdRaw || null,
              status: "needs_review",
              reason: `order belongs to branch ${plan.orderBranch || "none"}, outside callback outlet ${plan.claimedBranch || "UNLINKED"}`,
              receivedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
      } catch (err) {
        console.warn(
          `[Petpooja Webhook] Failed to park refused untrusted order ${resolvedOrderId}:`,
          (err as any)?.message || err,
        );
      }
      return;
    } else if (plan.action === "pos_binding_mismatch") {
      console.warn(
        `[Petpooja Webhook] POS id ${plan.posOrderId} no longer bound to order ${resolvedOrderId} (current: ${
          plan.currentPosOrderId || "none"
        }) — ignored`,
      );
      try {
        await db
          .collection("unmatched_petpooja_orders")
          .doc(`upo_${plan.posOrderId || resolvedOrderId}`)
          .set(
            {
              orderId: resolvedOrderId,
              posOrderId: plan.posOrderId || null,
              callbackOrderId: callbackOrderId || null,
              rawStatus: payload.status || payload.order_status || null,
              restId: restIdRaw || null,
              status: "needs_review",
              reason: `POS id ${plan.posOrderId} binding mismatch in fallback (current: ${plan.currentPosOrderId || "none"})`,
              receivedAt: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
      } catch (err) {
        console.warn(
          `[Petpooja Webhook] Failed to park POS binding mismatch order ${resolvedOrderId}:`,
          (err as any)?.message || err,
        );
      }
      return;
    } else if (plan.action === "replay_ignored") {
      console.warn(
        `[Petpooja Webhook] Replay of event ${plan.eventId} for order ${resolvedOrderId} inside freshness window — ignored`,
      );
      return;
    } else if (plan.action === "terminal_ignored") {
      console.warn(
        `[Petpooja Webhook] Ignoring kitchen status "${String(rawStatus)}" for TERMINAL order ${resolvedOrderId} ` +
          `(current: ${plan.currentCode || plan.currentKind || "unknown"}) — no rewind, no refund side effects`,
      );
      return;
    }

    return;
  }
}
