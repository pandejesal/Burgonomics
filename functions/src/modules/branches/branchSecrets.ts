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

/**
 * One stored-binding normalisation rule, mirroring the canonical rest-id
 * normaliser (`normalizePetpoojaRestId`): a finite number stringifies
 * (ops have stored numeric restaurant ids), a string trims, anything else
 * is empty. Every reader of the binding (loader, status badge) must agree
 * on this or a numeric-stored outlet resolves in one path and not another.
 */
export function normalizeOutletBindingValue(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value).trim() : "";
  if (typeof value === "string") return value.trim();
  return "";
}

/**
 * A transaction (or plain Firestore-like) reader: `get` accepts both a
 * document reference and a query. Threading one through the uniqueness
 * checks lets tx callers (store-status / resolve-store-write mirrors)
 * verify a binding inside their transaction, so a concurrent bind makes
 * Firestore retry instead of both writes passing the check.
 */
export interface OutletBindingReader {
  get(reference: any): Promise<any>;
}

/**
 * ALIAS SEMANTICS (explicit, shared by loader, status badge, reverse
 * lookup and both mirrors — never re-derive this locally):
 *
 * The vendor addresses one outlet by TWO legitimately different forms:
 * a purely numeric restaurant id (`135148`) and a letter-bearing
 * alphanumeric sharing code (`dzk8i3gy`, `31z58ciw0h`). A pair holding
 * one value of each form is therefore a legitimate ALIAS pair for the
 * same outlet: outbound coalesces `petpoojaStoreId || petpoojaRestId`
 * (store id wins), and reverse lookup matches either value.
 *
 * Two different values of the SAME form (both numeric, or both
 * letter-bearing codes) can equally be a stale rotation survivor, so
 * they remain a split-brain CONFLICT and fail closed. A letter-bearing
 * pair such as `PP_SURAT_01` + `rest_surat_01` is same-form under this
 * rule and is refused until ops reconcile it to one binding or a
 * numeric/alphanumeric alias pair — widening the rule needs vendor
 * evidence that letter-bearing codes come in two namespaces.
 */
export type OutletBindingForm = "numeric" | "alphanumeric" | "other" | "";

export function outletBindingForm(value: unknown): OutletBindingForm {
  const normalized = normalizeOutletBindingValue(value);
  if (!normalized) return "";
  if (/^\d+$/.test(normalized)) return "numeric";
  if (/[A-Za-z]/.test(normalized)) return "alphanumeric";
  return "other";
}

/** True when the two values are one numeric id + one sharing code. */
export function isLegitimateOutletAliasPair(
  storeIdValue: unknown,
  restIdValue: unknown
): boolean {
  const storeId = normalizeOutletBindingValue(storeIdValue);
  const restId = normalizeOutletBindingValue(restIdValue);
  if (!storeId || !restId || storeId === restId) return false;
  const forms = new Set([outletBindingForm(storeId), outletBindingForm(restId)]);
  return forms.size === 2 && forms.has("numeric") && forms.has("alphanumeric");
}

/** Pair-level conflict: both present, different, and not an alias pair. */
export function isConflictingOutletBindingPair(
  storeIdValue: unknown,
  restIdValue: unknown
): boolean {
  const storeId = normalizeOutletBindingValue(storeIdValue);
  const restId = normalizeOutletBindingValue(restIdValue);
  return Boolean(
    storeId && restId && storeId !== restId && !isLegitimateOutletAliasPair(storeId, restId)
  );
}

/**
 * True when a document carries BOTH outlet fields with conflicting
 * values (see the alias rule above). That is the split-brain shape the
 * canonicalisation must refuse rather than guess at: either field could
 * be the stale binding left behind by a rotation, and picking one
 * silently routes KOT/cancel/menu traffic to whichever outlet that
 * field names.
 */
export function hasConflictingOutletBinding(data: any): boolean {
  if (!data || typeof data !== "object") return false;
  return isConflictingOutletBindingPair(data.petpoojaStoreId, data.petpoojaRestId);
}

/**
 * Query values for one normalised binding. Firestore equality is
 * type-sensitive and ops have stored numeric outlet ids, so an
 * integer-like wanted value must be queried as BOTH the string and the
 * number or numeric-stored bindings stay invisible to reverse lookup
 * and to the cross-branch uniqueness guard.
 */
export function outletBindingQueryValues(wanted: string): Array<string | number> {
  const normalized = normalizeOutletBindingValue(wanted);
  if (/^-?\d+$/.test(normalized)) {
    const numeric = Number(normalized);
    if (Number.isSafeInteger(numeric)) return [normalized, numeric];
  }
  return [normalized];
}

function canonicalNumericString(value: string): string {
  try {
    return String(BigInt(value));
  } catch {
    return value;
  }
}

/** Stored-value match tolerant of string-vs-numeric storage of one id. */
export function outletBindingValueMatches(stored: string, wanted: string): boolean {
  if (!stored || !wanted) return false;
  if (stored === wanted) return true;
  return (
    /^-?\d+$/.test(stored) &&
    /^-?\d+$/.test(wanted) &&
    canonicalNumericString(stored) === canonicalNumericString(wanted)
  );
}

function normalise(data: any): BranchSecrets {
  if (!data || typeof data !== "object") return { ...EMPTY };
  const storeId = normalizeOutletBindingValue(data.petpoojaStoreId);
  const restId = normalizeOutletBindingValue(data.petpoojaRestId);
  // Canonicalisation (#4a): the store mirror historically wrote ONLY
  // `petpoojaRestId` onto `branch_secrets`, while every outbound reader
  // requires `petpoojaStoreId` — a storefront-linked outlet then resolved
  // inbound but failed outbound as "no linked outlet". Coalesce
  // `petpoojaStoreId || petpoojaRestId` (store id wins for an alias pair)
  // so a restId-only canonical doc is a valid binding. When BOTH fields
  // are present, differ, and are NOT a numeric/alphanumeric alias pair,
  // refuse: the coalesced store id stays empty and the loader alerts +
  // fails closed instead of guessing which outlet is current.
  const conflicting = isConflictingOutletBindingPair(storeId, restId);
  return {
    petpoojaStoreId: conflicting ? "" : storeId || restId,
    petpoojaRestId: restId ? restId : null,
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

/** A loader read that FAILED (as opposed to a definitive missing/empty doc). */
export interface BranchSecretsReadFailure {
  kind: "canonical_read_failed" | "legacy_read_failed";
  collection: "branch_secrets" | "branches";
  /** Safe Firestore error code only — never a raw error message/doc value. */
  code: string;
}

/**
 * Typed loader outcome for callers that MUST distinguish a transient read
 * failure from a definitive "not linked" answer. The legacy `loadBranchSecrets`
 * API keeps its historical fail-safe shape (empty/legacy fallback) for every
 * existing caller; this outcome wrapper is additive and exposes the read
 * failure instead of swallowing it as an unlinked outlet.
 *
 * `ok: true` means the read(s) completed: either a binding was found, or the
 * documents definitively carry no binding / a conflicting binding was refused
 * (`conflictingBinding: true`). `ok: false` means at least one read threw
 * transiently and the answer is unknown — callers should retry, not record a
 * terminal configuration block.
 */
export type BranchSecretsLoadOutcome =
  | {
      ok: true;
      secrets: BranchSecrets;
      source: BranchSecrets["source"];
      conflictingBinding: boolean;
    }
  | {
      ok: false;
      reason: "read_failed";
      failures: BranchSecretsReadFailure[];
      code: string;
      collection: "branch_secrets" | "branches";
    };

interface BranchSecretsDetailedRead {
  secrets: BranchSecrets;
  failures: BranchSecretsReadFailure[];
  conflictingBinding: boolean;
}

async function readBranchSecretsDetailed(branchId: string): Promise<BranchSecretsDetailedRead> {
  if (!branchId || typeof branchId !== "string") {
    return { secrets: { ...EMPTY }, failures: [], conflictingBinding: false };
  }
  const strict = isBranchSecretsStrict();
  const failures: BranchSecretsReadFailure[] = [];

  try {
    const snap = await db.collection(BRANCH_SECRETS).doc(branchId).get();
    if (snap?.exists) {
      const data = snap.data();
      const parsed = normalise(data);
      if (parsed.petpoojaStoreId) {
        return {
          secrets: { ...parsed, source: "branch_secrets" },
          failures: [],
          conflictingBinding: false,
        };
      }
      if (hasConflictingOutletBinding(data)) {
        // Split-brain canonical doc: both fields present with conflicting
        // (same-form differing) values. Refuse outright — falling through to the legacy copy (the likely
        // source of one of the two values) could still pick the stale
        // outlet. No identifier value is ever logged.
        alertReadFailed("conflicting-outlet-binding", branchId, { branchId });
        return { secrets: { ...EMPTY }, failures: [], conflictingBinding: true };
      }
      // Present but empty: still the canonical doc; fall through to legacy so a
      // half-written mirror cannot unlink a live outlet (strict mode excepted).
    }
  } catch (err: unknown) {
    const code = errorCode(err);
    alertReadFailed("canonical-read-failed", branchId, { branchId, code });
    failures.push({ kind: "canonical_read_failed", collection: "branch_secrets", code });
  }

  if (strict) {
    // Canonical only: no legacy read, and an empty canonical doc is NOT a hit.
    alertLegacy(branchId, true);
    return { secrets: { ...EMPTY }, failures, conflictingBinding: false };
  }

  try {
    const snap = await db.collection("branches").doc(branchId).get();
    const data = snap?.exists ? snap.data() : null;
    if (!hasAnySecret(data)) {
      return { secrets: { ...EMPTY }, failures, conflictingBinding: false };
    }
    alertLegacy(branchId, false);
    if (hasConflictingOutletBinding(data)) {
      // Same split-brain refusal on the legacy copy: never guess which of
      // the two conflicting fields is the live outlet.
      alertReadFailed("conflicting-outlet-binding", branchId, { branchId });
      return { secrets: { ...EMPTY }, failures, conflictingBinding: true };
    }
    const parsed = normalise(data);
    return {
      secrets: parsed.petpoojaStoreId ? { ...parsed, source: "branches_legacy" } : { ...EMPTY },
      // Review #2: a USABLE legacy binding is a completed lookup, not a
      // failure. The canonical read may have thrown transiently, but the
      // legacy fallback answered definitively — keeping that failure would
      // make `loadBranchSecretsOutcome` discard a perfectly usable binding
      // as `ok:false`. Failures are retained only when no usable binding
      // was found anywhere (the answer really is unknown).
      failures: parsed.petpoojaStoreId ? [] : failures,
      conflictingBinding: false,
    };
  } catch (err: unknown) {
    const code = errorCode(err);
    alertReadFailed("legacy-read-failed", branchId, { branchId, code });
    failures.push({ kind: "legacy_read_failed", collection: "branches", code });
    return { secrets: { ...EMPTY }, failures, conflictingBinding: false };
  }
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
  return (await readBranchSecretsDetailed(branchId)).secrets;
}

/**
 * Typed-outcome variant of {@link loadBranchSecrets}. Preserves the exact
 * read order, conflict refusal and throttled alerts, but returns `ok: false`
 * when a Firestore read failed instead of collapsing that failure into an
 * "unlinked outlet" answer. Any completed read — including definitive missing
 * or conflicting binding — returns `ok: true`.
 */
export async function loadBranchSecretsOutcome(
  branchId: string
): Promise<BranchSecretsLoadOutcome> {
  if (!branchId || typeof branchId !== "string") {
    return {
      ok: true,
      secrets: { ...EMPTY },
      source: "none",
      conflictingBinding: false,
    };
  }
  const detailed = await readBranchSecretsDetailed(branchId);
  if (detailed.failures.length > 0) {
    const first = detailed.failures[0];
    return {
      ok: false,
      reason: "read_failed",
      failures: detailed.failures,
      code: first.code,
      collection: first.collection,
    };
  }
  return {
    ok: true,
    secrets: detailed.secrets,
    source: detailed.secrets.source,
    conflictingBinding: detailed.conflictingBinding,
  };
}

/** Just the outlet binding every KOT/cancel/menu path needs. */
export async function loadPetpoojaStoreId(branchId: string): Promise<string> {
  return (await loadBranchSecrets(branchId)).petpoojaStoreId;
}

/**
 * Distinct branch ids carrying `wanted` in one collection, capped at 2 per
 * query shape. Callers only need none / exactly one / ambiguous, and the cap
 * makes ambiguity detectable without a collection scan. The ambiguity
 * refusal replaces the old arbitrary `limit(1)` pick, whose winner depended
 * on Firestore's return order.
 *
 * `orderBy("branchId")` silently excludes documents that lack the field
 * (legacy `branches` docs, hand-created secret docs) and needs a composite
 * index in production — so the ordered result ALONE can hide a duplicate
 * binding behind a branchId-less document and resolve to an arbitrary
 * branch. Both shapes are therefore always run and UNIONED: a duplicate in
 * either shape is seen, deduped by branch id, and refused as ambiguous.
 * One distinct id resolves, more than one refuses, zero resolves to
 * nothing. A failed shape falls back to the other shape's result; both
 * failing propagates the error so callers fail closed.
 *
 * An integer-like wanted value is queried in BOTH string and numeric
 * form (`outletBindingQueryValues`) because Firestore equality is
 * type-sensitive and numeric-stored bindings exist. When `reader` is
 * supplied (a transaction), every query runs through it so the check
 * is part of the caller's transaction.
 */
async function branchIdsByPetpoojaStoreId(
  collection: string,
  wantedInput: unknown,
  reader?: OutletBindingReader
): Promise<string[]> {
  const wanted = normalizeOutletBindingValue(wantedInput);
  if (!wanted) return [];
  const queryValues = outletBindingQueryValues(wanted);
  const col = db.collection(collection) as any;
  if (typeof col?.where !== "function") return [];

  // The vendor gives us BOTH a numeric restaurant id (135148) and an
  // alphanumeric rest code (dzk8i3gy), and a callback may carry either as
  // `restID`. Match both fields so the same outlet resolves regardless of
  // which form the vendor sends; the uniqueness guard below must see both.
  const runField = async (field: "petpoojaStoreId" | "petpoojaRestId"): Promise<string[]> => {
    const run = async (ordered: boolean, queryValue: string | number): Promise<string[]> => {
      // The two field queries are spelled out literally, one per field: the
      // deploy preflight (scripts/verify-firestore-indexes.mjs) reads literal
      // `.where(...).orderBy(...)` pairs, and a variable field hides both
      // shapes from it. Behaviour is identical to the former loop.
      let query: any =
        field === "petpoojaStoreId"
          ? col.where("petpoojaStoreId", "==", queryValue)
          : col.where("petpoojaRestId", "==", queryValue);
      if (ordered && typeof query?.orderBy === "function") query = query.orderBy("branchId");
      if (typeof query?.limit === "function") query = query.limit(2);
      const snap = reader ? await reader.get(query) : await query.get();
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
        // The re-check normalises first, so a numeric-stored id matches the
        // string wanted form (and vice versa) instead of being discarded.
        const storedValue = data ? normalizeOutletBindingValue(data[field]) : "";
        if (storedValue && !outletBindingValueMatches(storedValue, wanted)) {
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
    // Union ordered + unordered (see the docblock): the ordered shape
    // excludes branchId-less docs, so stopping at a non-empty ordered
    // result would hide a duplicate binding carried by such a doc. Each
    // shape also unions the string and numeric query forms, so a
    // duplicate split across storage types is still seen as ambiguous.
    const runShape = async (ordered: boolean): Promise<string[]> => {
      const shapeIds = new Set<string>();
      for (const queryValue of queryValues) {
        for (const id of await run(ordered, queryValue)) shapeIds.add(id);
      }
      return [...shapeIds].sort((a, b) => a.localeCompare(b));
    };
    let orderedIds: string[] = [];
    let orderedFailed = false;
    try {
      orderedIds = await runShape(true);
    } catch {
      orderedFailed = true;
    }
    let unorderedIds: string[];
    try {
      unorderedIds = await runShape(false);
    } catch (err) {
      if (orderedFailed) throw err;
      return [...new Set(orderedIds)].sort((a, b) => a.localeCompare(b));
    }
    return [...new Set([...orderedIds, ...unorderedIds])].sort((a, b) =>
      a.localeCompare(b)
    );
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
  petpoojaStoreId: unknown,
  reader?: OutletBindingReader
): Promise<void> {
  // Shared normalisation: a numeric outlet id is a real binding to check,
  // never an early-return skip (string-only handling made numeric-stored
  // duplicates invisible to this guard).
  const wanted = normalizeOutletBindingValue(petpoojaStoreId);
  if (!wanted) return;
  let ids: string[];
  try {
    ids = await branchIdsByPetpoojaStoreId(BRANCH_SECRETS, wanted, reader);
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
 * Deterministic: ordered and unordered shapes are unioned (see
 * `branchIdsByPetpoojaStoreId`), capped at 2 per shape, and REFUSED (null)
 * when more than one branch carries the id instead of returning an
 * arbitrary first match. A canonical ambiguity does not fall through to
 * legacy either: the binding is corrupt and guessing is the failure this
 * lookup must avoid.
 */
/**
 * Typed reverse-lookup outcome. The legacy `findBranchIdByPetpoojaStoreId`
 * collapses not-found, ambiguous and transient-read-failure into `null`,
 * which made inbound handlers park (200) callbacks during a datastore
 * outage as if the outlet were definitively unlinked. Callers that must
 * distinguish "no such outlet" from "could not look" use this outcome (or
 * {@link BranchLookupUnavailableError}) and answer retryable instead.
 *
 * A usable hit in ANY searched collection is `found` — including a legacy
 * hit after a canonical read failure (the same rule as the loader's
 * legacy-outcome fix): failures are reported only when NO collection
 * produced a usable answer.
 */
export type BranchIdLookupOutcome =
  | { status: "found"; branchId: string }
  | { status: "not_found" }
  | { status: "ambiguous"; branchIds: string[] }
  | {
      status: "unavailable";
      failures: BranchSecretsReadFailure[];
      code: string;
      collection: "branch_secrets" | "branches";
    };

/** Typed transient reverse-lookup failure (retryable, never a definitive miss). */
export class BranchLookupUnavailableError extends Error {
  readonly code = "BRANCH_LOOKUP_UNAVAILABLE" as const;
  readonly failures: BranchSecretsReadFailure[];
  readonly lookupCode: string;
  readonly collection: "branch_secrets" | "branches";
  constructor(outcome: Extract<BranchIdLookupOutcome, { status: "unavailable" }>) {
    super(
      `Branch lookup unavailable (${outcome.collection}, code ${outcome.code}) — transient read failure, retry required`
    );
    this.name = "BranchLookupUnavailableError";
    this.failures = outcome.failures;
    this.lookupCode = outcome.code;
    this.collection = outcome.collection;
  }
}

export async function findBranchIdByPetpoojaStoreIdOutcome(
  restId: string | number,
  reader?: OutletBindingReader
): Promise<BranchIdLookupOutcome> {
  const wanted = normalizeOutletBindingValue(restId);
  if (!wanted) return { status: "not_found" };

  const collections: readonly string[] = isBranchSecretsStrict()
    ? [BRANCH_SECRETS]
    : [BRANCH_SECRETS, "branches"];
  const failures: BranchSecretsReadFailure[] = [];
  for (const collection of collections) {
    let ids: string[];
    try {
      ids = await branchIdsByPetpoojaStoreId(collection, wanted, reader);
    } catch (err: unknown) {
      // No restID here: it is the outlet credential this module protects.
      const code = errorCode(err);
      alertReadFailed("reverse-lookup-failed", collection, { collection, code });
      failures.push({
        kind: collection === BRANCH_SECRETS ? "canonical_read_failed" : "legacy_read_failed",
        collection: collection as "branch_secrets" | "branches",
        code,
      });
      continue;
    }
    if (ids.length > 1) {
      alertReadFailed("reverse-lookup-ambiguous", collection, {
        collection,
        branchIds: ids,
      });
      return { status: "ambiguous", branchIds: ids };
    }
    if (ids.length === 1) {
      const matchedBranchId = ids[0];
      if (collection === BRANCH_SECRETS) return { status: "found", branchId: matchedBranchId };
      // A match on a staff-readable document: report the branchId (never the
      // restID or any credential value) and throttle per branch.
      alertLegacy(matchedBranchId, false);
      return { status: "found", branchId: matchedBranchId };
    }
  }
  if (failures.length > 0) {
    const first = failures[0];
    return { status: "unavailable", failures, code: first.code, collection: first.collection };
  }
  return { status: "not_found" };
}

export async function findBranchIdByPetpoojaStoreId(
  restId: string | number,
  reader?: OutletBindingReader
): Promise<string | null> {
  const outcome = await findBranchIdByPetpoojaStoreIdOutcome(restId, reader);
  return outcome.status === "found" ? outcome.branchId : null;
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
 * Canonical outlet-pair patch for ONE mirror write. Pure (values in,
 * patch or throw out) so the refusal cases are unit-testable without
 * Firestore. Rules, per the alias semantics above:
 *
 *  - Both fields carried: equal or a legitimate numeric/alphanumeric
 *    alias pair is written verbatim (normalised to strings); a
 *    same-form differing pair THROWS — copying it would write a pair
 *    the loader refuses.
 *  - One field carried: the branch write is the freshest word for that
 *    field. An absent/equal sibling — or a sibling that merely
 *    duplicates the value being superseded in the carried field —
 *    resets to BOTH fields carrying the single value (one canonical
 *    binding, e.g. a rotation). An alias-form sibling is preserved
 *    (only the carried field is patched, so the merged pair is the
 *    legitimate alias pair). A same-form DIFFERENT sibling that
 *    carries its own existing binding (the carried field overwrote
 *    nothing; the sibling still names another outlet) would leave a
 *    mixed stale pair behind — that THROWS so the caller refuses
 *    before stripping anything; the branch copy is not lost and ops
 *    can reconcile the pair explicitly.
 *  - Neither carried (or only unusable values): no outlet patch; any
 *    other carried secret fields still mirror on their own.
 *
 * Throws an Error naming no outlet value (callers log it).
 */
export function canonicalOutletBindingPatch(
  carriedStoreId: unknown,
  carriedRestId: unknown,
  existingStoreId: unknown,
  existingRestId: unknown
): Record<string, string> {
  const carriedStore = normalizeOutletBindingValue(carriedStoreId);
  const carriedRest = normalizeOutletBindingValue(carriedRestId);
  const existingStore = normalizeOutletBindingValue(existingStoreId);
  const existingRest = normalizeOutletBindingValue(existingRestId);

  if (carriedStore && carriedRest) {
    if (isConflictingOutletBindingPair(carriedStore, carriedRest)) {
      throw new Error(
        "Conflicting Petpooja outlet binding: petpoojaStoreId and petpoojaRestId differ in the same form — refusing to mirror a pair the loader would reject. Reconcile the two fields to one binding (or a numeric/alphanumeric alias pair) and retry."
      );
    }
    return { petpoojaStoreId: carriedStore, petpoojaRestId: carriedRest };
  }

  const single = carriedStore || carriedRest;
  if (!single) return {};
  const siblingExisting = carriedStore ? existingRest : existingStore;
  const sameFieldExisting = carriedStore ? existingStore : existingRest;
  if (!siblingExisting || siblingExisting === single) {
    // No stale sibling to strand: write one consistent binding to both.
    return { petpoojaStoreId: single, petpoojaRestId: single };
  }
  if (isLegitimateOutletAliasPair(single, siblingExisting)) {
    // Merged pair is a legitimate alias pair; patch only the carried
    // field and preserve the sibling alias value untouched.
    return carriedStore
      ? { petpoojaStoreId: carriedStore }
      : { petpoojaRestId: carriedRest };
  }
  if (sameFieldExisting && siblingExisting === sameFieldExisting) {
    // The sibling only duplicates the value this carried field just
    // superseded (an equal pair): a plain rotation — reset BOTH fields
    // to the single new binding instead of stranding the duplicate.
    return { petpoojaStoreId: single, petpoojaRestId: single };
  }
  throw new Error(
    "Conflicting Petpooja outlet binding: the carried outlet value conflicts in the same form with the sibling field already on branch_secrets — refusing to merge into a mixed stale pair. Reconcile branch_secrets (or send both fields) and retry."
  );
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
 *
 * `options.reader`, when supplied, makes the canonical-pair read and the
 * cross-branch uniqueness queries run through that reader (transaction-aware
 * for tx callers). The mirror/strip writes themselves stay direct: this
 * trigger path has no surrounding transaction to join (the fully
 * transactional bind path is `mirrorStoreOutletIds`).
 */
export async function mirrorAndStripBranchSecrets(
  branchId: string,
  before: any,
  after: any,
  options?: { reader?: OutletBindingReader }
): Promise<{ mirrored: string[]; stripped: string[] }> {
  const carried = extractBranchSecrets(after);
  const carriedStore = normalizeOutletBindingValue(carried.petpoojaStoreId);
  const carriedRest = normalizeOutletBindingValue(carried.petpoojaRestId);
  const hasUsableOutlet = Boolean(carriedStore || carriedRest);

  // Canonicalise BEFORE any write (mirror or strip). A plain merge of a
  // single carried field over a stale sibling could produce a pair the
  // loader refuses; `canonicalOutletBindingPatch` either yields a pair
  // the loader accepts or throws, and a throw here leaves BOTH documents
  // untouched — the branch copy is not stripped and cannot be lost.
  let outletPatch: Record<string, string> = {};
  if (hasUsableOutlet) {
    const secretRef = db.collection(BRANCH_SECRETS).doc(branchId);
    let existingStore = "";
    let existingRest = "";
    try {
      const snap = options?.reader ? await options.reader.get(secretRef) : await secretRef.get();
      const existing = snap?.exists ? snap.data() : null;
      existingStore = normalizeOutletBindingValue(existing?.petpoojaStoreId);
      existingRest = normalizeOutletBindingValue(existing?.petpoojaRestId);
    } catch (err: unknown) {
      alertReadFailed("mirror-canonical-read-failed", branchId, {
        branchId,
        code: errorCode(err),
      });
      throw new Error(
        `Cannot verify the existing Petpooja outlet binding for branch ${branchId} (${errorCode(err)}) — refusing to mirror or strip branch_secrets until the read succeeds.`
      );
    }
    try {
      outletPatch = canonicalOutletBindingPatch(
        carriedStore,
        carriedRest,
        existingStore,
        existingRest
      );
    } catch (err: unknown) {
      alertReadFailed("mirror-conflicting-outlet-binding", branchId, { branchId });
      const detail = err instanceof Error ? err.message : "Conflicting Petpooja outlet binding.";
      throw new Error(`${detail} (branch ${branchId}) — nothing was mirrored or stripped.`);
    }
  }

  const mirrored: string[] = [];
  if (Object.keys(carried).length > 0 || Object.keys(outletPatch).length > 0) {
    // Refuse BEFORE any write (mirror or strip): an outlet value another
    // branch already carries would make the reverse lookup ambiguous, and
    // stripping without mirroring would silently unlink this outlet.
    // Cross-field by construction: every distinct canonical value is
    // checked against both fields on every other branch, through the
    // caller's reader when one is supplied (transaction-aware).
    for (const value of new Set(Object.values(outletPatch))) {
      await assertPetpoojaStoreIdAvailableForBranch(branchId, value, options?.reader);
    }
    // Non-outlet secret fields (credential map, restIDs) mirror verbatim;
    // the outlet pair is written ONLY as the canonical patch above, with
    // numeric values coerced to their normalised string form.
    const nonOutletCarried: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(carried)) {
      if (key !== "petpoojaStoreId" && key !== "petpoojaRestId") {
        nonOutletCarried[key] = value;
      }
    }
    mirrored.push(...Object.keys(nonOutletCarried), ...Object.keys(outletPatch));
    await db
      .collection(BRANCH_SECRETS)
      .doc(branchId)
      .set(
        {
          ...nonOutletCarried,
          ...outletPatch,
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

  const beneficiaryName = details.beneficiaryName.trim();
  const accountNumber = details.accountNumber.trim();
  const ifsc = details.ifsc.trim().toUpperCase();

  const ref = db.collection(BRANCH_SECRETS).doc(branchId);
  const existingSnap = await ref.get();
  const existing =
    existingSnap?.exists && existingSnap.data()
      ? (existingSnap.data() as Record<string, unknown>)
      : null;
  const unchanged =
    existing !== null &&
    existing.beneficiaryName === beneficiaryName &&
    existing.accountNumber === accountNumber &&
    existing.ifsc === ifsc;

  // Re-saving identical bank details must NOT restart the 24h payout
  // cooling-off or invalidate the existing RazorpayX fund account binding.
  if (unchanged) {
    await ref.set({ beneficiaryName, accountNumber, ifsc }, { merge: true });
    return;
  }

  await ref.set(
    {
      beneficiaryName,
      accountNumber,
      ifsc,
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
