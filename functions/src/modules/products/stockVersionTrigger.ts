import { onDocumentWritten } from "firebase-functions/v2/firestore";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";

const REGION = "asia-south1";

/**
 * Reader-visible availability flags on `products/*`. A staff 86 in the Partner
 * app flips this triplet directly; the server POS paths flip `inStock` (and
 * the sold-out timer flips all three) — so all three names must fence.
 */
export const PRODUCT_STOCK_FIELDS = ["inStock", "isAvailable", "available"] as const;

/**
 * The triplet patch every stock writer must merge together. The Partner app
 * ANDs the three flags (`inStock === true && isAvailable !== false &&
 * available !== false`), so a writer that flips only `inStock` can never undo
 * a staff 86 recorded as `isAvailable:false`/`available:false` — and vice versa.
 */
export function stockTripletPatch(inStock: boolean): {
  inStock: boolean;
  isAvailable: boolean;
  available: boolean;
} {
  return { inStock, isAvailable: inStock, available: inStock };
}

/** True only when ALL THREE flags already hold the requested value. */
export function stockTripletMatches(
  doc: Record<string, any> | null | undefined,
  inStock: boolean,
): boolean {
  if (!doc || typeof doc !== "object") return false;
  return PRODUCT_STOCK_FIELDS.every((field) => doc[field] === inStock);
}

/**
 * Effective availability of a product doc under the AND rule, tolerating
 * legacy docs that carry only some of the triplet. `undefined` when no flag
 * is a boolean (nothing asserted — callers keep their fresh-doc default).
 */
export function effectiveStockValue(
  doc: Record<string, any> | null | undefined,
): boolean | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const values = PRODUCT_STOCK_FIELDS.map((field) => doc[field]);
  if (!values.some((value) => typeof value === "boolean")) return undefined;
  return values.every((value) => value !== false);
}

function asObject(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" ? (value as Record<string, any>) : null;
}

/** Normalised fence version: absent/garbage reads as 0, as every other reader does. */
export function stockVersionOf(doc: Record<string, any> | null | undefined): number {
  const version = Number(asObject(doc)?.stockVersion || 0);
  return Number.isFinite(version) ? version : 0;
}

/** True when any availability flag differs between the two snapshots. */
export function hasStockFieldChanged(
  before: Record<string, any> | null | undefined,
  after: Record<string, any> | null | undefined
): boolean {
  const prev = asObject(before);
  const next = asObject(after);
  if (!prev || !next) return false;
  return PRODUCT_STOCK_FIELDS.some((field) => prev[field] !== next[field]);
}

/**
 * Pure decision: must this write bump `stockVersion`?
 *
 * The menu-sync fence (`menuSyncWebhook`) re-reads the CURRENT `stockVersion`
 * before merging a snapshot it may have taken earlier; a matching version is
 * its licence to write a stale `inStock` back. Server writers honour the
 * fence by bumping `stockVersion` in the same write as the toggle. A direct
 * client staff 86 does not — and when its POS push then fails, nothing else
 * bumps it either, so a concurrent menu merge can re-list the item. That
 * unfenced toggle is exactly this predicate: stock changed, version did not.
 *
 * Self-recursion is excluded twice over: this trigger's own write touches
 * only `stockVersion`/`updatedAt` (no stock field moves), and it DOES change
 * the version — either condition alone makes the re-fired invocation a no-op.
 * Creates (no before) have no earlier snapshot to fence against; deletes
 * (no after) have no document left to bump.
 */
export function needsStockVersionBump(
  before: Record<string, any> | null | undefined,
  after: Record<string, any> | null | undefined
): boolean {
  if (!asObject(before) || !asObject(after)) return false;
  if (stockVersionOf(before) !== stockVersionOf(after)) return false;
  return hasStockFieldChanged(before, after);
}

/** The fence patch for a document currently at `currentVersion`. */
export function stockVersionBumpPatch(currentVersion: number): Record<string, any> {
  return {
    stockVersion: currentVersion + 1,
    updatedAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Trigger: fence any direct client stock toggle that arrived without a
 * `stockVersion` bump, so a menu sync that snapshotted the pre-toggle state
 * can never write its stale availability back over the staff 86.
 *
 * The bump runs in a transaction that re-reads the document: the version is
 * re-checked against the snapshot this invocation fences, so a second
 * invocation (or a server writer that bumped meanwhile) never double-bumps,
 * and a toggle that landed after this event is fenced by the same single
 * increment, since the version moves past every snapshot taken before it.
 * `tx.update` (not a merge-set) so a racing delete cannot be resurrected as
 * a stockVersion-only ghost.
 */
export const onProductStockVersionBump = onDocumentWritten(
  {
    region: REGION,
    document: "products/{productId}",
    timeoutSeconds: 60,
    // The handler rethrows on a failed bump BECAUSE the bump is the stock fence.
    // v2 event triggers default to no retry, so without this a transient failure
    // silently left the 86 unfenced.
    retry: true,
  },
  async (event) => {
    const productId = String(event.params?.productId || "");
    const change = event.data;
    if (!change || !productId) return;

    // `exists` is the SDK's own discriminator; a snapshot that simply omits it
    // (unit doubles, older emulator shapes) is treated as present, because the
    // data getter is the authority on what was written.
    const before =
      change.before && change.before.exists !== false ? change.before.data() || {} : null;
    const after =
      change.after && change.after.exists !== false ? change.after.data() || {} : null;

    if (!needsStockVersionBump(before, after)) return;

    const ref =
      (change.after as any)?.ref || db.collection("products").doc(productId);
    const fencedVersion = stockVersionOf(after);

    try {
      if (typeof db.runTransaction === "function") {
        await db.runTransaction(async (tx: any) => {
          const snap = await tx.get(ref);
          if (!snap?.exists) return;
          const current = snap.data() || {};
          // Already fenced since this event's snapshot (a server writer or a
          // sibling invocation bumped it): bumping again would only churn.
          if (stockVersionOf(current) !== fencedVersion) return;
          tx.update(ref, stockVersionBumpPatch(stockVersionOf(current)));
        });
      } else {
        // Datastore shim without transactions: an atomic increment merge is
        // the same fence — the version still moves past every snapshot.
        await ref.set(
          {
            stockVersion: FieldValue.increment(1),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }
    } catch (err: any) {
      // Nothing else will fence this toggle, so surface the failure loudly
      // and let the platform retry the event instead of swallowing it.
      console.error(
        `[StockVersion] failed to bump stockVersion for ${productId}:`,
        err?.message || err
      );
      throw err;
    }
  }
);
