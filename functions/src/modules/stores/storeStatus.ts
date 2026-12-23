import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";
import { assertBranchAccess, type StaffCaller } from "../../core/middleware";
import { getAllDocs, getAllInTx } from "../../core/utils/firestoreBatchReads";
import { loadBranchSecrets } from "../branches/branchSecrets";
import {
  BRANCH_LINK_FIELD,
  REST_ID_FIELD,
  findStoreIdsByPrivateOutletId,
  mirrorStoreOutletIds,
  outletFieldState,
  resolveStoreOutletIds,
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
 * `admin_stores`-only is NOT "unlinked". Valid candidates are collected
 * across BOTH collections (the same store id in both is one mirror and is
 * deduped, `stores` winning); more than one DISTINCT store id claiming the
 * branch/rest — in either collection, or split across them — is ambiguous
 * and reported, never guessed: closing the wrong outlet is worse than a
 * failed call, and a duplicate split across collections would otherwise
 * leave the outlet orderable through one doc while staff/POS flip the other.
 */
interface ClaimSources {
  privateBranch: boolean;
  privateRest: boolean;
  publicBranch: boolean;
  publicRest: boolean;
}

/**
 * Fresh-public/clear validation for one candidate storefront — the equivalent
 * of `resolveStoreOutletIds` for a candidate whose linkage source is already
 * known (the private reverse index matched this branch/rest, or a public
 * equality query matched it):
 *
 *   - a public field carrying a VALUE is the freshest word: it must equal the
 *     expected branch/rest, and a divergent branch value kills the candidate
 *     entirely (the store now belongs to another branch — a surviving private
 *     copy must not flip the old branch's storefront);
 *   - an explicit public branch CLEAR ("" / null) kills the candidate
 *     ENTIRELY, exactly like a divergent branch value: the unlink is the
 *     freshest word, so a surviving private restId must not keep validating
 *     the old branch through the rest claim. A rest clear kills only the
 *     rest claim (the branch linkage is the tenant boundary);
 *   - an ABSENT public field (already-migrated doc) leaves the private claim
 *     standing.
 *
 * A divergent rest value kills only the rest claim, not a branch claim: the
 * branch linkage is the tenant boundary, while a rotated outlet code on the
 * same branch's storefront is still that branch's storefront.
 */
function candidateClaimsBranchOrRest(
  data: Record<string, any>,
  expectedBranch: string,
  expectedRest: string,
  sources: ClaimSources
): boolean {
  const record = (data && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  const pubBranch = outletFieldState(record, BRANCH_LINK_FIELD);
  const pubRest = outletFieldState(record, REST_ID_FIELD);
  if (
    pubBranch.kind === "value" &&
    expectedBranch &&
    pubBranch.value !== expectedBranch
  ) {
    return false;
  }
  // Explicit branch clear mirrors the divergent rule: the candidate is dead
  // even when a stale private restId (or a matching public restId) would
  // otherwise keep it validating through the rest claim.
  if (pubBranch.kind === "clear") return false;
  let branchClaim = false;
  if (pubBranch.kind === "value") {
    branchClaim = Boolean(expectedBranch && pubBranch.value === expectedBranch);
  } else if (pubBranch.kind === "absent") {
    branchClaim = sources.privateBranch || sources.publicBranch;
  }
  let restClaim = false;
  if (pubRest.kind === "value") {
    restClaim = Boolean(expectedRest && pubRest.value === expectedRest);
  } else if (pubRest.kind === "absent") {
    restClaim = sources.privateRest || sources.publicRest;
  }
  return branchClaim || restClaim;
}

/**
 * Re-validates a storefront resolved earlier against fresh linkage, for use
 * INSIDE a write transaction: resolves the outlet ids (private-first with the
 * fresh-public/clear rules of `resolveStoreOutletIds`) and requires the store
 * to still claim the expected branch or rest, with no fresh public branch
 * pointing at a different branch. A relink that landed between resolution and
 * the transaction commits therefore refuses instead of writing the wrong
 * storefront (or mirroring a wrong restId onto the expected branch).
 */
export async function storefrontStillLinkedToBranchOrRest(
  storeId: string,
  data: Record<string, any>,
  expectedBranchId: string,
  expectedRestId: string,
  reader?: { get: (reference: any) => Promise<any> }
): Promise<boolean> {
  const expectedBranch =
    typeof expectedBranchId === "string" ? expectedBranchId.trim() : "";
  const expectedRest =
    typeof expectedRestId === "string" ? expectedRestId.trim() : "";
  // An explicit public branch clear kills the candidate entirely, mirroring
  // `candidateClaimsBranchOrRest`: without this, `resolveStoreOutletIds`
  // clears the branch but a surviving (private or public) restId match would
  // still validate the store for the OLD branch.
  const record = (data && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  if (outletFieldState(record, BRANCH_LINK_FIELD).kind === "clear") return false;
  const resolved = await resolveStoreOutletIds(storeId, data, reader);
  if (
    expectedBranch &&
    resolved.branchId &&
    resolved.branchId !== expectedBranch
  ) {
    return false;
  }
  const branchMatches = Boolean(
    expectedBranch && resolved.branchId === expectedBranch
  );
  const restMatches = Boolean(
    expectedRest && resolved.restId === expectedRest
  );
  return branchMatches || restMatches;
}

export async function resolveStorefrontForBranch(
  branchId: string,
  restId: string,
  reader?: {
    get: (reference: any) => Promise<any>;
    getAll?: (...references: any[]) => Promise<any[]>;
  }
): Promise<{ match: StorefrontMatch | null; ambiguous: boolean }> {
  const expectedBranch = typeof branchId === "string" ? branchId.trim() : "";
  const expectedRest = typeof restId === "string" ? restId.trim() : "";
  // Private-first reverse lookup: the private docs key the SAME store ids, so a
  // hit there is resolved to the live storefront before the public query is
  // considered. A FAILED private query propagates (typed throw from
  // `findStoreIdsByPrivateOutletId`): swallowing it as "no private claims"
  // hid a second claimant and defeated the fail-closed ambiguity rule.
  // The two fields are tracked separately: which private field matched is what
  // lets a candidate be validated against its fresh public doc below.
  const privateBranchIds = [
    ...new Set(
      await findStoreIdsByPrivateOutletId("branchId", expectedBranch, reader)
    ),
  ];
  const privateRestIds = [
    ...new Set(
      await findStoreIdsByPrivateOutletId("restId", expectedRest, reader)
    ),
  ];
  const privateBranchSet = new Set(privateBranchIds);
  const privateRestSet = new Set(privateRestIds);
  const privateIds = [
    ...new Set([...privateBranchIds, ...privateRestIds]),
  ];

  // Valid candidates across BOTH collections, deduped by store id (the same
  // id in `stores` and `admin_stores` is one outlet's mirror pair, not two
  // claimants; `stores` is read first so its copy wins the dedupe).
  const validByStoreId = new Map<string, StorefrontMatch>();
  // Store ids SEEN in an earlier collection (valid or not). `stores` is the
  // customer directory's precedence: when its copy of an id exists but does
  // not validly claim this branch (e.g. an explicit branch clear), the
  // `admin_stores` mirror of the SAME id must not resurrect the claim —
  // flipping the mirror while customers read the `stores` doc is exactly
  // the split-brain this cross-collection check exists to refuse.
  const seenInEarlierCollections = new Set<string>();

  for (const collection of ["stores", "admin_stores"] as const) {
    const col = db.collection(collection) as any;
    if (!col || typeof col.where !== "function") continue;

    const seen = new Map<string, StorefrontMatch>();
    const sourcesById = new Map<string, ClaimSources>();
    const sourcesFor = (storeId: string): ClaimSources => {
      let sources = sourcesById.get(storeId);
      if (!sources) {
        sources = {
          privateBranch: false,
          privateRest: false,
          publicBranch: false,
          publicRest: false,
        };
        sourcesById.set(storeId, sources);
      }
      return sources;
    };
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
          const sources = sourcesFor(storeId);
          sources.privateBranch = privateBranchSet.has(storeId);
          sources.privateRest = privateRestSet.has(storeId);
        }
      });
    }
    // ALWAYS run the public queries and UNION them with the private hits: a
    // private hit must never hide a second public claimant (that second
    // claimant is exactly the ambiguity the caller refuses on), and a stale
    // private copy must never be the only evidence considered.
    for (const [field, value, kind] of [
      ["partnerBranchId", expectedBranch, "publicBranch"],
      ["petpoojaRestId", expectedRest, "publicRest"],
    ] as Array<[string, string, "publicBranch" | "publicRest"]>) {
      if (!value) continue;
      try {
        const query = col.where(field, "==", value).limit(5);
        const snap = reader ? await reader.get(query) : await query.get();
        for (const doc of snap?.docs || []) {
          if (!doc?.id) continue;
          const storeId = String(doc.id);
          if (!seen.has(storeId)) {
            seen.set(storeId, {
              storeId,
              collection,
              data: doc.data() || {},
            });
          }
          sourcesFor(storeId)[kind] = true;
        }
      } catch (err: any) {
        console.warn(
          `[Store Status] storefront lookup in ${collection} by ${field} failed:`,
          err?.message || err
        );
        throw err;
      }
    }
    const valid = [...seen.values()].filter((candidate) =>
      candidateClaimsBranchOrRest(
        candidate.data,
        expectedBranch,
        expectedRest,
        sourcesFor(candidate.storeId)
      )
    );
    for (const candidate of valid) {
      if (seenInEarlierCollections.has(candidate.storeId)) continue;
      if (!validByStoreId.has(candidate.storeId)) {
        validByStoreId.set(candidate.storeId, candidate);
      }
    }
    for (const storeId of seen.keys()) seenInEarlierCollections.add(storeId);
    // Do NOT return on the first collection with a valid candidate: a
    // second DISTINCT claimant in the other collection is exactly the
    // cross-collection ambiguity the caller must refuse on.
  }
  if (validByStoreId.size > 1) return { match: null, ambiguous: true };
  if (validByStoreId.size === 1) {
    return { match: [...validByStoreId.values()][0], ambiguous: false };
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
  // SEC-11: the outlet binding is brand-only (`branch_secrets`). The ONLY
  // legacy read is inside `loadBranchSecrets` itself (non-strict mode,
  // alerted); in strict mode a `branches.petpoojaStoreId`-only outlet does
  // not resolve through that field here.
  const restId = await loadBranchSecrets(branchId)
    .then((s) => s.petpoojaStoreId)
    .catch(() => "");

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
      // Re-validate the linkage against the FRESH documents before any write:
      // a relink that landed between resolution and this transaction (the
      // storefront moved to another branch/rest, or its link was cleared)
      // must refuse here rather than stamp this branch's status — or mirror
      // this branch's ids — onto a storefront that no longer belongs to it.
      const stillLinked = await storefrontStillLinkedToBranchOrRest(
        storefront.storeId,
        freshStorefront,
        branchId,
        restId,
        tx
      );
      if (!stillLinked) {
        throw new Error(
          "This outlet is no longer linked to this branch — nothing was saved. The storefront link changed; refresh and try again."
        );
      }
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

  // The customer-facing ordering gate is a config mutation like every audited
  // sibling (claims/roles, suspension, bank details, settlements), but this path
  // recorded no actor identity anywhere except mutable fields on the store doc.
  // Best-effort: an audit failure never fails the (already committed) gate change.
  try {
    const { writeAuditLog } = await import("../audit/auditLog");
    await writeAuditLog({
      actorUid: (caller as any)?.uid ?? null,
      actorEmail: (caller as any)?.email ?? null,
      action: "store_status_changed",
      targetType: "store",
      targetId: storefront.storeId,
      metadata: {
        branchId,
        status,
        isOpen: desiredOpen,
        storeStatusOverride: override,
        reason: boundedReason,
        source: override ? "staff_close" : "staff_open",
      },
    });
  } catch (err: any) {
    console.warn("[Stores] status audit write failed (non-blocking):", err?.message || err);
  }

  return {
    success: true,
    branchId,
    status,
    storeId: storefront.storeId,
    storeStatusOverride: override,
  };
}
