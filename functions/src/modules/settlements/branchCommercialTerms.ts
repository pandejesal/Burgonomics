import { db } from "../../core/firebase";
import { resolveSettlementFeePaise } from "./settlementMath";
import type { SettlementFeeResolution } from "./settlementMath";
import { SettlementError } from "./settlementService";

/**
 * Canonical commercial terms live ONLY in `branch_secrets/{branchId}`
 * (brand-only rules), never on staff-readable `branches/{branchId}`.
 *
 * AR-01 (`references/accepted-residuals.md` §1): all 28 production branches
 * were backfilled to `branch_secrets` and verified cleared of
 * (`settlementFee`, `monthlyFee`, `royaltyPercentage`, `brandRoyaltyPercent`)
 * on `branches` on 2026-12-03, so the dual-read fallback to `branches` is
 * retired. A stale or leftover commercial field on a `branches` document is
 * NEVER used as a money value (`source` is only `"branch_secrets"` or
 * `"absent"`).
 *
 * FAIL-CLOSED rule (money, not outlet binding): a secrets read that FAILS
 * (permission, network, malformed — anything other than not-found) is
 * rethrown so the caller fails closed through its existing error path instead
 * of settling/pricing off a different fee than the brand configured. For a
 * settlement quote, dropping an unbacked legacy branch fee in favour of the
 * documented default or a lower-precedence fee would silently change money,
 * so `resolveSettlementFeePaiseForBranch` refuses with `SettlementError`
 * (503) instead of guessing.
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

export type BranchCommercialSource = "branch_secrets" | "absent";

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
  secretsData: any
): { value: unknown; source: BranchCommercialSource } {
  const secretValue = secretsData?.[field];
  if (isPresentCommercialValue(secretValue)) {
    return { value: secretValue, source: "branch_secrets" };
  }
  return { value: undefined, source: "absent" };
}

/**
 * Pure canonical-only merge: a value comes from `branch_secrets` when present
 * there, otherwise it is `absent`. `branchData` is accepted for call
 * compatibility and NEVER supplies a commercial value — a leftover field on
 * `branches` must not resurrect retired money terms. No I/O.
 */
export function resolveBranchCommercialTerms(
  branchData: Record<string, unknown> | null | undefined,
  secretsData: Record<string, unknown> | null | undefined
): BranchCommercialTerms {
  void branchData;
  const values = {} as Record<BranchCommercialFeeField, unknown>;
  const sources = {} as Record<BranchCommercialFeeField, BranchCommercialSource>;
  for (const field of BRANCH_COMMERCIAL_FEE_FIELDS) {
    const picked = pickField(field, secretsData);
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
 * Returns `null` when the doc is absent (or carries none of the fields).
 * Rethrows any other read error (fail closed: never settle/price off a
 * different fee silently).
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
 * One-call canonical read: `branch_secrets` only (no `branches` fallback).
 * Pass `secretsData` when the caller already read the secrets doc (shares it
 * within the call); pass `firestore` only in tests.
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
 * Refuses a settlement quote when an unbacked legacy fee on `branches` would
 * have changed the canonical outcome (`settlementFee` outranks `monthlyFee`).
 * Ignoring such a field would silently settle on the default or on a
 * lower-precedence fee, so fail closed with the existing `SettlementError`.
 */
function assertCanonicalSettlementFees(
  branchId: string,
  branchData: Record<string, unknown> | null | undefined,
  terms: BranchCommercialTerms
): void {
  const hasSecretSettlementFee = terms.sources.settlementFee === "branch_secrets";
  const hasSecretMonthlyFee = terms.sources.monthlyFee === "branch_secrets";
  const staleFields: BranchCommercialFeeField[] = [];
  // A canonical settlementFee outranks every monthlyFee, so no legacy monthlyFee
  // could have won; without it, an unbacked branch settlementFee would have won.
  if (isPresentCommercialValue(branchData?.settlementFee) && !hasSecretSettlementFee) {
    staleFields.push("settlementFee");
  }
  // Only when neither canonical fee exists does a branch monthlyFee lose to the
  // documented default (canonical monthlyFee already beats branch monthlyFee).
  if (
    isPresentCommercialValue(branchData?.monthlyFee) &&
    !hasSecretSettlementFee &&
    !hasSecretMonthlyFee
  ) {
    staleFields.push("monthlyFee");
  }
  if (staleFields.length === 0) return;
  throw new SettlementError(
    "SETTLEMENT_COMMERCIAL_TERMS_MISSING",
    `Refusing settlement quote for branch ${branchId}: legacy ${staleFields.join(", ")} on branches has no canonical branch_secrets value`,
    503
  );
}

/**
 * Settlement fee resolved from canonical `branch_secrets` values only.
 * When a legacy branch document still carries a fee that canonical secrets
 * would override or drop to the default, fails closed with `SettlementError`
 * rather than silently changing money terms.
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
  assertCanonicalSettlementFees(branchId, branchData, terms);
  const fee = resolveSettlementFeePaise({
    settlementFee: terms.values.settlementFee,
    monthlyFee: terms.values.monthlyFee,
  });
  return { ...fee, fromSecrets };
}

/**
 * Pricing-lane monthly fee (rupees, exactly as stored) from canonical
 * `branch_secrets` only. Returns `undefined` (`source: "absent"`) when the
 * secrets doc does not configure it — never a leftover `branches` value — so
 * the caller keeps its documented default rather than a stale branch fee.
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
