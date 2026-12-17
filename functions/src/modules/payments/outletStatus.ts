import { db } from "../../core/firebase";
import { resolveStorefrontForBranch, staffCloseOverrideInForce } from "../stores/storeStatus";
import { resolveStoreOutletIds } from "../stores/privateOutletIds";

/**
 * F2 (staging 2026-11-21, Test 9): the staff "close" was only a shop window.
 *
 * `stores/{id}.isOpen = false` made the customer card read "Closed" and stopped
 * the store list from opening a menu, but the SERVER still answered
 * `POST /checkout/fees` with `serviceable: true` and a live COD offer, still
 * minted a fresh Razorpay order, and still created the cash order (and told the
 * kitchen about it). A customer who reached checkout by any other route â€” a
 * deep link, a restored cart, a retry â€” could pay a closed outlet.
 *
 * This module is the server-side answer to the same document the customer
 * storefront reads. It covers the three NEW ONLINE CUSTOMER order paths:
 *
 *   POST /checkout/fees        (fee + COD offer)
 *   createPaymentOrder         (gateway order minted)
 *   createCashOrder            (COD / pay-at-counter order created)
 *
 * A staff WALK-IN counter sale (`createWalkIn`) is deliberately NOT gated: it is
 * tendered at the counter, not an online customer order, and a branch keeps
 * billing walk-in customers while it winds the shopfront down.
 *
 * Absent or unreadable state is handled honestly:
 *   - no storefront document        â†’ STORE_NOT_LINKED for a new online
 *                                     order: a branch with no customer
 *                                     storefront is not orderable, and the
 *                                     gate never invents an open one,
 *   - `isOpen` not a boolean        â†’ not a close signal (allowed),
 *   - a READ FAILURE                â†’ 503, fail closed (a quote/mint that
 *                                     cannot prove the outlet is open must
 *                                     not proceed on a guess).
 */

export const STORE_CLOSED = "STORE_CLOSED";
export const STORE_CLOSED_MESSAGE =
  "This outlet is closed right now, so online orders can't be placed. Please try again during opening hours.";
export const STORE_STATUS_UNAVAILABLE = "STORE_STATUS_UNAVAILABLE";

export interface OutletStatusQuery {
  /** The customer-facing storefront id (`stores/{id}`). */
  storeId?: string | null;
  /** Fallback when the caller only names the branch. */
  branchId?: string | null;
  /** Petpooja outlet id â€” the second key the canonical resolver accepts. */
  restId?: string | null;
}

function storeClosedError(): Error & { code: string; statusCode: number } {
  const err = new Error(STORE_CLOSED_MESSAGE) as Error & {
    code: string;
    statusCode: number;
  };
  err.code = STORE_CLOSED;
  err.statusCode = 409;
  return err;
}

function unavailableError(cause: unknown): Error & { code: string; statusCode: number } {
  const err = new Error(
    "We couldn't check whether this outlet is open just now â€” please retry in a moment."
  ) as Error & { code: string; statusCode: number };
  err.code = STORE_STATUS_UNAVAILABLE;
  err.statusCode = 503;
  if (cause instanceof Error) err.stack = cause.stack;
  return err;
}

/**
 * A4/A3: the old per-document `readIsOpenFromDoc` helper was replaced by the
 * canonical resolver below (`resolveCanonicalStorefront`), which fails closed
 * on a missing link/ambiguity and accepts a Firestore `reader` for tx reads.
 * The A3 staff-close override is still enforced in BOTH remaining gate paths:
 * `assertOutletOpenForOnlineOrders` re-checks `staffCloseOverrideInForce` on
 * the branch (in-transaction via its reader), and `isStorefrontOpen` treats a
 * `storeStatusOverride` as closed. Dropping the helper loses no approved
 * behaviour and avoids a second, non-canonical read path.
 */
function storefrontMismatchError(): Error & { code: string; statusCode: number } {
  const err = new Error(
    "This outlet is not linked to the outlet you are ordering from — please refresh and try again."
  ) as Error & { code: string; statusCode: number };
  err.code = "STOREFRONT_BRANCH_MISMATCH";
  err.statusCode = 409;
  return err;
}

/** A4: an outlet with no verified storefront link must never admit an order. */
export function storefrontLinkError(): Error & { code: string; statusCode: number } {
  const err = new Error(
    "This outlet isn't taking orders yet â€” please choose a live outlet."
  ) as Error & { code: string; statusCode: number };
  err.code = "STORE_NOT_LINKED";
  err.statusCode = 409;
  return err;
}

/** A storefront document the gate and every order path agree on (A4). */
export interface CanonicalStorefront {
  storeId: string;
  collection: "stores" | "admin_stores";
  data: Record<string, any>;
  /** The branch the storefront is linked to, when it records one. */
  branchId: string | null;
}

/**
 * The ONE verified resolver for the customer-facing storefront (A4).
 *
 * An explicit `storeId` is read directly (`stores` then `admin_stores`, the
 * customer directory's precedence) and REJECTED when the caller's `branchId`
 * disagrees with the document's own `partnerBranchId`. When only a branch is
 * named we delegate to `storeStatus.resolveStorefrontForBranch`, the same
 * resolver the staff open/close toggle uses â€” so the gate, the cash order and
 * the online intent all read the same document and can never disagree about
 * which close signal stops ordering.
 */
export async function resolveCanonicalStorefront(
  query: OutletStatusQuery,
  restId?: string | null,
  reader?: {get: (reference: any) => Promise<any>}
): Promise<CanonicalStorefront | null> {
  const storeId = typeof query.storeId === "string" ? query.storeId.trim() : "";
  const branchId = typeof query.branchId === "string" ? query.branchId.trim() : "";

  if (storeId) {
    for (const collection of ["stores", "admin_stores"] as const) {
      const ref = db.collection(collection).doc(storeId);
      const snap = reader ? await reader.get(ref) : await ref.get();
      if (!snap?.exists) continue;
      const data = (snap.data() || {}) as Record<string, any>;
      // Private-first: an unlinked outlet has NO usable link even when the
      // public fallback still carries one from before the migration.
      const { branchId: privateLinked } = await resolveStoreOutletIds(storeId, data, reader);
      const linked = privateLinked ?? null;
      // A storefront that exists but carries NO verified branch link must not
      // admit an order: a missing link is not permission to order (A4).
      if (!linked) throw storefrontLinkError();
      if (branchId && linked && linked !== branchId) throw storefrontMismatchError();
      return { storeId, collection, data, branchId: linked };
    }
    throw storefrontLinkError();
  }
  if (branchId) {
    const { match, ambiguous } = await resolveStorefrontForBranch(branchId, restId ?? "", reader);
    if (ambiguous) throw storefrontMismatchError();
    if (!match) return null;
    return { storeId: match.storeId, collection: match.collection, data: match.data, branchId };
  }
  return null;
}

/**
 * Pure form of the gate for a storefront doc ALREADY read inside a caller's
 * transaction (cash create reads it for the branch link). Rejects a
 * storefront/branch mismatch and a closed outlet with the same typed codes the
 * async gate uses (A4).
 */
export function assertStorefrontOpenAndMatching(
  storefront: any,
  expectedStoreId: string | null,
  expectedBranchId: string | null,
  resolvedBranchId: string | null | undefined
): void {
  if (resolvedBranchId === undefined) {
    throw new Error(
      "assertStorefrontOpenAndMatching requires the private-first resolved branch link"
    );
  }
  if (!storefront || typeof storefront !== "object") return;
  // The link is NEVER taken from the public document here: a caller that skips
  // the private-first resolver gets a loud error, not a silent migration bug.
  const linked = typeof resolvedBranchId === "string" && resolvedBranchId ? resolvedBranchId : null;
  if (expectedStoreId && typeof storefront.id === "string" && storefront.id &&
      storefront.id !== expectedStoreId) {
    throw storefrontMismatchError();
  }
  if (expectedBranchId && !linked) throw storefrontLinkError();
  if (expectedBranchId && linked !== expectedBranchId) throw storefrontMismatchError();
  if (isStorefrontOpen(storefront) === false) throw storeClosedError();
}

/**
 * Resolves the customer-facing open state for an outlet — a READER, not a gate.
 *
 * `true` = open, `false` = closed, `null` = no storefront document on record.
 * Throws a typed 503 when a read fails, because "could not check" is not "open".
 *
 * NOT AN ORDERING GATE. `null` here means "nothing links this branch to a
 * customer outlet", which is exactly the branch-with-no-storefront shape the
 * fail-closed rule (A4) refuses — so a caller that read `null` as permission to
 * order would re-open the hole that rule closed. Every order path
 * (`checkoutFees`, `createPaymentOrder`, `createCashOrder`) gates through
 * `assertOutletOpenForOnlineOrders`, which throws STORE_NOT_LINKED for a missing
 * storefront/link and STORE_CLOSED for a closed outlet. This helper has no
 * caller in `src` that admits an order (only tests read it), so its `null`
 * semantics are kept deliberately unchanged for display/diagnostic reads.
 */
export async function readOutletOpenState(
  query: OutletStatusQuery
): Promise<boolean | null> {
  const storeId = typeof query.storeId === "string" ? query.storeId.trim() : "";
  const branchId = typeof query.branchId === "string" ? query.branchId.trim() : "";

  try {
    const resolved = await resolveCanonicalStorefront(query, query.restId);
    // No storefront document means no close signal has been recorded (the
    // documented default). A storefront that EXISTS without a verified branch
    // link is already refused by resolveCanonicalStorefront (A4).
    if (!resolved) return null;
    return isStorefrontOpen(resolved.data);
  } catch (err: any) {
    // A genuine mismatch/close/missing-link is a typed decision, not a read
    // failure â€” pass it through so callers answer 409, not a misleading 503.
    if (
      err?.code === STORE_CLOSED ||
      err?.code === "STOREFRONT_BRANCH_MISMATCH" ||
      err?.code === "STORE_NOT_LINKED"
    ) throw err;
    console.warn("[OutletStatus] storefront read failed, refusing online order:", err?.message || err);
    throw unavailableError(err);
  }
}

/**
 * Refuses a NEW ONLINE CUSTOMER order for a closed outlet, and for a branch
 * that has no customer storefront at all. Only a resolved, branch-linked
 * storefront that is open admits an order.
 */
export async function assertOutletOpenForOnlineOrders(
  query: OutletStatusQuery,
  reader?: {get: (reference:any)=>Promise<any>}
): Promise<CanonicalStorefront & {branchId:string}> {
  try {
    const store = await resolveCanonicalStorefront(query, query.restId, reader);
    // A4: no storefront document means nothing links this branch to a live
    // customer outlet. Fail closed — never synthesise an open storefront, or a
    // crafted request could order against any active branch that has none.
    if (!store) throw storefrontLinkError();
    if (!store.branchId) throw storefrontLinkError();
    const ref = db.collection("branches").doc(store.branchId);
    const branch = reader ? await reader.get(ref) : await ref.get();
    if (staffCloseOverrideInForce(store.data, branch.data()) || isStorefrontOpen(store.data) === false) throw storeClosedError();
    return {...store,branchId:store.branchId};
  } catch (err:any) {
    if (err?.statusCode === 409) throw err;
    throw unavailableError(err);
  }
}

/**
 * Same question, answered from documents the caller has ALREADY read inside its
 * own transaction (cash orders read `stores/{id}` for the branch link). Keeping
 * the predicate pure means the rule is identical without a second round trip.
 *
 * The storefront `hours` are evaluated in IST. A configured-but-unreadable
 * schedule is CLOSED (never "open because isOpen is true"); a store with no
 * hours keeps the explicit `isOpen` switch for legacy rows. `storeStatusOverride`
 * always wins.
 */
function parseClockMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = value.trim().toUpperCase().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/);
  if (!match) return null;
  let hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute > 59) return null;
  if (match[3] === "PM" && hour < 12) hour += 12;
  if (match[3] === "AM" && hour === 12) hour = 0;
  if (hour > 23) return null;
  return hour * 60 + minute;
}

function istMinutesOfDay(now: Date): number {
  // IST is a fixed UTC+05:30 with no DST.
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes();
}

export function isStorefrontOpen(storefront: any, now: Date = new Date()): boolean | null {
  if (!storefront || typeof storefront !== "object") return null;
  // A3: the close override wins even when the gate flag reads open — but only
  // a STAFF-sourced marker is a staff close. A legacy marker stamped by the
  // POS itself (`storeStatusSource: "petpooja"`, the same distinction
  // `staffCloseOverrideInForce` makes) must not hold the outlet closed after
  // a successful POS reopen set `isOpen: true`; the applied POS update also
  // clears the marker explicitly.
  if (
    storefront.storeStatusOverride === true &&
    storefront.storeStatusSource !== "petpooja"
  )
    return false;
  const flagged = typeof storefront.isOpen === "boolean" ? storefront.isOpen : null;
  if (flagged === false) return false;
  const hours = storefront.hours;
  if (!hours || typeof hours !== "object") {
    // Legacy rows with no schedule keep the explicit isOpen switch. Tightening
    // this to closed in code is a data-migration decision (the store-hours
    // backfill supplies the missing schedules); doing it here silently closed
    // 200+ existing fixtures and every legacy outlet at once.
    return flagged;
  }
  const open = parseClockMinutes(hours.open);
  const close = parseClockMinutes(hours.close);
  // Configured hours that cannot be read are not permission to trade.
  if (open === null || close === null) return false;
  const minutes = istMinutesOfDay(now);
  const overnight = close < open;
  return overnight
    ? minutes >= open || minutes < close
    : minutes >= open && minutes < close;
}

export function outletClosedError(): Error & { code: string; statusCode: number } {
  return storeClosedError();
}
