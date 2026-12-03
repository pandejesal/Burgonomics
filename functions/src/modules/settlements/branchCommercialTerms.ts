import { db } from "../../core/firebase";
import { resolveSettlementFeePaise } from "./settlementMath";
import type { SettlementFeeResolution } from "./settlementMath";

/**
 * STEP 1 of the commercial-terms migration (dual-read, no rules change).
 *
 * `branches/*` is readable by every operator role (`isStaff()` in
 * `firestore.rules`), but the branch document still carries the money knobs
 * (`settlementFee`, `monthlyFee`, `royaltyPercentage`,
 * `brandRoyaltyPercent`). Step 3
 * (`scripts/backfill-branch-commercial-terms.mjs --remove-from-branches`)
 * deletes them from the branch document once the `branch_secrets` copy is
 * verified present and equal; until a branch is cleared, the canonical home for
 * those fields is `branch_secrets/{branchId}` (brand-only rules) and every
 * server read goes through this module:
 *
 *   `branch_secrets/{branchId}` FIRST, `branches/{branchId}` as fallback.
 *
 * Behaviour is identical while `branch_secrets` carries no commercial fields
 * (the current state): every field falls back to the branch document.
 *
 * FAIL-CLOSED rule (money, not outlet binding): a secrets read that FAILS is
 * NOT the same as a secrets doc that is ABSENT. Absent (no doc, or a doc
 * with none of these fields) falls back to the branch document. Any other
 * read error (permission, network, malformed) is rethrown so the caller —
 * settlement generation, checkout pricing — fails closed through its existing
 * error path instead of settling/pricing off a different fee than the brand
 * configured. This is deliberately stricter than `loadBranchSecrets` (POS
 * identifiers), which falls through to legacy on any error: a wrong outlet
 * binding refuses loudly downstream, but a wrong FEE would silently move
 * money.
 *
 * No module-level cache: the secrets read happens once per call (callers may
 * pass an already-read `secretsData` to share it within one request).
 */

export const BRANCH_COMMERCIAL_TERMS_COLLECTION = "branch_secrets";

/** Commercial fields migrating off the staff-readable branch document. */
export const BRANCH_COMMERCIAL_FEE_FIELDS = [
  "settlementFee",
  "monthlyFee",
  "royaltyPercentage",
  "brandRoyaltyPercent",
] as const;

export type BranchCommercialFeeField = (typeof BRANCH_COMMERCIAL_FEE_FIELDS)[number];

export type BranchCommercialSource = "branch_secrets" | "branches" | "absent";

export interface BranchCommercialTerms {
  /** Effective raw values (rupees or percent, exactly as stored). */
  values: Record<BranchCommercialFeeField, unknown>;
  /** Where each effective value came from (for logs and migration evidence). */
  sources: Record<BranchCommercialFeeField, BranchCommercialSource>;
}

/** A stored value counts as configured. `0` is a REAL value (no fee). */
export function isPresentCommercialValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  return true;
}

function pickField(
  field: BranchCommercialFeeField,
  branchData: any,
  secretsData: any
): { value: unknown; source: BranchCommercialSource } {
  const secretValue = secretsData?.[field];
  if (isPresentCommercialValue(secretValue)) {
    return { value: secretValue, source: "branch_secrets" };
  }
  const branchValue = branchData?.[field];
  if (isPresentCommercialValue(branchValue)) {
    return { value: branchValue, source: "branches" };
  }
  return { value: undefined, source: "absent" };
}

/**
 * Pure merge: secret value wins when present, otherwise the already-read
 * branch value. No I/O, so settlement/pricing maths stay testable.
 */
export function resolveBranchCommercialTerms(
  branchData: Record<string, unknown> | null | undefined,
  secretsData: Record<string, unknown> | null | undefined
): BranchCommercialTerms {
  const values = {} as Record<BranchCommercialFeeField, unknown>;
  const sources = {} as Record<BranchCommercialFeeField, BranchCommercialSource>;
  for (const field of BRANCH_COMMERCIAL_FEE_FIELDS) {
    const picked = pickField(field, branchData, secretsData);
    values[field] = picked.value;
    sources[field] = picked.source;
  }
  return { values, sources };
}

/** Firestore "not found" never throws on `.get()`, but a query-shaped error
 *  (or a `not-found` status from a transaction) must still mean "absent". */
function isNotFoundError(err: any): boolean {
  const code = err?.code;
  if (code === 5 || code === "not-found" || code === "NOT_FOUND") return true;
  const status = err?.status ?? err?.statusCode;
  if (status === 404) return true;
  return false;
}

/**
 * Reads the commercial fields from `branch_secrets/{branchId}`.
 *
 * Returns `null` when the doc is absent (or carries none of the fields) —
 * callers then fall back to the branch document. Rethrows any other read
 * error (fail closed: never settle/price off a different fee silently).
 */
export async function loadBranchCommercialSecrets(
  branchId: string,
  firestore: any = db
): Promise<Record<string, unknown> | null> {
  if (!branchId || typeof branchId !== "string") return null;
  if (!firestore || typeof firestore.collection !== "function") return null;
  let snap: any;
  try {
    snap = await firestore.collection(BRANCH_COMMERCIAL_TERMS_COLLECTION).doc(branchId).get();
  } catch (err: any) {
    if (isNotFoundError(err)) return null;
    throw err;
  }
  if (!snap?.exists) return null;
  const data = snap.data?.() as any;
  if (!data || typeof data !== "object") return null;
  if (!BRANCH_COMMERCIAL_FEE_FIELDS.some((field) => isPresentCommercialValue(data[field]))) {
    return null;
  }
  return data;
}

export interface CommercialTermsForBranch {
  terms: BranchCommercialTerms;
  /** `true` when the secrets doc supplied at least one effective value. */
  fromSecrets: boolean;
}

/**
 * One-call dual read: secrets first, branch fallback. Pass `secretsData`
 * when the caller already read the secrets doc (shares it within the call);
 * pass `firestore` only in tests.
 */
export async function loadBranchCommercialTerms(
  branchId: string,
  branchData: Record<string, unknown> | null | undefined,
  options: {
    secretsData?: Record<string, unknown> | null;
    firestore?: any;
  } = {}
): Promise<CommercialTermsForBranch> {
  const secretsData =
    options.secretsData !== undefined
      ? options.secretsData
      : await loadBranchCommercialSecrets(branchId, options.firestore ?? db);
  const terms = resolveBranchCommercialTerms(branchData, secretsData);
  return {
    terms,
    fromSecrets: BRANCH_COMMERCIAL_FEE_FIELDS.some((field) => terms.sources[field] === "branch_secrets"),
  };
}

/**
 * Settlement fee with the dual read applied. Drop-in for
 * `resolveSettlementFeePaise(branchData)` at the settlement call site: with
 * no secrets present the numbers are identical.
 */
export async function resolveSettlementFeePaiseForBranch(
  branchId: string,
  branchData: Record<string, unknown> | null | undefined,
  options: {
    secretsData?: Record<string, unknown> | null;
    firestore?: any;
  } = {}
): Promise<SettlementFeeResolution & { fromSecrets: boolean }> {
  const { terms, fromSecrets } = await loadBranchCommercialTerms(branchId, branchData, options);
  const fee = resolveSettlementFeePaise({
    settlementFee: terms.values.settlementFee,
    monthlyFee: terms.values.monthlyFee,
  });
  return { ...fee, fromSecrets };
}

/**
 * Pricing-lane monthly fee (rupees, exactly as stored) with the dual read
 * applied. Returns `undefined` when neither doc configures it, so the caller
 * keeps its documented default.
 */
export async function resolveMonthlyFeeRawForBranch(
  branchId: string,
  branchData: Record<string, unknown> | null | undefined,
  options: {
    secretsData?: Record<string, unknown> | null;
    firestore?: any;
  } = {}
): Promise<{ raw: unknown; source: BranchCommercialSource }> {
  const { terms } = await loadBranchCommercialTerms(branchId, branchData, options);
  return { raw: terms.values.monthlyFee, source: terms.sources.monthlyFee };
}
