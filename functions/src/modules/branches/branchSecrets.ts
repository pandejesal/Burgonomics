import { FieldValue } from "firebase-admin/firestore";
import { db } from "../../core/firebase";

/**
 * SEC-11 (A3 finding 1): the branch document used to carry its POS/payment
 * identifiers directly.
 *
 * `firestore.rules` admits `branches/*` reads to EVERY operator role
 * (`isStaff()`), because the Partner app renders the outlet directory, the
 * dispatch quote pickup pin and the settlement branch list from it. Firestore
 * rules cannot mask individual fields, so any secret left on `branches` is
 * readable by any active `branch_staff` in any outlet. The payment/POS
 * identifiers therefore move to `branch_secrets/{branchId}`, which is
 * brand-only (rules: `allow read, write: if isBrandOwner()`).
 *
 * What counts as a secret (and is therefore NEVER valid on `branches`):
 *   - `petpooja`            the vendor credential map (appKey/appSecret/accessToken/restId)
 *   - `petpoojaStoreId`     the outlet binding a KOT/cancel is addressed to
 *   - `petpoojaRestId`      the legacy Petpooja restaurant code on a branch
 *                           (distinct from the load-bearing `stores/*` field)
 *   - `restIDs`             the legacy outlet id list
 *   - `razorpayAccountId`   RETIRED: the per-order Route-transfer rail was
 *                           removed (`src/` has no transfer writer), so this
 *                           is dropped rather than moved. The key is still
 *                           stripped so a legacy write cannot re-plant it.
 *   - bank detail keys      franchise payout identity (beneficiaryName,
 *                           accountNumber, ifsc, fundAccountId and their
 *                           server stamps). Stored ONLY here, written by the
 *                           brand-only /branches/bankDetails endpoint. Payouts
 *                           are NOT implemented in this lane.
 *
 * Nothing in this module is dev-only: every branch read on the KOT, cancel,
 * menu-sync, stock and store-status paths goes through it, so a missing secret
 * doc is a configuration refusal (callers already fail closed on a missing
 * `petpoojaStoreId`), never a silent wrong-outlet send.
 */

export const BRANCH_SECRETS = "branch_secrets";

/** Keys that must never be present on a `branches/*` document. */
export const BRANCH_SECRET_FIELDS = [
  "petpooja",
  "petpoojaStoreId",
  "petpoojaRestId",
  "restIDs",
  "razorpayAccountId",
  // Franchise bank details: brand-only, server-written. A client patch must
  // never put an account number on the staff-readable branch directory.
  "beneficiaryName",
  "accountNumber",
  "ifsc",
  "fundAccountId",
  "bankUpdatedAt",
  "bankUpdatedByUid",
] as const;

/**
 * Keys MOVED into `branch_secrets` (the union with the dropped
 * `razorpayAccountId` above is what the mirror trigger strips).
 */
export const BRANCH_SECRET_FIELDS_MOVED = [
  "petpooja",
  "petpoojaStoreId",
  "petpoojaRestId",
  "restIDs",
] as const;

export interface BranchSecrets {
  petpoojaStoreId: string;
  /** The branch's rest code, when present; stores/products use their own. */
  petpoojaRestId: string | null;
  /** The vendor credential map, exactly as stored (never logged). */
  petpooja: Record<string, unknown> | null;
  restIDs: unknown[] | null;
  /** Where the answer came from, for logs and migration evidence. */
  source: "branch_secrets" | "branches_legacy" | "none";
}

const EMPTY: BranchSecrets = {
  petpoojaStoreId: "",
  petpoojaRestId: null,
  petpooja: null,
  restIDs: null,
  source: "none",
};

/**
 * A legacy hit is a live disclosure: `branches` stays readable to every
 * `isStaff()` role, so every KOT/menu/stock read would otherwise stay silent
 * about the keys an untouched document still carries. Markers are throttled in
 * process (one per marker and branch per 10 minutes) because those paths run on
 * every order. No marker ever includes a credential value or a raw error
 * message — error text can quote the document that caused it.
 */
const ALERT_WINDOW_MS = 10 * 60 * 1000;
const LAST_ALERT_AT = new Map<string, number>();

function shouldAlert(key: string): boolean {
  const now = Date.now();
  const last = LAST_ALERT_AT.get(key);
  if (last !== undefined && now - last < ALERT_WINDOW_MS) return false;
  LAST_ALERT_AT.set(key, now);
  return true;
}

/** `BRANCH_SECRETS_STRICT=true|1` suppresses the legacy read entirely. */
export function isBranchSecretsStrict(): boolean {
  const raw = String(process.env.BRANCH_SECRETS_STRICT || "").trim().toLowerCase();
  return raw === "true" || raw === "1";
}

/** Only the Firestore error CODE is safe to log; messages can echo the doc. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "UNKNOWN";
}

function alertLegacy(branchId: string, blocked: boolean): void {
  if (!shouldAlert(`${blocked ? "blocked" : "source"}:${branchId}`)) return;
  const tag = blocked ? "LEGACY_SOURCE_BLOCKED" : "LEGACY_SOURCE";
  const remediation = blocked
    ? "legacy read suppressed by BRANCH_SECRETS_STRICT; backfill branch_secrets and remove the keys from branches"
    : "credentials on a staff-readable branches document; run npm run backfill:branch-secrets on staging, confirm zero planned, then set BRANCH_SECRETS_STRICT=true in production";
  // JSON.stringify keeps a doctored branchId from injecting extra log lines.
  console.error(`[BranchSecrets] ${tag} branchId=${JSON.stringify(branchId)} — ${remediation}`);
}

function alertReadFailed(marker: string, key: string, payload: Record<string, unknown>): void {
  if (!shouldAlert(`${marker}:${key}`)) return;
  console.error(`[BranchSecrets] ${marker} ${JSON.stringify(payload)}`);
}

function normalise(data: any): BranchSecrets {
  if (!data || typeof data !== "object") return { ...EMPTY };
  const storeId =
    typeof data.petpoojaStoreId === "string" ? data.petpoojaStoreId.trim() : "";
  return {
    petpoojaStoreId: storeId,
    petpoojaRestId:
      typeof data.petpoojaRestId === "string" && data.petpoojaRestId
        ? data.petpoojaRestId
        : null,
    petpooja:
      data.petpooja && typeof data.petpooja === "object" ? (data.petpooja as any) : null,
    restIDs: Array.isArray(data.restIDs) ? (data.restIDs as unknown[]) : null,
    source: "none",
  };
}

function hasAnySecret(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  return BRANCH_SECRET_FIELDS.some((key) => key in data);
}

/**
 * Reads a branch's POS/payment identifiers.
 *
 * Order: `branch_secrets/{branchId}` first (the canonical home), then the
 * legacy copy still on `branches/{branchId}` for documents the migration has
 * not reached yet. A legacy hit is ALWAYS reported (throttled, never with
 * values) — that read is the only signal an untouched document is still
 * exposed. `BRANCH_SECRETS_STRICT=true|1` suppresses the legacy read entirely:
 * a missing, empty or failed canonical read stays `source: "none"`.
 */
export async function loadBranchSecrets(branchId: string): Promise<BranchSecrets> {
  if (!branchId || typeof branchId !== "string") return { ...EMPTY };
  const strict = isBranchSecretsStrict();

  try {
    const snap = await db.collection(BRANCH_SECRETS).doc(branchId).get();
    if (snap?.exists) {
      const parsed = normalise(snap.data());
      if (parsed.petpoojaStoreId) return { ...parsed, source: "branch_secrets" };
      // Present but empty: still the canonical doc; fall through to legacy so a
      // half-written mirror cannot unlink a live outlet (strict mode excepted).
    }
  } catch (err: unknown) {
    alertReadFailed("canonical-read-failed", branchId, { branchId, code: errorCode(err) });
  }

  if (strict) {
    // Canonical only: no legacy read, and an empty canonical doc is NOT a hit.
    alertLegacy(branchId, true);
    return { ...EMPTY };
  }

  try {
    const snap = await db.collection("branches").doc(branchId).get();
    const data = snap?.exists ? snap.data() : null;
    if (!hasAnySecret(data)) return { ...EMPTY };
    alertLegacy(branchId, false);
    const parsed = normalise(data);
    return parsed.petpoojaStoreId ? { ...parsed, source: "branches_legacy" } : { ...EMPTY };
  } catch (err: unknown) {
    alertReadFailed("legacy-read-failed", branchId, { branchId, code: errorCode(err) });
    return { ...EMPTY };
  }
}

/** Just the outlet binding every KOT/cancel/menu path needs. */
export async function loadPetpoojaStoreId(branchId: string): Promise<string> {
  return (await loadBranchSecrets(branchId)).petpoojaStoreId;
}

/**
 * Distinct branch ids carrying `wanted` in one collection, ordered by
 * `branchId` and capped at 2. Callers only need none / exactly one /
 * ambiguous, and the cap makes ambiguity detectable without a collection
 * scan. Ordering plus the ambiguity refusal replaces the old arbitrary
 * `limit(1)` pick, whose winner depended on Firestore's return order.
 *
 * `orderBy("branchId")` silently excludes documents that lack the field
 * (legacy `branches` docs, hand-created secret docs) and needs a composite
 * index in production, so an empty or failed ordered read falls back to the
 * unordered query. The outcome stays deterministic either way: one distinct
 * id resolves, more than one refuses, zero resolves to nothing.
 */
async function branchIdsByPetpoojaStoreId(
  collection: string,
  wanted: string
): Promise<string[]> {
  const col = db.collection(collection) as any;
  if (typeof col?.where !== "function") return [];

  // The vendor gives us BOTH a numeric restaurant id (135148) and an
  // alphanumeric rest code (dzk8i3gy), and a callback may carry either as
  // `restID`. Match both fields so the same outlet resolves regardless of
  // which form the vendor sends; the uniqueness guard below must see both.
  const runField = async (field: "petpoojaStoreId" | "petpoojaRestId"): Promise<string[]> => {
    const run = async (ordered: boolean): Promise<string[]> => {
      // The two field queries are spelled out literally, one per field: the
      // deploy preflight (scripts/verify-firestore-indexes.mjs) reads literal
      // `.where(...).orderBy(...)` pairs, and a variable field hides both
      // shapes from it. Behaviour is identical to the former loop.
      let query: any =
        field === "petpoojaStoreId"
          ? col.where("petpoojaStoreId", "==", wanted)
          : col.where("petpoojaRestId", "==", wanted);
      if (ordered && typeof query?.orderBy === "function") query = query.orderBy("branchId");
      if (typeof query?.limit === "function") query = query.limit(2);
      const snap = await query.get();
      const found = new Set<string>();
      for (const doc of snap?.docs || []) {
        let data: any = null;
        try {
          data = typeof doc?.data === "function" ? doc.data() : null;
        } catch {
          data = null;
        }
        // Trust the where clause, but re-check when the doc carries the field:
        // a snapshot double that ignores the filter must not invent a match.
        if (data && typeof data[field] === "string" && data[field].trim() !== wanted) {
          continue;
        }
        const id =
          typeof doc?.id === "string" && doc.id
            ? doc.id
            : typeof data?.branchId === "string"
              ? data.branchId
              : "";
        if (id) found.add(id);
      }
      return [...found].sort((a, b) => a.localeCompare(b));
    };
    let orderedIds: string[];
    try {
      orderedIds = await run(true);
    } catch {
      return run(false);
    }
    if (orderedIds.length > 0) return orderedIds;
    return run(false);
  };

  const ids = new Set<string>();
  for (const field of ["petpoojaStoreId", "petpoojaRestId"] as const) {
    for (const id of await runField(field)) ids.add(id);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/**
 * Cross-branch uniqueness guard: a Petpooja store ID binds exactly one
 * branch, because the reverse lookup below addresses every KOT/cancel/menu
 * event by it. Writing an id another branch already carries would make that
 * lookup arbitrary and could send one outlet's traffic through the other.
 * Fails closed: an unverifiable check refuses the write.
 *
 * The error names the other branchId (safe, and what ops needs) but never
 * the store ID itself — callers log this message, and the restID is the
 * credential this module exists to keep out of logs.
 */
export async function assertPetpoojaStoreIdAvailableForBranch(
  branchId: string,
  petpoojaStoreId: unknown
): Promise<void> {
  const wanted = typeof petpoojaStoreId === "string" ? petpoojaStoreId.trim() : "";
  if (!wanted) return;
  let ids: string[];
  try {
    ids = await branchIdsByPetpoojaStoreId(BRANCH_SECRETS, wanted);
  } catch (err: unknown) {
    throw new Error(
      `Cannot verify Petpooja store ID uniqueness for branch ${branchId} (${errorCode(err)}) — refusing to write branch_secrets until the check succeeds.`
    );
  }
  const other = ids.find((id) => id !== branchId);
  if (other) {
    throw new Error(
      `Petpooja store ID is already linked to another branch (${other}) — each Petpooja store ID must belong to exactly one branch, so writing it to branch ${branchId} was refused. Unlink it from branch ${other} or choose a different store ID.`
    );
  }
}

/**
 * Reverse lookup: Petpooja identifies outlets by restID, we key everything by
 * branchId. Canonical source is `branch_secrets.petpoojaStoreId`; the legacy
 * `branches.petpoojaStoreId` field is still searched (and alerted on) while the
 * migration is unapplied. Strict mode queries `branch_secrets` only — the
 * restID itself is a credential and is never written to a log.
 *
 * Deterministic: ordered by `branchId`, capped at 2, and REFUSED (null) when
 * more than one branch carries the id instead of returning an arbitrary
 * first match. A canonical ambiguity does not fall through to legacy either:
 * the binding is corrupt and guessing is the failure this lookup must avoid.
 */
export async function findBranchIdByPetpoojaStoreId(restId: string): Promise<string | null> {
  const wanted = typeof restId === "string" ? restId.trim() : "";
  if (!wanted) return null;

  const collections: readonly string[] = isBranchSecretsStrict()
    ? [BRANCH_SECRETS]
    : [BRANCH_SECRETS, "branches"];
  for (const collection of collections) {
    let ids: string[];
    try {
      ids = await branchIdsByPetpoojaStoreId(collection, wanted);
    } catch (err: unknown) {
      // No restID here: it is the outlet credential this module protects.
      alertReadFailed("reverse-lookup-failed", collection, { collection, code: errorCode(err) });
      continue;
    }
    if (ids.length > 1) {
      alertReadFailed("reverse-lookup-ambiguous", collection, {
        collection,
        branchIds: ids,
      });
      return null;
    }
    if (ids.length === 1) {
      const matchedBranchId = ids[0];
      if (collection === BRANCH_SECRETS) return matchedBranchId;
      // A match on a staff-readable document: report the branchId (never the
      // restID or any credential value) and throttle per branch.
      alertLegacy(matchedBranchId, false);
      return matchedBranchId;
    }
  }
  return null;
}

/** The secret half of a branch document, for the mirror trigger and migration. */
export function extractBranchSecrets(data: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!data || typeof data !== "object") return out;
  for (const key of BRANCH_SECRET_FIELDS_MOVED) {
    if (data[key] !== undefined) out[key] = data[key];
  }
  return out;
}

/** FieldValue.delete() for every secret key present on the document. */
export function branchSecretStripPatch(data: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!data || typeof data !== "object") return out;
  for (const key of BRANCH_SECRET_FIELDS) {
    if (key in data) out[key] = FieldValue.delete();
  }
  return out;
}

/**
 * MIRROR + STRIP, run on every `branches/{branchId}` write.
 *
 * A legacy client (an older Partner build, an ops script, a console paste)
 * can still write `petpoojaStoreId`/`petpoojaRestId`/`petpooja` straight onto
 * the branch. The rules already refuse those keys, so this trigger is the SAFETY NET for
 * documents and callers that predate the rule: it copies the moved fields onto
 * `branch_secrets` and deletes them from the branch doc. It terminates after
 * one pass because the second write has no secret keys left.
 *
 * `razorpayAccountId` is stripped and NOT copied (retired, no reader). Bank
 * detail keys are stripped and NOT copied either: a legitimate write goes
 * through the brand-only validated/audited endpoint, never through a branch
 * document, so a legacy client cannot smuggle in an unvalidated account.
 */
export async function mirrorAndStripBranchSecrets(
  branchId: string,
  before: any,
  after: any
): Promise<{ mirrored: string[]; stripped: string[] }> {
  const carried = extractBranchSecrets(after);
  const mirrored = Object.keys(carried);
  if (mirrored.length > 0) {
    // Refuse BEFORE any write (mirror or strip): a store ID another branch
    // already carries would make the reverse lookup ambiguous, and stripping
    // without mirroring would silently unlink this outlet instead.
    await assertPetpoojaStoreIdAvailableForBranch(branchId, carried.petpoojaStoreId);
    await db
      .collection(BRANCH_SECRETS)
      .doc(branchId)
      .set(
        {
          ...carried,
          branchId,
          mirroredAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
  }

  const strip = branchSecretStripPatch(after);
  const stripped = Object.keys(strip);
  if (stripped.length > 0) {
    await db.collection("branches").doc(branchId).update(strip);
  }

  // A delete of the branch retires its secrets too (nothing else can read
  // them once the branch is gone, and keeping them would outlive the outlet).
  if (before && !after) {
    try {
      await db.collection(BRANCH_SECRETS).doc(branchId).delete();
    } catch (err: any) {
      console.warn(
        `[BranchSecrets] could not retire secrets for deleted branch ${branchId}:`,
        err?.message || err
      );
    }
  }

  return { mirrored, stripped };
}

// ---------------------------------------------------------------------------
// Franchise bank details (storage only — NO payouts in this lane)
// ---------------------------------------------------------------------------

/** The three values a brand caller may set through /branches/bankDetails. */
export interface BranchBankDetailsInput {
  beneficiaryName: string;
  accountNumber: string;
  ifsc: string;
}

/** What is stored in `branch_secrets/{branchId}` (the full number stays server-side). */
export interface StoredBranchBankDetails extends BranchBankDetailsInput {
  fundAccountId?: string | null;
  bankUpdatedAt?: unknown;
  bankUpdatedByUid?: string | null;
}

/** Server-only, brand-only write. Never called from a client SDK. */
export async function writeBranchBankDetails(
  branchId: string,
  details: BranchBankDetailsInput,
  actorUid: string
): Promise<void> {
  if (!branchId || typeof branchId !== "string") throw new Error("branchId is required");
  if (!actorUid || typeof actorUid !== "string") throw new Error("actorUid is required");
  await db.collection(BRANCH_SECRETS).doc(branchId).set(
    {
      beneficiaryName: details.beneficiaryName,
      accountNumber: details.accountNumber,
      ifsc: details.ifsc,
      // A changed account invalidates any previous RazorpayX fund account.
      // Payout/fund-account creation is a DIFFERENT lane; this only clears a
      // stale binding so a future payout cannot reuse credentials now replaced.
      fundAccountId: FieldValue.delete(),
      bankUpdatedAt: FieldValue.serverTimestamp(),
      bankUpdatedByUid: actorUid,
    },
    { merge: true }
  );
}

/** Only the last four digits ever leave the server. */
export function maskAccountNumber(accountNumber: string): string {
  const value = typeof accountNumber === "string" ? accountNumber.trim() : "";
  if (value.length < 4) return "*".repeat(value.length);
  return `****${value.slice(-4)}`;
}

/**
 * Canonical bank read. A partial/unknown document is a MISS (fail closed):
 * no caller ever receives a half-built identity or the raw account number.
 */
export async function loadBranchBankDetails(branchId: string): Promise<StoredBranchBankDetails | null> {
  if (!branchId || typeof branchId !== "string") return null;
  const snap = await db.collection(BRANCH_SECRETS).doc(branchId).get();
  if (!snap?.exists) return null;
  const data = (snap.data() || {}) as Record<string, unknown>;
  if (
    typeof data.beneficiaryName !== "string" ||
    typeof data.accountNumber !== "string" ||
    typeof data.ifsc !== "string"
  ) return null;
  return {
    beneficiaryName: data.beneficiaryName,
    accountNumber: data.accountNumber,
    ifsc: data.ifsc,
    fundAccountId: typeof data.fundAccountId === "string" ? data.fundAccountId : null,
    bankUpdatedAt: data.bankUpdatedAt,
    bankUpdatedByUid:
      typeof data.bankUpdatedByUid === "string" ? data.bankUpdatedByUid : null,
  };
}
