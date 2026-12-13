import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { assertBranchAccess, type StaffCaller } from "../../core/middleware";
import { getAllDocs, getAllInTx } from "../../core/utils/firestoreBatchReads";
import { loadBranchSecrets } from "../branches/branchSecrets";
import {
  findStoreIdsByPrivateOutletId,
  mirrorStoreOutletIds,
} from "./privateOutletIds";

/**
 * Staff open/close for an outlet — owner rule C (fix wave 2026-11-20).
 *
 * TWO documents matter and only one of them stops ordering:
 *
 *   `branches/{id}.acceptingOrdersStatus` — what operators read. Not a gate;
 *   no ordering path consults it.
 *
 *   `stores/{id}.isOpen` (or `admin_stores/{id}.isOpen` where the customer
 *   directory falls back to that collection) — the gate
 *   `storesService.mapStoreDoc` surfaces and `PaymentRepository` refuses to
 *   open the gateway for.
 *
 * Firestore rules deny branch roles that gate: `stores/{id}` is brand-owner
 * only, and the `admin_stores` branch arm allows eight metadata keys (`isOpen`
 * is not among them). A client-side save can therefore only move the branch
 * flag — which is exactly the reported bug where staff "closed" the outlet and
 * customers kept ordering. This route is the only honest path.
 *
 * PRECEDENCE (rule C): a staff close stamps `storeStatusOverride: true`, and a
 * Petpooja "open" is refused while it is set. Only a staff reopen clears it;
 * from then on the POS owns open/closed again (rule A).
 */

export interface StorefrontMatch {
  storeId: string;
  /** Which collection the doc lives in: that is the doc the customers read. */
  collection: "stores" | "admin_stores";
  data: Record<string, any>;
}

/**
 * Finds the storefront document(s) for an outlet.
 *
 * `stores/*` is authoritative; the customer directory falls back to
 * `admin_stores/*` when `stores` is empty, so an outlet whose entry is
 * `admin_stores`-only is NOT "unlinked". `stores` wins when both exist.
 *
 * Ambiguity (two docs in the SAME collection claiming the branch) is reported,
 * never guessed: closing the wrong outlet is worse than a failed call.
 */
export async function resolveStorefrontForBranch(
  branchId: string,
  restId: string,
  reader?: {
    get: (reference: any) => Promise<any>;
    getAll?: (...references: any[]) => Promise<any[]>;
  }
): Promise<{ match: StorefrontMatch | null; ambiguous: boolean }> {
  // Private-first reverse lookup: the private docs key the SAME store ids, so a
  // hit there is resolved to the live storefront before the public query is
  // considered. A failed/absent private query degrades to today's public query.
  const privateIds = [
    ...new Set([
      ...(await findStoreIdsByPrivateOutletId("branchId", branchId, reader)),
      ...(await findStoreIdsByPrivateOutletId("restId", restId, reader)),
    ]),
  ];

  for (const collection of ["stores", "admin_stores"] as const) {
    const col = db.collection(collection) as any;
    if (!col || typeof col.where !== "function") continue;

    const seen = new Map<string, StorefrontMatch>();
    if (privateIds.length > 0 && typeof col.doc === "function") {
      // One batched read for every private-linked id, not a sequential
      // ref.get() per id (N+1). Transaction readers must keep reading via
      // the transaction, so they batch through its own getAll when present.
      const refs = privateIds.map((storeId) => col.doc(storeId));
      const snaps = reader
        ? await getAllInTx(reader, refs)
        : await getAllDocs(db as any, refs);
      snaps.forEach((snap, index) => {
        if (snap?.exists) {
          const storeId = privateIds[index];
          seen.set(storeId, { storeId, collection, data: snap.data() || {} });
        }
      });
    }
    if (seen.size === 0) {
      for (const [field, value] of [
        ["partnerBranchId", branchId],
        ["petpoojaRestId", restId],
      ] as Array<[string, string]>) {
        if (!value) continue;
        try {
          const query = col.where(field, "==", value).limit(5);
          const snap = reader ? await reader.get(query) : await query.get();
          for (const doc of snap?.docs || []) {
            if (!doc?.id) continue;
            seen.set(String(doc.id), {
              storeId: String(doc.id),
              collection,
              data: doc.data() || {},
            });
          }
        } catch (err: any) {
          console.warn(
            `[Store Status] storefront lookup in ${collection} by ${field} failed:`,
            err?.message || err
          );
          throw err;
        }
      }
    }
    if (seen.size > 1) return { match: null, ambiguous: true };
    if (seen.size === 1) return { match: [...seen.values()][0], ambiguous: false };
  }
  return { match: null, ambiguous: false };
}

/**
 * Is a staff close still in force? `storeStatusOverride` is stamped by
 * `setStaffStoreStatus` on both the storefront and the branch, and cleared
 * only by a staff reopen.
 *
 * A marker whose `storeStatusSource` is `"petpooja"` is POS-owned, not a
 * staff close (the same distinction `resolveStoreWrite` makes): counting it
 * here made the Petpooja handler refuse its own reopen forever, because a
 * POS close that stamped the marker could never be undone by a POS "open".
 * A missing source stays staff (fail closed for legacy staff stamps); the
 * POS close itself still shut the gate via `isOpen: false`, which the order
 * paths check independently.
 */
function isStaffCloseMarker(doc: any): boolean {
  return (
    !!doc &&
    typeof doc === "object" &&
    doc.storeStatusOverride === true &&
    doc.storeStatusSource !== "petpooja"
  );
}

export function staffCloseOverrideInForce(
  storefront: any,
  branch: any
): boolean {
  return isStaffCloseMarker(storefront) || isStaffCloseMarker(branch);
}

export interface SetStaffStoreStatusInput {
  branchId: string;
  status: "open" | "closed";
  reason?: string;
  caller: StaffCaller | undefined;
}

export interface SetStaffStoreStatusResult {
  success: true;
  branchId: string;
  status: "open" | "closed";
  storeId: string;
  storeStatusOverride: boolean;
}

/**
 * Writes the customer gate + override for a staff open/close.
 *
 * Resolves the storefront BEFORE any write, so an unlinked or ambiguous outlet
 * fails cleanly instead of half-applying the branch flag. Throws on refusal —
 * the route maps the message to 401/403/409 — because a silent success here is
 * the very bug this fixes.
 */
export async function setStaffStoreStatus(
  input: SetStaffStoreStatusInput
): Promise<SetStaffStoreStatusResult> {
  const { branchId, status, reason, caller } = input;

  // Only roles allowed to manage that branch may flip it. Brand admins pass
  // by design (the console legitimately manages every outlet).
  assertBranchAccess(caller, branchId);

  const branchRef = db.collection("branches").doc(branchId);
  const branchSnap = await branchRef.get();
  const branchData = branchSnap?.exists ? branchSnap.data() || {} : {};
  // SEC-11: the outlet binding is brand-only (`branch_secrets`); the branch
  // document is only the legacy fallback until the migration is applied.
  const linkedStoreId = await loadBranchSecrets(branchId)
    .then((s) => s.petpoojaStoreId)
    .catch(() => "");
  const restId =
    linkedStoreId ||
    (typeof branchData.petpoojaStoreId === "string" ? branchData.petpoojaStoreId : "");

  const resolved = await resolveStorefrontForBranch(branchId, restId);
  if (resolved.ambiguous) {
    throw new Error(
      "This outlet resolves to more than one storefront — nothing was saved. Ask a brand admin to fix the store links."
    );
  }
  if (!resolved.match) {
    throw new Error(
      "This outlet is not linked to a storefront — nothing was saved. Customers are served from the store directory, so there is no gate to open or close."
    );
  }

  const storefront = resolved.match;
  const desiredOpen = status === "open";
  // A staff reopen is the ONLY thing that releases the POS again (rule C).
  const override = !desiredOpen;
  const boundedReason =
    typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 500) : null;

  const storeRef = db.collection(storefront.collection).doc(storefront.storeId);
  // A3: the customer gate and the staff override must land in ONE transaction.
  // The storefront/branch are re-read inside it, so a POS "open" that resolved
  // before this call and commits during it forces a retry; the fresh snapshot
  // then carries our override and the late open can never leave `isOpen: true`
  // alongside an active staff close.
  if (db && typeof (db as any).runTransaction === "function") {
    await (db as any).runTransaction(async (tx: any) => {
      const freshBranchSnap = await tx.get(branchRef);
      // A branch deleted since resolution must fail closed like a deleted
      // storefront: the merge `tx.set` below would otherwise resurrect it as
      // a partial document carrying only the status patch.
      if (!freshBranchSnap?.exists) {
        throw new Error(
          "This outlet's branch no longer exists — nothing was saved."
        );
      }
      const freshBranch = freshBranchSnap.data() || {};
      // Re-read the storefront INSIDE the transaction, before any write:
      // tx.set(merge) on a doc deleted since resolution would resurrect it,
      // and mirroring the pre-transaction snapshot would stamp stale ids.
      const freshStorefrontSnap = await tx.get(storeRef);
      if (!freshStorefrontSnap?.exists) {
        throw new Error(
          "This outlet is not linked to a storefront — nothing was saved. The storefront no longer exists."
        );
      }
      const freshStorefront = freshStorefrontSnap.data() || {};
      // A3/r2: read the Partner directory mirror INSIDE the transaction too. A
      // delayed mirror write from an older operation can then never clobber a
      // newer close: Firestore retries on a concurrent modification, and the
      // fresh snapshot decides whether a mirror write is still warranted.
      const adminRef = db.collection("admin_stores").doc(storefront.storeId);
      const adminSnap = storefront.collection === "admin_stores" ? null : await tx.get(adminRef);
      // Private copies land in the SAME transaction as the public status write,
      // mirrored from the FRESH storefront snapshot read above.
      await mirrorStoreOutletIds(storefront.storeId, freshStorefront, {
        branchId,
        reader: tx,
        writer: tx,
      });
      tx.set(
        storeRef,
        {
          isOpen: desiredOpen,
          storeStatusSource: "manual",
          storeStatusOverride: override,
          storeStatusReason: boundedReason,
          storeStatusUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
      // The flag operators read on the outlet screens — kept in step so a stale
      // "open" there can never be what a human trusts over the real gate.
      // A close must NEVER write active:true (that would activate a closed
      // outlet whose field was absent): only a reopen may set it. On a close,
      // preserve an explicit false and omit the field otherwise, so merge
      // keeps absent (or an existing true) untouched.
      const branchPatch: Record<string, unknown> = {
        acceptingOrdersStatus: status,
        storeStatusSource: "manual",
        storeStatusOverride: override,
        storeStatusReason: boundedReason,
        storeStatusUpdatedAt: FieldValue.serverTimestamp(),
      };
      if (desiredOpen) branchPatch.active = true;
      else if (freshBranch.active === false) branchPatch.active = false;
      tx.set(branchRef, branchPatch, { merge: true });
      if (adminSnap?.exists) {
        const adminCurrent = adminSnap.data() || {};
        if (adminCurrent.isOpen !== desiredOpen || adminCurrent.storeStatusOverride !== override) {
          tx.set(
            adminRef,
            {
              isOpen: desiredOpen,
              storeStatusSource: "manual",
              storeStatusOverride: override,
              storeStatusUpdatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
      }
    });
  } else {
    // Fail closed: a client-side half-write is the reported bug. Without an
    // atomic primitive the only honest answer is to refuse the change.
    throw new Error("Store status could not be updated atomically — nothing was saved.");
  }

  return {
    success: true,
    branchId,
    status,
    storeId: storefront.storeId,
    storeStatusOverride: override,
  };
}
